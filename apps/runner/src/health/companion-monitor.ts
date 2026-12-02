import type {
  HarnessType,
  ProviderHealthReportItem,
  ProviderHealthState,
  RunnerCapability,
  RunnerToServerMessage,
} from '@agentmesh/shared';
import {
  detectRunnerCapabilities,
  type CapabilityDetector,
} from '../runner-daemon.js';

export type ProviderHealthReportMessage = Extract<
  RunnerToServerMessage,
  { type: 'provider_health_report' }
>;

export interface CompanionProbeResult {
  healthState: ProviderHealthState;
  httpStatus: number | null;
  cooldownSeconds?: number;
  detail: string;
  probedUrl: string;
  checkedAt: string;
}

export interface CompanionMonitorLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface CompanionMonitorOptions {
  runnerId: string;
  aipCompanionUrl?: string;
  /** Account ID for the on-prem companion provider, when known. */
  companionAccountId?: string;
  /** Harnesses routed through the AIP companion (default: `['claude', 'codex']`). */
  companionHarnesses?: HarnessType[];
  /** Probe cadence in milliseconds (default: 30_000). */
  intervalMs?: number;
  /** HTTP request timeout per probe in milliseconds (default: 4_000). */
  probeTimeoutMs?: number;
  /** Send `provider_health_report` over WS. */
  sendReport: (message: ProviderHealthReportMessage) => boolean | void;
  /** Probe installed CLI binaries (`agy`, `copilot`, `claude`, `codex`). */
  detectCapabilities?: CapabilityDetector;
  /** Injectable `fetch` implementation for testing. */
  fetchImpl?: typeof fetch;
  /** Run an immediate probe on `start()` (default: true). */
  probeOnStart?: boolean;
  logger?: CompanionMonitorLogger;
}

const defaultLogger: CompanionMonitorLogger = {
  info(message, meta) {
    console.log(
      meta ? `[companion-monitor] ${message} ${JSON.stringify(meta)}` : `[companion-monitor] ${message}`,
    );
  },
  warn(message, meta) {
    console.warn(
      meta ? `[companion-monitor] ${message} ${JSON.stringify(meta)}` : `[companion-monitor] ${message}`,
    );
  },
  error(message, meta) {
    console.error(
      meta ? `[companion-monitor] ${message} ${JSON.stringify(meta)}` : `[companion-monitor] ${message}`,
    );
  },
};

function buildProbeUrls(baseUrl: string): string[] {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (
    /\/v1\/models$/i.test(trimmed) ||
    /\/models$/i.test(trimmed) ||
    /\/healthz?$/i.test(trimmed)
  ) {
    return [trimmed];
  }
  return [`${trimmed}/v1/models`, `${trimmed}/health`];
}

/**
 * Probes an AIP/on-prem companion endpoint (e.g. `http://127.0.0.1:11434/v1/models`
 * or `/health`) and maps HTTP/network results into a `ProviderHealthState`.
 */
export async function probeCompanionEndpoint(
  aipCompanionUrl: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<CompanionProbeResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 4_000;
  const candidates = buildProbeUrls(aipCompanionUrl);
  let lastError: string | null = null;
  let lastUrl = candidates[0] ?? aipCompanionUrl;

  for (let i = 0; i < candidates.length; i += 1) {
    const targetUrl = candidates[i]!;
    lastUrl = targetUrl;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort('Probe timeout'), timeoutMs);

    try {
      const response = await fetchFn(targetUrl, {
        method: 'GET',
        signal: controller.signal,
      });
      clearTimeout(timer);
      const checkedAt = new Date().toISOString();

      // If /v1/models returns 404 and we have a /health fallback, try the fallback
      if (response.status === 404 && i + 1 < candidates.length) {
        continue;
      }

      if (response.ok) {
        return {
          healthState: 'healthy',
          httpStatus: response.status,
          detail: `AIP companion healthy (${targetUrl} -> HTTP ${response.status})`,
          probedUrl: targetUrl,
          checkedAt,
        };
      }

      if (response.status === 429) {
        return {
          healthState: 'cooldown',
          httpStatus: 429,
          cooldownSeconds: 60,
          detail: `AIP companion rate-limited (${targetUrl} -> HTTP 429)`,
          probedUrl: targetUrl,
          checkedAt,
        };
      }

      if (response.status >= 500) {
        return {
          healthState: 'degraded',
          httpStatus: response.status,
          cooldownSeconds: 60,
          detail: `AIP companion degraded (${targetUrl} -> HTTP ${response.status})`,
          probedUrl: targetUrl,
          checkedAt,
        };
      }

      return {
        healthState: 'degraded',
        httpStatus: response.status,
        detail: `AIP companion returned HTTP ${response.status} (${targetUrl})`,
        probedUrl: targetUrl,
        checkedAt,
      };
    } catch (err) {
      clearTimeout(timer);
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    healthState: 'degraded',
    httpStatus: 503,
    cooldownSeconds: 30,
    detail: `AIP companion unreachable (${lastUrl}): ${lastError ?? 'connection failed'}`,
    probedUrl: lastUrl,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Periodically probes `AIP_COMPANION_URL` and local CLI binary availability
 * (`agy`, `copilot`, `claude`, `codex`) and publishes `provider_health_report`
 * messages over the runner WebSocket connection.
 */
export class CompanionMonitor {
  private readonly runnerId: string;
  private readonly aipCompanionUrl?: string;
  private readonly companionAccountId?: string;
  private readonly companionHarnesses: readonly HarnessType[];
  private readonly intervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly sendReport: (message: ProviderHealthReportMessage) => boolean | void;
  private readonly detectCapabilities: CapabilityDetector;
  private readonly fetchImpl?: typeof fetch;
  private readonly probeOnStart: boolean;
  private readonly logger: CompanionMonitorLogger;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight = false;
  private _lastReports: ProviderHealthReportItem[] = [];
  private _lastCompanionProbe: CompanionProbeResult | null = null;

  constructor(options: CompanionMonitorOptions) {
    this.runnerId = options.runnerId;
    this.aipCompanionUrl = options.aipCompanionUrl?.trim() || undefined;
    this.companionAccountId = options.companionAccountId;
    this.companionHarnesses = options.companionHarnesses ?? ['claude', 'codex'];
    this.intervalMs = options.intervalMs ?? 30_000;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 4_000;
    this.sendReport = options.sendReport;
    this.detectCapabilities = options.detectCapabilities ?? detectRunnerCapabilities;
    this.fetchImpl = options.fetchImpl;
    this.probeOnStart = options.probeOnStart ?? true;
    this.logger = options.logger ?? defaultLogger;
  }

  get isRunning(): boolean {
    return this.running;
  }

  get lastReports(): readonly ProviderHealthReportItem[] {
    return this._lastReports;
  }

  get lastCompanionProbe(): CompanionProbeResult | null {
    return this._lastCompanionProbe;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;

    if (this.probeOnStart) {
      void this.probeOnce().catch((err) => {
        this.logger.warn('Initial health probe failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }

    this.timer = setInterval(() => {
      void this.probeOnce().catch((err) => {
        this.logger.warn('Periodic health probe failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async probeOnce(): Promise<ProviderHealthReportItem[]> {
    if (this.inFlight) {
      return this._lastReports;
    }
    this.inFlight = true;

    try {
      const checkedAt = new Date().toISOString();
      const [capabilities, companionProbe] = await Promise.all([
        this.detectCapabilities().catch((): RunnerCapability[] => []),
        this.aipCompanionUrl
          ? probeCompanionEndpoint(this.aipCompanionUrl, {
              timeoutMs: this.probeTimeoutMs,
              fetchImpl: this.fetchImpl,
            })
          : Promise.resolve(null),
      ]);

      this._lastCompanionProbe = companionProbe;

      const capByHarness = new Map<HarnessType, RunnerCapability>();
      for (const cap of capabilities) {
        capByHarness.set(cap.harness, cap);
      }

      const reports: ProviderHealthReportItem[] = [];
      const reportedCompanionHarnesses = new Set<HarnessType>();

      for (const cap of capabilities) {
        const isCompanionHarness =
          companionProbe !== null && this.companionHarnesses.includes(cap.harness);

        if (!cap.available) {
          reports.push({
            harness: cap.harness,
            healthState: 'disabled',
            detail: cap.error ?? `CLI binary "${cap.harness}" not found on PATH`,
            checkedAt,
          });
          continue;
        }

        if (isCompanionHarness && companionProbe) {
          reportedCompanionHarnesses.add(cap.harness);
          reports.push({
            ...(this.companionAccountId ? { accountId: this.companionAccountId } : {}),
            harness: cap.harness,
            ...(this.aipCompanionUrl ? { baseUrl: this.aipCompanionUrl } : {}),
            healthState: companionProbe.healthState,
            httpStatus: companionProbe.httpStatus,
            ...(companionProbe.cooldownSeconds !== undefined
              ? { cooldownSeconds: companionProbe.cooldownSeconds }
              : {}),
            detail: companionProbe.detail,
            checkedAt: companionProbe.checkedAt,
          });
        } else {
          reports.push({
            harness: cap.harness,
            healthState: 'healthy',
            detail: cap.version
              ? `${cap.harness} CLI available (${cap.version})`
              : `${cap.harness} CLI available`,
            checkedAt,
          });
        }
      }

      // Ensure companion status is still emitted even when capabilities list is empty or binary absent
      if (companionProbe) {
        for (const harness of this.companionHarnesses) {
          if (reportedCompanionHarnesses.has(harness)) {
            continue;
          }
          if (!capByHarness.has(harness)) {
            reports.push({
              ...(this.companionAccountId ? { accountId: this.companionAccountId } : {}),
              harness,
              ...(this.aipCompanionUrl ? { baseUrl: this.aipCompanionUrl } : {}),
              healthState: companionProbe.healthState,
              httpStatus: companionProbe.httpStatus,
              ...(companionProbe.cooldownSeconds !== undefined
                ? { cooldownSeconds: companionProbe.cooldownSeconds }
                : {}),
              detail: companionProbe.detail,
              checkedAt: companionProbe.checkedAt,
            });
          }
        }
      }

      this._lastReports = reports;

      if (reports.length > 0) {
        this.sendReport({
          type: 'provider_health_report',
          runnerId: this.runnerId,
          reports,
        });
      }

      return reports;
    } finally {
      this.inFlight = false;
    }
  }
}
