import { createHash } from 'node:crypto';
import path from 'node:path';
import type {
  HarnessType,
  ProviderHealthProbeTarget,
  ProviderHealthReportItem,
  ProviderHealthState,
  RunnerCapability,
  RunnerToServerMessage,
} from '@agentmesh/shared';
import { buildCompanionVaultEnv } from '../harnesses/auth-bundle.js';
import { tightenAipCredentialDirs } from '../harnesses/cli-discovery.js';
import type { execInProcessGroup } from '../process/kill-tree.js';
import { stripWindowsExecutableExtension } from '../process/path-resolver.js';
import {
  detectRunnerCapabilities,
  type CapabilityDetector,
} from '../runner-daemon.js';
import {
  buildProbeUrls,
  probeCompanionHealthCommand,
  probeCustomEndpoint,
  type CustomEndpointProbeResult,
} from './endpoint-probe.js';

export {
  buildModelsProbeUrl,
  buildProbeUrls,
  probeCompanionHealthCommand,
  probeCustomEndpoint,
  type CustomEndpointProbeResult,
} from './endpoint-probe.js';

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
  /** Optional dynamic allowlist of companion binaries for command health probes. */
  getAllowedWrapperBinaries?: () => readonly string[];
  /** Optional resolver mapping a companion binary name to auth-vault lookup keys (e.g. companion ID, name, binary). */
  resolveCompanionVaultKeys?: (binary: string) => readonly string[];
  /**
   * Optional predicate deciding whether this runner should run periodic command
   * health probes (e.g. `aip status`) for a companion binary. Returning `false`
   * lets peer runners stay passive while a single elected authority runner
   * probes and refreshes rotating OAuth tokens.
   */
  shouldProbeCompanionCommand?: (companionBinary: string) => boolean;
  /**
   * Called after a companion command health probe (e.g. `aip status`) completes.
   * The probe may rotate OAuth credentials in the local vault dir, so the daemon
   * uses this to rehash applied companion bundles and push refreshes to peers.
   * When `probe.authFailure` is set, the backend rejected the companion's
   * credentials and the local vault may have been rewritten to a revoked state —
   * callers should not fan that state out as a rotation.
   */
  onCommandProbeComplete?: (
    companionBinary: string,
    probe: CustomEndpointProbeResult,
  ) => void | Promise<void>;
  /** Injectable command runner for testing command health probes. */
  execImpl?: typeof execInProcessGroup;
  /** Runner state root for companion auth vault env resolution. */
  stateRoot?: string;
  /** Base environment for companion health command probes. */
  baseEnv?: NodeJS.ProcessEnv;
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

function normalizeProbeGroupKey(baseUrl: string, apiKey?: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  let normalizedUrl: string;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, '');
    normalizedUrl = `${parsed.origin.toLowerCase()}${pathname}`;
  } catch {
    normalizedUrl = trimmed.toLowerCase();
  }
  const trimmedKey = apiKey?.trim();
  const keyTag = trimmedKey
    ? createHash('sha256').update(trimmedKey, 'utf8').digest('hex').slice(0, 12)
    : 'noauth';
  return `${normalizedUrl}#${keyTag}`;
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
  private readonly getAllowedWrapperBinaries?: () => readonly string[];
  private readonly resolveCompanionVaultKeys?: (binary: string) => readonly string[];
  private readonly shouldProbeCompanionCommand?: (companionBinary: string) => boolean;
  private readonly onCommandProbeComplete?: (
    companionBinary: string,
    probe: CustomEndpointProbeResult,
  ) => void | Promise<void>;
  private readonly execImpl?: typeof execInProcessGroup;
  private readonly stateRoot?: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly probeOnStart: boolean;
  private readonly logger: CompanionMonitorLogger;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlight = false;
  private _lastReports: ProviderHealthReportItem[] = [];
  private _lastCompanionProbe: CompanionProbeResult | null = null;
  private providerTargets: ProviderHealthProbeTarget[] = [];
  private lastReportedTargetStates = new Map<string, ProviderHealthState>();
  private pendingForceProbe = false;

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
    this.getAllowedWrapperBinaries = options.getAllowedWrapperBinaries;
    this.resolveCompanionVaultKeys = options.resolveCompanionVaultKeys;
    this.shouldProbeCompanionCommand = options.shouldProbeCompanionCommand;
    this.onCommandProbeComplete = options.onCommandProbeComplete;
    this.execImpl = options.execImpl;
    this.stateRoot = options.stateRoot;
    this.baseEnv = options.baseEnv ?? process.env;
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

  getProviderTargets(): readonly ProviderHealthProbeTarget[] {
    return this.providerTargets;
  }

  setProviderTargets(
    targets: readonly ProviderHealthProbeTarget[],
    options: { forceProbe?: boolean } = {},
  ): void {
    const normalized = [...targets].sort((a, b) => a.accountId.localeCompare(b.accountId));
    const prevKey = JSON.stringify(this.providerTargets);
    const nextKey = JSON.stringify(normalized);
    const targetsChanged = prevKey !== nextKey;

    if (!targetsChanged && !options.forceProbe) {
      return;
    }

    if (targetsChanged) {
      const activeIds = new Set(normalized.map((t) => t.accountId));
      for (const id of this.lastReportedTargetStates.keys()) {
        if (!activeIds.has(id)) {
          this.lastReportedTargetStates.delete(id);
        }
      }

      this.providerTargets = normalized;
      this.logger.info('Synced custom provider probe targets', {
        count: normalized.length,
        targets: normalized.map((t) => ({ accountId: t.accountId, harness: t.harness, baseUrl: t.baseUrl })),
      });
    }

    if (this.running) {
      if (this.inFlight) {
        if (options.forceProbe || targetsChanged) {
          this.pendingForceProbe = true;
        }
        return;
      }
      void this.probeOnce().catch((err) => {
        this.logger.warn('Target-sync health probe failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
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

      // Probe synced custom baseUrl & companion-command provider targets (deduplicated)
      if (this.providerTargets.length > 0) {
        const uniqueUrls = new Map<string, { url: string; apiKey?: string }>();
        const uniqueCommands = new Map<string, readonly string[]>();
        for (const target of this.providerTargets) {
          if (target.baseUrl) {
            const key = `url:${normalizeProbeGroupKey(target.baseUrl, target.apiKey)}`;
            if (!uniqueUrls.has(key)) {
              uniqueUrls.set(key, {
                url: target.baseUrl,
                ...(target.apiKey ? { apiKey: target.apiKey } : {}),
              });
            }
          } else if (target.healthCheckCommand && target.healthCheckCommand.length > 0) {
            const key = `cmd:${JSON.stringify(target.healthCheckCommand)}`;
            if (!uniqueCommands.has(key)) {
              uniqueCommands.set(key, target.healthCheckCommand);
            }
          }
        }

        const probeResults = new Map<string, CustomEndpointProbeResult>();
        const allowedBinaries = this.getAllowedWrapperBinaries?.();
        await Promise.all([
          ...Array.from(uniqueUrls.entries()).map(async ([key, entry]) => {
            const result = await probeCustomEndpoint(entry.url, {
              timeoutMs: this.probeTimeoutMs,
              fetchImpl: this.fetchImpl,
              apiKey: entry.apiKey,
            });
            probeResults.set(key, result);
          }),
          ...Array.from(uniqueCommands.entries()).map(async ([key, command]) => {
            const binary = command[0];
            const companionKey = binary
              ? stripWindowsExecutableExtension(path.basename(binary))
              : '';
            if (
              this.shouldProbeCompanionCommand &&
              companionKey &&
              !this.shouldProbeCompanionCommand(companionKey)
            ) {
              return;
            }
            const cmdEnv =
              this.stateRoot && companionKey
                ? await buildCompanionVaultEnv(
                    this.stateRoot,
                    this.resolveCompanionVaultKeys?.(companionKey) ?? [companionKey],
                    this.baseEnv,
                  )
                : this.baseEnv;
            if (companionKey?.toLowerCase() === 'aip') {
              await tightenAipCredentialDirs(cmdEnv).catch(() => undefined);
            }
            const result = await probeCompanionHealthCommand(command, {
              timeoutMs: Math.max(this.probeTimeoutMs, 4_000),
              allowedBinaries,
              execImpl: this.execImpl,
              env: cmdEnv,
            });
            probeResults.set(key, result);
            // The probe may have rotated OAuth credentials in the local vault
            // dir; let the daemon rehash applied companion bundles and push
            // refreshes to peer runners. Never let this break health probing.
            if (this.onCommandProbeComplete && companionKey) {
              void Promise.resolve(
                this.onCommandProbeComplete(companionKey, result),
              ).catch((err) => {
                this.logger.warn('Companion auth refresh after probe failed', {
                  companion: companionKey,
                  error: err instanceof Error ? err.message : String(err),
                });
              });
            }
          }),
        ]);

        const downCooldownSeconds = Math.max(45, Math.ceil(this.intervalMs / 1000) + 15);
        for (const target of this.providerTargets) {
          const key = target.baseUrl
            ? `url:${normalizeProbeGroupKey(target.baseUrl, target.apiKey)}`
            : target.healthCheckCommand && target.healthCheckCommand.length > 0
              ? `cmd:${JSON.stringify(target.healthCheckCommand)}`
              : null;
          if (!key) continue;
          const probe = probeResults.get(key);
          if (!probe) continue;

          const prevState = this.lastReportedTargetStates.get(target.accountId);
          if (prevState !== probe.healthState) {
            this.lastReportedTargetStates.set(target.accountId, probe.healthState);
            const logPayload = {
              accountId: target.accountId,
              name: target.name,
              harness: target.harness,
              baseUrl: target.baseUrl ?? null,
              healthCheckCommand: target.healthCheckCommand ?? null,
              previousState: prevState ?? null,
              healthState: probe.healthState,
              httpStatus: probe.httpStatus,
              detail: probe.detail,
            };
            if (probe.healthState === 'healthy') {
              this.logger.info('Custom provider endpoint recovered/healthy', logPayload);
            } else {
              this.logger.warn('Custom provider endpoint unhealthy', logPayload);
            }
          }

          reports.push({
            accountId: target.accountId,
            harness: target.harness,
            ...(target.baseUrl ? { baseUrl: target.baseUrl } : {}),
            healthState: probe.healthState,
            httpStatus: probe.httpStatus,
            ...(probe.healthState === 'cooldown'
              ? {
                  cooldownSeconds:
                    probe.httpStatus === 429 ? (probe.cooldownSeconds ?? 60) : downCooldownSeconds,
                }
              : {}),
            detail: probe.detail,
            checkedAt: probe.checkedAt,
          });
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
      if (this.pendingForceProbe && this.running) {
        this.pendingForceProbe = false;
        void this.probeOnce().catch((err) => {
          this.logger.warn('Pending forced health probe failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }
  }
}
