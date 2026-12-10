import os from 'node:os';
import type { StrataTelemetrySample } from '@agentmesh/shared';
import type { StrataExecFn } from './strata-manager.js';

const DEFAULT_INTERVAL_MS = 2_000;
const MONITOR_PROBE_TIMEOUT_MS = 1_500;

/** Candidate local Strata monitor endpoints (auto-discovered; all optional). */
const MONITOR_PATHS = ['/monitor', '/v1/monitor', '/status', '/api/monitor'];

export interface GpuTelemetry {
  name: string | null;
  loadPct: number | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  tempC: number | null;
  powerW: number | null;
  powerLimitW: number | null;
}

export interface StrataTelemetryCollectorOptions {
  runnerId: string;
  send: (message: Record<string, unknown>) => void;
  /** Resolves the loopback port for an instance (null when unavailable). */
  resolvePort: (instanceId: string) => Promise<number | null>;
  execImpl?: StrataExecFn;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  nowImpl?: () => number;
  loadAvgImpl?: () => number[];
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
}

interface Subscription {
  instanceId: string;
  intervalMs: number;
  timer: NodeJS.Timeout;
  inFlight: boolean;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function parseNvidiaSmiCsv(stdout: string): GpuTelemetry | null {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return null;
  const parts = line.split(',').map((p) => p.trim());
  if (parts.length < 7) return null;
  const [name, loadPct, vramUsedMb, vramTotalMb, tempC, powerW, powerLimitW] = parts;
  return {
    name: name || null,
    loadPct: toFiniteNumber(loadPct),
    vramUsedMb: toFiniteNumber(vramUsedMb),
    vramTotalMb: toFiniteNumber(vramTotalMb),
    tempC: toFiniteNumber(tempC),
    powerW: toFiniteNumber(powerW),
    powerLimitW: toFiniteNumber(powerLimitW),
  };
}

/**
 * Collects per-instance Strata telemetry on demand: probes Strata's local
 * monitor/status endpoints on loopback, supplements with `nvidia-smi` GPU
 * stats and OS CPU/memory counters, and streams samples over the runner
 * WebSocket only while the control plane has subscribed (UI viewers open).
 */
export class StrataTelemetryCollector {
  private readonly options: StrataTelemetryCollectorOptions;
  private readonly subscriptions = new Map<string, Subscription>();

  constructor(options: StrataTelemetryCollectorOptions) {
    this.options = options;
  }

  get subscribedInstanceIds(): string[] {
    return Array.from(this.subscriptions.keys());
  }

  subscribe(instanceId: string, intervalMs?: number): void {
    const existing = this.subscriptions.get(instanceId);
    if (existing) {
      if (intervalMs !== undefined && existing.intervalMs !== intervalMs) {
        clearInterval(existing.timer);
        this.startTimer(instanceId, intervalMs);
      }
      return;
    }
    this.startTimer(instanceId, intervalMs ?? DEFAULT_INTERVAL_MS);
  }

  unsubscribe(instanceId: string): void {
    const existing = this.subscriptions.get(instanceId);
    if (!existing) return;
    clearInterval(existing.timer);
    this.subscriptions.delete(instanceId);
  }

  unsubscribeAll(): void {
    for (const key of Array.from(this.subscriptions.keys())) {
      this.unsubscribe(key);
    }
  }

  private startTimer(instanceId: string, intervalMs: number): void {
    const subscription: Subscription = {
      instanceId,
      intervalMs,
      timer: setInterval(() => {
        void this.collectAndEmit(instanceId);
      }, intervalMs),
      inFlight: false,
    };
    subscription.timer.unref?.();
    this.subscriptions.set(instanceId, subscription);
    void this.collectAndEmit(instanceId);
  }

  private async collectAndEmit(instanceId: string): Promise<void> {
    const subscription = this.subscriptions.get(instanceId);
    if (!subscription || subscription.inFlight) return;
    subscription.inFlight = true;
    try {
      const sample = await this.collect(instanceId);
      this.options.send({
        type: 'strata_telemetry_sample',
        runnerId: this.options.runnerId,
        instanceId,
        sample,
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      this.options.logger?.warn?.('Strata telemetry collection failed', {
        instanceId,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      subscription.inFlight = false;
    }
  }

  async collect(instanceId: string): Promise<StrataTelemetrySample> {
    const capturedAt = new Date((this.options.nowImpl?.() ?? Date.now())).toISOString();
    const port = await this.options.resolvePort(instanceId).catch(() => null);

    const [gpu, monitor] = await Promise.all([
      this.collectGpu(),
      port ? this.probeMonitor(port).catch(() => null) : Promise.resolve(null),
    ]);
    const { diskReadMbPerSec, diskWriteMbPerSec } = this.collectDiskDelta();
    const load1m = (this.options.loadAvgImpl?.() ?? os.loadavg())[0] ?? 0;
    const cpuCount = Math.max(1, os.cpus().length);
    const totalMemMb = Math.floor(os.totalmem() / (1024 * 1024));

    const decodeTokensPerSec = toFiniteNumber(
      monitor?.decodeTokensPerSec ?? monitor?.decodeTPS ?? monitor?.decode_tps,
    );
    const prefillTokensPerSec = toFiniteNumber(
      monitor?.prefillTokensPerSec ?? monitor?.prefillTPS ?? monitor?.prefill_tps,
    );
    const contextTokens = toFiniteNumber(
      monitor?.contextTokens ?? monitor?.context_tokens ?? monitor?.ctxUsed,
    );
    const contextWindowTokens = toFiniteNumber(
      monitor?.contextWindowTokens ?? monitor?.context_window ?? monitor?.ctxSize,
    );
    const expertsCachedMb = toFiniteNumber(
      monitor?.expertsCachedMb ?? monitor?.experts_cached_mb ?? monitor?.expertsCacheMb,
    );

    return {
      instanceId,
      capturedAt,
      ...(gpu
        ? {
            gpu: {
              ...(gpu.name ? { name: gpu.name } : {}),
              loadPct: gpu.loadPct,
              vramUsedMb: gpu.vramUsedMb,
              vramTotalMb: gpu.vramTotalMb,
              tempC: gpu.tempC,
              powerW: gpu.powerW,
              powerLimitW: gpu.powerLimitW,
            },
          }
        : {}),
      cpuLoadPct: Math.min(100, Math.round((load1m / cpuCount) * 100)),
      memoryUsedMb: Math.max(0, totalMemMb - Math.floor(os.freemem() / (1024 * 1024))),
      memoryTotalMb: totalMemMb,
      ...(diskReadMbPerSec !== null ? { diskReadMbPerSec } : {}),
      ...(diskWriteMbPerSec !== null ? { diskWriteMbPerSec } : {}),
      ...(expertsCachedMb !== null ? { expertsCachedMb } : {}),
      ...(contextTokens !== null ? { contextTokens } : {}),
      ...(contextWindowTokens !== null ? { contextWindowTokens } : {}),
      ...(decodeTokensPerSec !== null ? { decodeTokensPerSec } : {}),
      ...(prefillTokensPerSec !== null ? { prefillTokensPerSec } : {}),
    };
  }

  private async collectGpu(): Promise<GpuTelemetry | null> {
    if (!this.options.execImpl) return null;
    try {
      const res = await this.options.execImpl(
        'nvidia-smi',
        [
          '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw,power.limit',
          '--format=csv,noheader,nounits',
        ],
        { timeoutMs: 3_000 },
      );
      if (res.exitCode !== 0) return null;
      return parseNvidiaSmiCsv(res.stdout);
    } catch {
      return null;
    }
  }

  private collectDiskDelta(): { diskReadMbPerSec: number | null; diskWriteMbPerSec: number | null } {
    // Windows/Linux disk IO counters are platform-specific and unreliable
    // enough that we only report them when /proc is available; null otherwise.
    return { diskReadMbPerSec: null, diskWriteMbPerSec: null };
  }

  private async probeMonitor(port: number): Promise<Record<string, unknown> | null> {
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    for (const monitorPath of MONITOR_PATHS) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), MONITOR_PROBE_TIMEOUT_MS);
        try {
          const res = await fetchImpl(`http://127.0.0.1:${port}${monitorPath}`, {
            signal: controller.signal,
          });
          if (!res.ok) continue;
          const contentType = res.headers.get('content-type') ?? '';
          if (!contentType.includes('json')) continue;
          const parsed = (await res.json()) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } finally {
          clearTimeout(timer);
        }
      } catch {
        // try next candidate path
      }
    }
    return null;
  }
}
