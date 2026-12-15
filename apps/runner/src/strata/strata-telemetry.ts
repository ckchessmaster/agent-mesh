import os from 'node:os';
import type { StrataTelemetrySample } from '@agentmesh/shared';
import type { StrataExecFn } from './strata-manager.js';

const DEFAULT_INTERVAL_MS = 2_000;
const MONITOR_PROBE_TIMEOUT_MS = 1_500;

/** Candidate local Strata monitor endpoints (auto-discovered; all optional). */
const MONITOR_PATHS = ['/metrics', '/status', '/monitor', '/v1/monitor', '/api/monitor'];

export interface StrataTelemetryEndpoint {
  port: number;
  apiKey?: string | null;
}

export interface GpuTelemetry {
  name: string | null;
  loadPct: number | null;
  vramUsedMb: number | null;
  vramTotalMb: number | null;
  tempC: number | null;
  powerW: number | null;
  powerLimitW: number | null;
  pcieRxMbPerSec?: number | null;
  pcieTxMbPerSec?: number | null;
}

export interface StrataTelemetryCollectorOptions {
  runnerId: string;
  send: (message: Record<string, unknown>) => void;
  /** Resolves the loopback port for an instance (null when unavailable). */
  resolvePort?: (instanceId: string) => Promise<number | null>;
  /** Resolves the loopback port + optional API key for authenticated monitor probes. */
  resolveEndpoint?: (instanceId: string) => Promise<StrataTelemetryEndpoint | null>;
  execImpl?: StrataExecFn;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  nowImpl?: () => number;
  loadAvgImpl?: () => number[];
  cpusImpl?: () => os.CpuInfo[];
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function bytesToMb(bytes: number | null): number | null {
  if (bytes === null || bytes < 0) return null;
  return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

function round1(value: number | null): number | null {
  if (value === null) return null;
  return Math.round(value * 10) / 10;
}

function clampPct(value: number | null): number | null {
  if (value === null) return null;
  return Math.min(100, Math.max(0, value));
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
  private prevCpuTimes: { idle: number; total: number } | null = null;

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
    const endpoint = this.options.resolveEndpoint
      ? await this.options.resolveEndpoint(instanceId).catch(() => null)
      : this.options.resolvePort
        ? await this.options
            .resolvePort(instanceId)
            .then((port) => (port ? { port, apiKey: null } : null))
            .catch(() => null)
        : null;

    const [gpuFromSmi, monitor] = await Promise.all([
      this.collectGpu(),
      endpoint
        ? this.probeMonitor(endpoint.port, endpoint.apiKey ?? null).catch(() => null)
        : Promise.resolve(null),
    ]);

    const hardware = asRecord(monitor?.hardware);
    const hardwareStatic = asRecord(monitor?.hardware_static);
    const engine = asRecord(monitor?.engine);
    const live = asRecord(monitor?.live);

    const hasMetricsGpu =
      hardware !== null &&
      (hardware.gpu_util !== undefined ||
        hardware.gpu_mem_used !== undefined ||
        hardware.gpu_temp !== undefined ||
        hardware.gpu_power !== undefined);
    const gpu: GpuTelemetry | null = hasMetricsGpu
      ? {
          name:
            typeof hardwareStatic?.gpu_name === 'string' && hardwareStatic.gpu_name.trim()
              ? hardwareStatic.gpu_name.trim()
              : (gpuFromSmi?.name ?? null),
          loadPct: clampPct(toFiniteNumber(hardware?.gpu_util)) ?? gpuFromSmi?.loadPct ?? null,
          vramUsedMb:
            bytesToMb(toFiniteNumber(hardware?.gpu_mem_used)) ?? gpuFromSmi?.vramUsedMb ?? null,
          vramTotalMb:
            bytesToMb(toFiniteNumber(hardware?.gpu_mem_total)) ??
            toFiniteNumber(hardwareStatic?.gpu_vram_total_mib) ??
            gpuFromSmi?.vramTotalMb ??
            null,
          tempC: toFiniteNumber(hardware?.gpu_temp) ?? gpuFromSmi?.tempC ?? null,
          powerW: round1(toFiniteNumber(hardware?.gpu_power)) ?? gpuFromSmi?.powerW ?? null,
          powerLimitW:
            round1(toFiniteNumber(hardware?.gpu_power_limit)) ?? gpuFromSmi?.powerLimitW ?? null,
          pcieRxMbPerSec: round1(toFiniteNumber(hardware?.gpu_pcie_rx_mb)),
          pcieTxMbPerSec: round1(toFiniteNumber(hardware?.gpu_pcie_tx_mb)),
        }
      : gpuFromSmi;

    const { diskReadMbPerSec: procDiskRead, diskWriteMbPerSec: procDiskWrite } =
      this.collectDiskDelta();
    const diskReadMbPerSec =
      round1(toFiniteNumber(hardware?.disk_read_mb)) ?? procDiskRead;
    const diskWriteMbPerSec =
      round1(toFiniteNumber(hardware?.disk_write_mb)) ?? procDiskWrite;

    const metricsCpu = clampPct(toFiniteNumber(hardware?.cpu));
    const cpuLoadPct = metricsCpu !== null ? Math.round(metricsCpu) : this.collectCpuLoadPct();

    const totalMemMb =
      bytesToMb(toFiniteNumber(hardware?.ram_total)) ??
      Math.floor(os.totalmem() / (1024 * 1024));
    const memoryUsedMb =
      bytesToMb(toFiniteNumber(hardware?.ram_used)) ??
      Math.max(0, totalMemMb - Math.floor(os.freemem() / (1024 * 1024)));

    const liveState = typeof live?.state === 'string' ? live.state : null;
    const liveActive = liveState !== null && liveState !== 'idle';

    const decodeTokensPerSec = toFiniteNumber(
      (liveActive ? (live?.tok_s ?? live?.tok_s_mean) : undefined) ??
        hardware?.tok_s ??
        hardware?.tok_s_mean ??
        monitor?.decodeTokensPerSec ??
        monitor?.decodeTPS ??
        monitor?.decode_tps,
    );
    const prefillTokensPerSec = toFiniteNumber(
      (liveActive ? live?.prefill_tok_s_mean : undefined) ??
        hardware?.prefill_tok_s_mean ??
        monitor?.prefillTokensPerSec ??
        monitor?.prefillTPS ??
        monitor?.prefill_tps,
    );
    const contextTokens = toFiniteNumber(
      live?.prompt_tokens ??
        (monitor?.busy === true ? monitor?.prompt_tokens : undefined) ??
        monitor?.contextTokens ??
        monitor?.context_tokens ??
        monitor?.ctxUsed,
    );
    const contextWindowTokens = toFiniteNumber(
      engine?.max_context ??
        engine?.context ??
        monitor?.contextWindowTokens ??
        monitor?.context_window ??
        monitor?.ctxSize,
    );
    const expertsCachedMb = toFiniteNumber(
      engine?.expert_cache_mib ??
        monitor?.expertsCachedMb ??
        monitor?.experts_cached_mb ??
        monitor?.expertsCacheMb,
    );
    const modelId =
      typeof engine?.model === 'string' && engine.model.trim() ? engine.model.trim() : null;
    const isUnloaded =
      monitor?.loaded === false ||
      monitor?.running === false ||
      monitor?.state === 'unloaded' ||
      monitor?.status === 'unloaded' ||
      engine?.state === 'unloaded';

    return {
      instanceId,
      capturedAt,
      ...(isUnloaded ? { state: 'unloaded' as const } : {}),
      ...(modelId ? { modelId } : {}),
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
              ...(gpu.pcieRxMbPerSec != null ? { pcieRxMbPerSec: gpu.pcieRxMbPerSec } : {}),
              ...(gpu.pcieTxMbPerSec != null ? { pcieTxMbPerSec: gpu.pcieTxMbPerSec } : {}),
            },
          }
        : {}),
      cpuLoadPct,
      memoryUsedMb: Math.round(memoryUsedMb),
      memoryTotalMb: Math.round(totalMemMb),
      ...(diskReadMbPerSec !== null ? { diskReadMbPerSec } : {}),
      ...(diskWriteMbPerSec !== null ? { diskWriteMbPerSec } : {}),
      ...(expertsCachedMb !== null ? { expertsCachedMb } : {}),
      ...(contextTokens !== null ? { contextTokens: Math.round(contextTokens) } : {}),
      ...(contextWindowTokens !== null
        ? { contextWindowTokens: Math.round(contextWindowTokens) }
        : {}),
      ...(decodeTokensPerSec !== null ? { decodeTokensPerSec: round1(decodeTokensPerSec) } : {}),
      ...(prefillTokensPerSec !== null
        ? { prefillTokensPerSec: round1(prefillTokensPerSec) }
        : {}),
    };
  }

  private collectCpuLoadPct(): number {
    const platform = this.options.platform ?? process.platform;
    if (platform !== 'win32' || this.options.loadAvgImpl) {
      const load1m = (this.options.loadAvgImpl?.() ?? os.loadavg())[0] ?? 0;
      const cpuCount = Math.max(1, (this.options.cpusImpl?.() ?? os.cpus()).length);
      if (load1m > 0 || this.options.loadAvgImpl) {
        return Math.min(100, Math.round((load1m / cpuCount) * 100));
      }
    }
    const cpus = this.options.cpusImpl?.() ?? os.cpus();
    let idle = 0;
    let total = 0;
    for (const cpu of cpus) {
      idle += cpu.times.idle;
      total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
    }
    const prev = this.prevCpuTimes;
    this.prevCpuTimes = { idle, total };
    if (!prev || total <= prev.total) return 0;
    const deltaTotal = total - prev.total;
    const deltaIdle = Math.max(0, idle - prev.idle);
    return Math.min(100, Math.max(0, Math.round(((deltaTotal - deltaIdle) / deltaTotal) * 100)));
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

  private async probeMonitor(
    port: number,
    apiKey: string | null = null,
  ): Promise<Record<string, unknown> | null> {
    const fetchImpl = this.options.fetchImpl ?? globalThis.fetch;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    for (const monitorPath of MONITOR_PATHS) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), MONITOR_PROBE_TIMEOUT_MS);
        try {
          const res = await fetchImpl(`http://127.0.0.1:${port}${monitorPath}`, {
            headers,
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
