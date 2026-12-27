import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  HarnessTypeSchema,
  type CompanionProbeSpec,
  type HarnessSyncItemStatus,
  type HarnessSyncMode,
  type HarnessType,
  type RunnerCapability,
  type RunnerHarnessSyncStatus,
} from '@agentmesh/shared';
import {
  isCompanionBinaryAvailable,
  installCompanion,
  syncCliAuthState,
  type InstallCompanionOptions,
  type InstallCompanionResult,
} from './cli-discovery.js';
import {
  installOrUpdateHarness,
  type InstallHarnessOptions,
  type InstallHarnessResult,
} from './harness-installer.js';

const UNREACHABLE_BACKOFF_HOURS = [1, 4, 12, 24] as const;
const PERIODIC_CHECK_INTERVAL_MS = 30 * 60 * 1000;
const STATE_FILENAME = 'harness-sync-state.json';

interface PersistedItemRecord {
  lastCheckedAt?: string;
  lastUpdatedAt?: string;
  consecutiveUnreachable?: number;
  nextRetryAt?: string | null;
  lastState?: HarnessSyncItemStatus['state'];
  lastDetail?: string | null;
  lastMethod?: string | null;
  lastVersion?: string | null;
}

interface PersistedHarnessSyncState {
  version: 1;
  lastRunAt?: string | null;
  lastCompletedAt?: string | null;
  lastUpdateCompletedAt?: string | null;
  items: Record<string, PersistedItemRecord>;
}

export interface HarnessManagerSyncRequest {
  mode?: HarnessSyncMode;
  harnesses?: readonly HarnessType[];
  companionIds?: readonly string[];
  force?: boolean;
  requestId?: string;
}

interface NormalizedSyncRequest {
  mode: HarnessSyncMode;
  harnesses: HarnessType[] | 'all';
  companions: string[] | 'all';
  force: boolean;
  requestId?: string;
}

function normalizeSyncRequest(req: HarnessManagerSyncRequest): NormalizedSyncRequest {
  const hasHarnesses = req.harnesses !== undefined;
  const hasCompanions = req.companionIds !== undefined;
  const harnesses: HarnessType[] | 'all' =
    !hasHarnesses && !hasCompanions
      ? 'all'
      : hasHarnesses
        ? Array.from(new Set(req.harnesses))
        : [];
  const companions: string[] | 'all' =
    !hasHarnesses && !hasCompanions
      ? 'all'
      : hasCompanions
        ? Array.from(new Set(req.companionIds))
        : [];
  return {
    mode: req.mode ?? 'ensure_missing',
    harnesses,
    companions,
    force: Boolean(req.force),
    requestId: req.requestId,
  };
}

function mergeNormalizedRequests(
  base: NormalizedSyncRequest | null,
  incoming: NormalizedSyncRequest,
): NormalizedSyncRequest {
  if (!base) return incoming;
  const harnesses: HarnessType[] | 'all' =
    base.harnesses === 'all' || incoming.harnesses === 'all'
      ? 'all'
      : Array.from(new Set([...base.harnesses, ...incoming.harnesses]));
  const companions: string[] | 'all' =
    base.companions === 'all' || incoming.companions === 'all'
      ? 'all'
      : Array.from(new Set([...base.companions, ...incoming.companions]));
  return {
    mode: base.mode === 'update_all' || incoming.mode === 'update_all' ? 'update_all' : 'ensure_missing',
    harnesses,
    companions,
    force: base.force || incoming.force,
    requestId: incoming.requestId ?? base.requestId,
  };
}

function isCompanionApplicableForPlatform(
  platform: NodeJS.Platform,
  companion: Pick<CompanionProbeSpec, 'installCommand' | 'installCommandWindows'>,
): boolean {
  const hasPosix = Boolean(companion.installCommand?.trim());
  const hasWin = Boolean(companion.installCommandWindows?.trim());
  if (platform === 'win32') {
    // On Windows we run PowerShell for installCommandWindows, or fall back to bash for installCommand.
    return hasWin || hasPosix;
  }
  return hasPosix;
}

export interface HarnessManagerSyncOutcome {
  ok: boolean;
  accepted: boolean;
  deferred: boolean;
  status: RunnerHarnessSyncStatus;
  capabilities?: RunnerCapability[];
  error?: string | null;
}

export interface HarnessManagerOptions {
  stateRoot: string;
  enabled: boolean;
  updateIntervalHours: number;
  startupDelayMs: number;
  syncTimeoutMs: number;
  versionPins?: Partial<Record<HarnessType, string>>;
  agentExecution: boolean;
  labels: readonly string[];
  allowDbCompanions: boolean;
  platform?: NodeJS.Platform;
  homeDir?: string;
  now?: () => number;
  getActiveTurnCount: () => number;
  getCapabilities: () => RunnerCapability[] | null;
  refreshCapabilities: (force: boolean) => Promise<RunnerCapability[] | null>;
  getSyncedCompanions: () => readonly CompanionProbeSpec[];
  isCompanionPermitted: (binary: string) => boolean;
  onStatusChange?: (
    status: RunnerHarnessSyncStatus,
    capabilities?: RunnerCapability[],
    requestId?: string,
  ) => void;
  installHarnessImpl?: (opts: InstallHarnessOptions) => Promise<InstallHarnessResult>;
  installCompanionImpl?: (opts: InstallCompanionOptions) => Promise<InstallCompanionResult>;
  isCompanionBinaryAvailableImpl?: (binary: string, baseEnv?: NodeJS.ProcessEnv) => Promise<boolean>;
  syncCliAuthStateImpl?: (
    stateRoot: string,
    sourceHome?: string,
    extraStateDirs?: readonly string[],
  ) => Promise<void>;
  /** Shared per-companion lock callbacks so manual RPC installs cannot collide with background syncs. */
  acquireCompanionLock?: (companionId: string) => boolean;
  releaseCompanionLock?: (companionId: string) => void;
  periodicCheckIntervalMs?: number;
  logger?: {
    info?: (msg: string) => void;
    warn?: (msg: string) => void;
  };
}

function harnessItemKey(harness: HarnessType): string {
  return `harness:${harness}`;
}

function companionItemKey(companionId: string): string {
  return `companion:${companionId}`;
}

function runnerMatchesRequiredLabels(
  runnerLabels: readonly string[],
  requiredLabels: readonly string[] | undefined,
): { matched: boolean; missing: string[] } {
  if (!requiredLabels || requiredLabels.length === 0) {
    return { matched: true, missing: [] };
  }
  const normalized = new Set(runnerLabels.map((l) => l.trim().toLowerCase()).filter(Boolean));
  const missing = requiredLabels.filter((req) => !normalized.has(req.trim().toLowerCase()));
  return { matched: missing.length === 0, missing };
}

function computeBackoffMs(consecutiveUnreachable: number): number {
  const idx = Math.min(Math.max(0, consecutiveUnreachable - 1), UNREACHABLE_BACKOFF_HOURS.length - 1);
  return (UNREACHABLE_BACKOFF_HOURS[idx] ?? 24) * 60 * 60 * 1000;
}

/**
 * Coordinates background installation and periodic updates for the 4 built-in
 * CLI harnesses (`claude`, `codex`, `copilot`, `agy`) and DB-configured CLI
 * companions (`aip`, etc.) with active-turn deferral and soft network backoff.
 */
export class HarnessManager {
  private readonly stateFilePath: string;
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string;
  private readonly now: () => number;
  private readonly periodicIntervalMs: number;
  private readonly installHarnessImpl: (opts: InstallHarnessOptions) => Promise<InstallHarnessResult>;
  private readonly installCompanionImpl: (
    opts: InstallCompanionOptions,
  ) => Promise<InstallCompanionResult>;
  private readonly isCompanionBinaryAvailableImpl: (
    binary: string,
    baseEnv?: NodeJS.ProcessEnv,
  ) => Promise<boolean>;
  private readonly syncCliAuthStateImpl: (
    stateRoot: string,
    sourceHome?: string,
    extraStateDirs?: readonly string[],
  ) => Promise<void>;

  private effectiveAgentExecution: boolean;
  private effectiveLabels: string[];
  private stateLoaded = false;
  private stateLoadPromise: Promise<void> | null = null;
  private pendingBackoffReset: Promise<void> | null = null;
  private persisted: PersistedHarnessSyncState = { version: 1, items: {} };
  private itemStates = new Map<string, HarnessSyncItemStatus>();
  private runState: RunnerHarnessSyncStatus['state'] = 'idle';
  private runReason: string | null = null;
  private currentTarget: string | null = null;
  private activeRun: Promise<HarnessManagerSyncOutcome> | null = null;
  private queuedDeferredRequest: NormalizedSyncRequest | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(private readonly options: HarnessManagerOptions) {
    this.stateFilePath = path.join(options.stateRoot, STATE_FILENAME);
    this.platform = options.platform ?? process.platform;
    this.homeDir =
      options.homeDir ??
      (this.platform === 'win32'
        ? process.env.USERPROFILE ?? process.env.HOME ?? os.homedir()
        : process.env.HOME ?? os.homedir());
    this.now = options.now ?? (() => Date.now());
    this.periodicIntervalMs = options.periodicCheckIntervalMs ?? PERIODIC_CHECK_INTERVAL_MS;
    this.installHarnessImpl = options.installHarnessImpl ?? installOrUpdateHarness;
    this.installCompanionImpl = options.installCompanionImpl ?? installCompanion;
    this.isCompanionBinaryAvailableImpl =
      options.isCompanionBinaryAvailableImpl ?? isCompanionBinaryAvailable;
    this.syncCliAuthStateImpl = options.syncCliAuthStateImpl ?? syncCliAuthState;
    this.effectiveAgentExecution = options.agentExecution;
    this.effectiveLabels = [...options.labels];
  }

  private isEnabled(): boolean {
    return this.options.enabled && this.effectiveAgentExecution;
  }

  private getDisabledReason(): string {
    if (!this.options.enabled) return 'auto_manage_disabled';
    return 'gpu_only';
  }

  private async ensureStateLoaded(): Promise<void> {
    if (this.stateLoaded) return;
    if (!this.stateLoadPromise) {
      this.stateLoadPromise = (async () => {
        try {
          const raw = await fs.readFile(this.stateFilePath, 'utf8');
          const parsed = JSON.parse(raw) as Partial<PersistedHarnessSyncState>;
          if (
            parsed &&
            typeof parsed === 'object' &&
            parsed.items &&
            typeof parsed.items === 'object'
          ) {
            this.persisted = {
              version: 1,
              lastRunAt: parsed.lastRunAt ?? null,
              lastCompletedAt: parsed.lastCompletedAt ?? null,
              lastUpdateCompletedAt: parsed.lastUpdateCompletedAt ?? null,
              items: { ...parsed.items },
            };
            for (const harness of HarnessTypeSchema.options) {
              const rec = this.persisted.items[harnessItemKey(harness)];
              if (rec) {
                this.itemStates.set(harnessItemKey(harness), {
                  kind: 'harness',
                  id: harness,
                  name: harness,
                  state: rec.lastState ?? 'idle',
                  version: rec.lastVersion ?? null,
                  method: rec.lastMethod ?? null,
                  detail: rec.lastDetail ?? null,
                  lastCheckedAt: rec.lastCheckedAt ?? null,
                  lastUpdatedAt: rec.lastUpdatedAt ?? null,
                  nextRetryAt: rec.nextRetryAt ?? null,
                });
              }
            }
          }
        } catch {
          // Fresh state file on first run
        } finally {
          this.stateLoaded = true;
        }
      })();
    }
    await this.stateLoadPromise;
  }

  private async saveState(): Promise<void> {
    try {
      await fs.mkdir(this.options.stateRoot, { recursive: true });
      await fs.writeFile(this.stateFilePath, JSON.stringify(this.persisted, null, 2), 'utf8');
    } catch {
      // Best-effort persistence
    }
  }

  private buildOrderedItems(): HarnessSyncItemStatus[] {
    const capabilities = this.options.getCapabilities() ?? [];
    const capByHarness = new Map(capabilities.map((c) => [c.harness, c]));
    const items: HarnessSyncItemStatus[] = [];

    for (const harness of HarnessTypeSchema.options) {
      const key = harnessItemKey(harness);
      const tracked = this.itemStates.get(key);
      const cap = capByHarness.get(harness);
      const persisted = this.persisted.items[key];
      const baseState: HarnessSyncItemStatus['state'] =
        tracked?.state ??
        persisted?.lastState ??
        (cap?.available ? 'up_to_date' : 'idle');
      items.push({
        kind: 'harness',
        id: harness,
        name: harness,
        state: baseState,
        version: cap?.version ?? tracked?.version ?? persisted?.lastVersion ?? null,
        method: tracked?.method ?? persisted?.lastMethod ?? null,
        detail: tracked?.detail ?? persisted?.lastDetail ?? null,
        lastCheckedAt: tracked?.lastCheckedAt ?? persisted?.lastCheckedAt ?? null,
        lastUpdatedAt: tracked?.lastUpdatedAt ?? persisted?.lastUpdatedAt ?? null,
        nextRetryAt: tracked?.nextRetryAt ?? persisted?.nextRetryAt ?? null,
      });
    }

    if (this.options.allowDbCompanions) {
      for (const companion of this.options.getSyncedCompanions()) {
        const key = companionItemKey(companion.id);
        const tracked = this.itemStates.get(key);
        const persisted = this.persisted.items[key];
        items.push({
          kind: 'companion',
          id: companion.id,
          name: companion.name,
          state: tracked?.state ?? persisted?.lastState ?? 'idle',
          version: tracked?.version ?? persisted?.lastVersion ?? null,
          method: tracked?.method ?? persisted?.lastMethod ?? null,
          detail: tracked?.detail ?? persisted?.lastDetail ?? null,
          lastCheckedAt: tracked?.lastCheckedAt ?? persisted?.lastCheckedAt ?? null,
          lastUpdatedAt: tracked?.lastUpdatedAt ?? persisted?.lastUpdatedAt ?? null,
          nextRetryAt: tracked?.nextRetryAt ?? persisted?.nextRetryAt ?? null,
        });
      }
    }

    return items;
  }

  getStatus(): RunnerHarnessSyncStatus {
    const enabled = this.isEnabled();
    const intervalMs = this.options.updateIntervalHours * 60 * 60 * 1000;
    const lastUpdateCompletedMs = this.persisted.lastUpdateCompletedAt
      ? Date.parse(this.persisted.lastUpdateCompletedAt)
      : Number.NaN;
    const nextScheduledAt =
      enabled && intervalMs > 0
        ? Number.isFinite(lastUpdateCompletedMs)
          ? new Date(lastUpdateCompletedMs + intervalMs).toISOString()
          : new Date(this.now() + intervalMs).toISOString()
        : null;

    return {
      state: enabled ? this.runState : 'disabled',
      enabled,
      reason: enabled ? this.runReason : this.getDisabledReason(),
      currentTarget: enabled ? this.currentTarget : null,
      lastRunAt: this.persisted.lastRunAt ?? null,
      lastCompletedAt: this.persisted.lastCompletedAt ?? null,
      nextScheduledAt,
      items: this.buildOrderedItems(),
    };
  }

  private emitStatus(capabilities?: RunnerCapability[], requestId?: string): void {
    try {
      this.options.onStatusChange?.(this.getStatus(), capabilities, requestId);
    } catch {
      // Isolate status listener errors
    }
  }

  private runBackgroundSync(request: HarnessManagerSyncRequest, context: string): void {
    void this.syncNow(request).catch((err) => {
      this.options.logger?.warn?.(
        `[harness-manager] ${context} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  private runBackgroundSyncNormalized(normalized: NormalizedSyncRequest, context: string): void {
    void this.syncNormalized(normalized).catch((err) => {
      this.options.logger?.warn?.(
        `[harness-manager] ${context} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  private mergeQueuedRequest(incoming: NormalizedSyncRequest): void {
    this.queuedDeferredRequest = mergeNormalizedRequests(this.queuedDeferredRequest, incoming);
  }

  /**
   * Clears `'skipped'` status on companions so updated DB specs or changed runner labels can re-evaluate.
   */
  resetCompanionSkippedStates(companionIds?: readonly string[]): void {
    for (const [key, item] of this.itemStates.entries()) {
      if (item.kind !== 'companion' || item.state !== 'skipped') continue;
      if (companionIds && !companionIds.includes(item.id)) continue;
      this.itemStates.set(key, { ...item, state: 'idle' });
    }
    for (const [key, rec] of Object.entries(this.persisted.items)) {
      if (!key.startsWith('companion:') || rec?.lastState !== 'skipped') continue;
      const id = key.slice('companion:'.length);
      if (companionIds && !companionIds.includes(id)) continue;
      rec.lastState = 'idle';
    }
  }

  /**
   * Records the outcome of a manual `install_companion` RPC so UI sync status reflects it accurately.
   */
  async recordManualCompanionOutcome(
    companion: { id: string; name: string },
    res: InstallCompanionResult,
    wasAlreadyAvailable = false,
  ): Promise<void> {
    await this.ensureStateLoaded();
    const key = companionItemKey(companion.id);
    const existingRec = this.persisted.items[key];
    const checkedIso = new Date(this.now()).toISOString();
    const method = this.platform === 'win32' ? 'powershell' : 'bash';

    if (res.ok) {
      if (this.persisted.items[key]) {
        this.persisted.items[key]!.consecutiveUnreachable = 0;
      }
      this.setItemStatus(key, {
        kind: 'companion',
        id: companion.id,
        name: companion.name,
        state: 'up_to_date',
        method,
        detail: wasAlreadyAvailable ? 'Updated' : 'Installed',
        lastCheckedAt: checkedIso,
        lastUpdatedAt: checkedIso,
        nextRetryAt: null,
      });
    } else if (res.skipped) {
      this.setItemStatus(key, {
        kind: 'companion',
        id: companion.id,
        name: companion.name,
        state: 'skipped',
        detail: res.error ?? 'No install script for this platform',
        lastCheckedAt: checkedIso,
        lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
        nextRetryAt: null,
      });
    } else if (res.unreachable) {
      const failures = (this.persisted.items[key]?.consecutiveUnreachable ?? 0) + 1;
      const nextRetryIso = new Date(this.now() + computeBackoffMs(failures)).toISOString();
      this.persisted.items[key] = {
        ...(this.persisted.items[key] ?? {}),
        consecutiveUnreachable: failures,
      };
      this.setItemStatus(key, {
        kind: 'companion',
        id: companion.id,
        name: companion.name,
        state: 'unreachable',
        method,
        detail: res.error ?? 'Network unreachable',
        lastCheckedAt: checkedIso,
        lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
        nextRetryAt: nextRetryIso,
      });
    } else {
      this.setItemStatus(key, {
        kind: 'companion',
        id: companion.id,
        name: companion.name,
        state: 'failed',
        method,
        detail: res.error ?? `Install exited with code ${res.exitCode}`,
        lastCheckedAt: checkedIso,
        lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
        nextRetryAt: null,
      });
    }
    await this.saveState();
    this.emitStatus(this.options.getCapabilities() ?? undefined);
  }

  setRunnerState(next: { agentExecution?: boolean; labels?: readonly string[] }): void {
    const prevEnabled = this.isEnabled();
    if (next.agentExecution !== undefined) {
      this.effectiveAgentExecution = next.agentExecution;
    }
    if (next.labels !== undefined) {
      this.effectiveLabels = [...next.labels];
      this.resetCompanionSkippedStates();
    }
    const nowEnabled = this.isEnabled();
    if (!prevEnabled && nowEnabled && !this.disposed) {
      this.runBackgroundSync({ mode: 'ensure_missing', force: false }, 'runner_state_sync');
    } else if (prevEnabled !== nowEnabled) {
      this.emitStatus();
    }
  }

  /**
   * Applies fleet-pushed auto-management settings (system settings). The
   * periodic timer already re-checks `isEnabled()` and reads the update
   * interval per tick, so no timer re-arm is needed; a disabled -> enabled
   * transition triggers an immediate ensure-missing sync like `setRunnerState`.
   */
  updateRuntimeSettings(next: {
    enabled?: boolean;
    updateIntervalHours?: number;
  }): void {
    const prevEnabled = this.isEnabled();
    if (typeof next.enabled === 'boolean') {
      this.options.enabled = next.enabled;
    }
    if (
      typeof next.updateIntervalHours === 'number' &&
      Number.isFinite(next.updateIntervalHours) &&
      next.updateIntervalHours >= 0 &&
      next.updateIntervalHours <= 720
    ) {
      this.options.updateIntervalHours = next.updateIntervalHours;
    }
    const nowEnabled = this.isEnabled();
    if (!prevEnabled && nowEnabled && !this.disposed) {
      this.runBackgroundSync({ mode: 'ensure_missing', force: false }, 'fleet_settings_sync');
    } else if (prevEnabled !== nowEnabled) {
      this.emitStatus();
    }
  }

  resetReachabilityBackoff(): Promise<void> {
    const run = (async () => {
      await this.ensureStateLoaded();
      let changed = false;
      for (const key of Object.keys(this.persisted.items)) {
        const rec = this.persisted.items[key];
        if (rec && (rec.consecutiveUnreachable || rec.nextRetryAt || rec.lastState === 'unreachable')) {
          rec.consecutiveUnreachable = 0;
          rec.nextRetryAt = null;
          if (rec.lastState === 'unreachable') {
            rec.lastState = 'idle';
          }
          changed = true;
        }
      }
      for (const [key, item] of this.itemStates.entries()) {
        if (item.state === 'unreachable' || item.nextRetryAt) {
          this.itemStates.set(key, { ...item, state: 'idle', nextRetryAt: null });
        }
      }
      if (changed) {
        await this.saveState();
      }
    })().finally(() => {
      if (this.pendingBackoffReset === run) {
        this.pendingBackoffReset = null;
      }
    });
    this.pendingBackoffReset = run;
    return run;
  }

  start(): void {
    this.disposed = false;
    if (this.periodicIntervalMs > 0 && !this.periodicTimer) {
      this.periodicTimer = setInterval(() => {
        if (this.disposed || !this.isEnabled()) return;
        void this.maybeRunPeriodicSync().catch((err) => {
          this.options.logger?.warn?.(
            `[harness-manager] periodic check failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }, this.periodicIntervalMs);
      this.periodicTimer.unref?.();
    }
  }

  scheduleStartupSync(): void {
    if (this.disposed || !this.isEnabled()) return;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    const delay = this.options.startupDelayMs;
    if (delay <= 0) {
      this.runBackgroundSync({ mode: 'ensure_missing', force: false }, 'startup_sync');
      return;
    }
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      if (!this.disposed && this.isEnabled()) {
        this.runBackgroundSync({ mode: 'ensure_missing', force: false }, 'startup_sync');
      }
    }, delay);
    this.startupTimer.unref?.();
  }

  async stop(opts?: { skipActiveRunWait?: boolean }): Promise<void> {
    this.disposed = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
    if (opts?.skipActiveRunWait) {
      return;
    }
    if (this.pendingBackoffReset) {
      await this.pendingBackoffReset.catch(() => undefined);
    }
    if (this.activeRun) {
      await this.activeRun.catch(() => undefined);
    }
  }

  notifyIdle(): void {
    if (this.disposed || !this.isEnabled()) return;
    if (this.options.getActiveTurnCount() > 0) return;
    if (this.queuedDeferredRequest && !this.activeRun) {
      const req = this.queuedDeferredRequest;
      this.queuedDeferredRequest = null;
      this.runBackgroundSyncNormalized(req, 'idle_resume');
    }
  }

  private isDueForPeriodicUpdate(key: string): boolean {
    const intervalHours = this.options.updateIntervalHours;
    if (intervalHours <= 0) return false;
    const intervalMs = intervalHours * 60 * 60 * 1000;
    const rec = this.persisted.items[key];
    if (rec?.lastState === 'skipped') {
      return false;
    }
    if (rec?.nextRetryAt) {
      const retryMs = Date.parse(rec.nextRetryAt);
      if (Number.isFinite(retryMs) && this.now() < retryMs) {
        return false;
      }
    }
    // Only count actual updates (`lastUpdatedAt`), never `lastCheckedAt` from
    // `ensure_missing` startup scans, so pre-installed CLIs still get updated.
    const lastMs = rec?.lastUpdatedAt ? Date.parse(rec.lastUpdatedAt) : Number.NaN;
    if (!Number.isFinite(lastMs)) return true;
    return this.now() - lastMs >= intervalMs;
  }

  private async maybeRunPeriodicSync(): Promise<void> {
    await this.ensureStateLoaded();
    if (this.pendingBackoffReset) {
      await this.pendingBackoffReset.catch(() => undefined);
    }
    if (this.activeRun || this.options.getActiveTurnCount() > 0) return;

    const caps = (await this.options.refreshCapabilities(false).catch(() => null)) ?? [];
    const hasMissingHarness = HarnessTypeSchema.options.some(
      (h) => !caps.find((c) => c.harness === h)?.available,
    );
    const hasDueHarness = HarnessTypeSchema.options.some((h) =>
      this.isDueForPeriodicUpdate(harnessItemKey(h)),
    );
    const hasDueCompanion =
      this.options.allowDbCompanions &&
      this.options.getSyncedCompanions().some((c) => {
        if (!isCompanionApplicableForPlatform(this.platform, c)) return false;
        if (!this.options.isCompanionPermitted(c.binary)) return false;
        if (!runnerMatchesRequiredLabels(this.effectiveLabels, c.requiredRunnerLabels).matched) {
          return false;
        }
        return this.isDueForPeriodicUpdate(companionItemKey(c.id));
      });

    if (hasMissingHarness || hasDueHarness || hasDueCompanion) {
      const mode: HarnessSyncMode =
        hasDueHarness || hasDueCompanion ? 'update_all' : 'ensure_missing';
      await this.syncNow({ mode, force: false });
    }
  }

  private async prepareSyncRun(
    normalized: NormalizedSyncRequest,
  ): Promise<
    | { action: 'done'; outcome: HarnessManagerSyncOutcome }
    | { action: 'start'; normalized: NormalizedSyncRequest }
  > {
    await this.ensureStateLoaded();
    if (this.pendingBackoffReset) {
      await this.pendingBackoffReset.catch(() => undefined);
    }

    if (!this.isEnabled()) {
      return {
        action: 'done',
        outcome: {
          ok: true,
          accepted: false,
          deferred: false,
          status: this.getStatus(),
          error: !this.options.enabled
            ? 'Automatic harness management is disabled (RUNNER_AUTO_MANAGE_HARNESSES=false)'
            : 'Agent execution is disabled on this runner (GPU-only)',
        },
      };
    }

    if (this.options.getActiveTurnCount() > 0) {
      this.mergeQueuedRequest(normalized);
      this.runState = 'deferred';
      this.runReason = 'active_turns';
      this.currentTarget = null;
      this.emitStatus(undefined, normalized.requestId);
      return {
        action: 'done',
        outcome: {
          ok: true,
          accepted: true,
          deferred: true,
          status: this.getStatus(),
          error: null,
        },
      };
    }

    if (this.activeRun) {
      // Queue whenever a follow-up adds force/update_all or explicit targets (such as sync_companions),
      // so concurrent companion updates are never silently dropped while an initial harness run is in flight.
      if (
        normalized.force ||
        normalized.mode === 'update_all' ||
        normalized.companions !== 'all' ||
        normalized.harnesses !== 'all'
      ) {
        this.mergeQueuedRequest(normalized);
      }
      return {
        action: 'done',
        outcome: {
          ok: true,
          accepted: true,
          deferred: false,
          status: this.getStatus(),
          error: null,
        },
      };
    }

    return { action: 'start', normalized };
  }

  private launchSyncBatch(normalized: NormalizedSyncRequest): Promise<HarnessManagerSyncOutcome> {
    this.persisted.lastRunAt = new Date(this.now()).toISOString();
    this.runState = 'running';
    this.runReason = null;
    this.currentTarget = null;
    this.emitStatus(undefined, normalized.requestId);

    const runPromise = this.executeSyncBatch(normalized).finally(() => {
      if (this.activeRun === runPromise) {
        this.activeRun = null;
      }
      if (!this.disposed && this.queuedDeferredRequest && this.options.getActiveTurnCount() === 0) {
        const nextReq = this.queuedDeferredRequest;
        this.queuedDeferredRequest = null;
        this.runBackgroundSyncNormalized(nextReq, 'queued_followup');
      }
    });
    this.activeRun = runPromise;
    return runPromise;
  }

  /**
   * Non-blocking trigger used by the `sync_harnesses` WebSocket RPC so the
   * runner acknowledges immediately with `state: 'running'` (or `'deferred'` /
   * `'disabled'`) while installations stream live via `harness_sync_status`.
   */
  async startSync(request: HarnessManagerSyncRequest = {}): Promise<HarnessManagerSyncOutcome> {
    const prep = await this.prepareSyncRun(normalizeSyncRequest(request));
    if (prep.action === 'done') {
      return prep.outcome;
    }
    const runPromise = this.launchSyncBatch(prep.normalized);
    void runPromise.catch((err) => {
      this.options.logger?.warn?.(
        `[harness-manager] background sync failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    return {
      ok: true,
      accepted: true,
      deferred: false,
      status: this.getStatus(),
      error: null,
    };
  }

  private async syncNormalized(
    normalized: NormalizedSyncRequest,
  ): Promise<HarnessManagerSyncOutcome> {
    const prep = await this.prepareSyncRun(normalized);
    if (prep.action === 'done') {
      if (this.activeRun && prep.outcome.accepted && !prep.outcome.deferred) {
        return this.activeRun;
      }
      return prep.outcome;
    }
    return this.launchSyncBatch(prep.normalized);
  }

  async syncNow(request: HarnessManagerSyncRequest = {}): Promise<HarnessManagerSyncOutcome> {
    return this.syncNormalized(normalizeSyncRequest(request));
  }

  private setItemStatus(key: string, next: HarnessSyncItemStatus): void {
    this.itemStates.set(key, next);
    const prev = this.persisted.items[key] ?? {};
    this.persisted.items[key] = {
      ...prev,
      lastState: next.state,
      lastDetail: next.detail ?? null,
      lastMethod: next.method ?? null,
      lastVersion: next.version ?? null,
      ...(next.lastCheckedAt !== undefined ? { lastCheckedAt: next.lastCheckedAt ?? undefined } : {}),
      ...(next.lastUpdatedAt !== undefined ? { lastUpdatedAt: next.lastUpdatedAt ?? undefined } : {}),
      ...(next.nextRetryAt !== undefined ? { nextRetryAt: next.nextRetryAt } : {}),
    };
  }

  private async executeSyncBatch(
    request: NormalizedSyncRequest,
  ): Promise<HarnessManagerSyncOutcome> {
    const mode: HarnessSyncMode = request.mode;
    const force = request.force;

    const targetHarnesses: readonly HarnessType[] =
      request.harnesses === 'all' ? HarnessTypeSchema.options : request.harnesses;

    let latestCaps: RunnerCapability[] = this.options.getCapabilities() ?? [];
    let deferredMidBatch = false;
    let hadHardFailure = false;
    let firstFailureMessage: string | null = null;

    try {
      latestCaps =
        (await this.options.refreshCapabilities(false).catch(() => null)) ?? latestCaps;

      // 1. Built-in CLI harnesses
      for (const harness of targetHarnesses) {
        if (this.disposed) break;
        if (this.options.getActiveTurnCount() > 0) {
          deferredMidBatch = true;
          this.mergeQueuedRequest({
            mode,
            harnesses: targetHarnesses.slice(targetHarnesses.indexOf(harness)),
            companions: request.companions,
            force,
          });
          break;
        }

        const key = harnessItemKey(harness);
        const cap = latestCaps.find((c) => c.harness === harness);
        const isInstalled = Boolean(cap?.available);
        const existingRec = this.persisted.items[key];

        if (!force && existingRec?.nextRetryAt) {
          const retryMs = Date.parse(existingRec.nextRetryAt);
          if (Number.isFinite(retryMs) && this.now() < retryMs) {
            this.setItemStatus(key, {
              kind: 'harness',
              id: harness,
              name: harness,
              state: 'unreachable',
              version: cap?.version ?? null,
              method: existingRec.lastMethod ?? null,
              detail: existingRec.lastDetail ?? 'Waiting for retry backoff',
              lastCheckedAt: existingRec.lastCheckedAt ?? null,
              lastUpdatedAt: existingRec.lastUpdatedAt ?? null,
              nextRetryAt: existingRec.nextRetryAt,
            });
            continue;
          }
        }

        if (isInstalled && mode === 'ensure_missing' && !force) {
          this.setItemStatus(key, {
            kind: 'harness',
            id: harness,
            name: harness,
            state: 'up_to_date',
            version: cap?.version ?? null,
            method: existingRec?.lastMethod ?? null,
            detail: 'Installed',
            lastCheckedAt: new Date(this.now()).toISOString(),
            lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
            nextRetryAt: null,
          });
          continue;
        }

        if (isInstalled && mode === 'update_all' && !force && !this.isDueForPeriodicUpdate(key)) {
          this.setItemStatus(key, {
            kind: 'harness',
            id: harness,
            name: harness,
            state: 'up_to_date',
            version: cap?.version ?? null,
            method: existingRec?.lastMethod ?? null,
            detail: 'Recently updated',
            lastCheckedAt: new Date(this.now()).toISOString(),
            lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
            nextRetryAt: null,
          });
          continue;
        }

        const action: 'install' | 'update' = isInstalled ? 'update' : 'install';
        this.currentTarget = harness;
        this.setItemStatus(key, {
          kind: 'harness',
          id: harness,
          name: harness,
          state: action === 'install' ? 'installing' : 'updating',
          version: cap?.version ?? null,
          detail: action === 'install' ? `Installing ${harness}…` : `Updating ${harness}…`,
          lastCheckedAt: new Date(this.now()).toISOString(),
          lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
          nextRetryAt: null,
        });
        this.emitStatus(undefined, request.requestId);

        let res: InstallHarnessResult;
        try {
          res = await this.installHarnessImpl({
            harness,
            action,
            existingBinaryPath: cap?.binaryPath ?? null,
            versionPin: this.options.versionPins?.[harness] ?? null,
            platform: this.platform,
            homeDir: this.homeDir,
            timeoutMs: this.options.syncTimeoutMs,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          res = {
            ok: false,
            method: 'unknown',
            exitCode: 1,
            output: '',
            error: msg,
          };
        }

        const checkedIso = new Date(this.now()).toISOString();
        if (res.ok) {
          if (this.platform !== 'win32') {
            await this.syncCliAuthStateImpl(this.options.stateRoot, this.homeDir).catch(
              () => undefined,
            );
          }
          latestCaps =
            (await this.options.refreshCapabilities(true).catch(() => null)) ?? latestCaps;
          const updatedCap = latestCaps.find((c) => c.harness === harness);
          if (this.persisted.items[key]) {
            this.persisted.items[key]!.consecutiveUnreachable = 0;
          }
          this.setItemStatus(key, {
            kind: 'harness',
            id: harness,
            name: harness,
            state: 'up_to_date',
            version: updatedCap?.version ?? null,
            method: res.method,
            detail: res.upToDate
              ? 'Already up to date'
              : action === 'install'
                ? 'Installed'
                : 'Updated',
            lastCheckedAt: checkedIso,
            lastUpdatedAt: checkedIso,
            nextRetryAt: null,
          });
          this.emitStatus(latestCaps, request.requestId);
        } else if (res.unreachable) {
          const failures = (this.persisted.items[key]?.consecutiveUnreachable ?? 0) + 1;
          const nextRetryIso = new Date(this.now() + computeBackoffMs(failures)).toISOString();
          this.persisted.items[key] = {
            ...(this.persisted.items[key] ?? {}),
            consecutiveUnreachable: failures,
          };
          this.setItemStatus(key, {
            kind: 'harness',
            id: harness,
            name: harness,
            state: 'unreachable',
            version: cap?.version ?? null,
            method: res.method,
            detail: res.error ?? 'Network unreachable',
            lastCheckedAt: checkedIso,
            lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
            nextRetryAt: nextRetryIso,
          });
          this.emitStatus(undefined, request.requestId);
        } else {
          hadHardFailure = true;
          firstFailureMessage = firstFailureMessage ?? res.error ?? `${harness} ${action} failed`;
          this.setItemStatus(key, {
            kind: 'harness',
            id: harness,
            name: harness,
            state: 'failed',
            version: cap?.version ?? null,
            method: res.method,
            detail: res.error ?? `${action} failed (exit ${res.exitCode})`,
            lastCheckedAt: checkedIso,
            lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
            nextRetryAt: null,
          });
          this.emitStatus(undefined, request.requestId);
        }
      }

      // 2. DB-configured CLI companions (e.g. aip)
      const wantsCompanions =
        request.companions === 'all' || request.companions.length > 0;
      if (!deferredMidBatch && !this.disposed && this.options.allowDbCompanions && wantsCompanions) {
        const allCompanions = this.options.getSyncedCompanions();
        const targetCompanions =
          request.companions === 'all'
            ? allCompanions
            : allCompanions.filter((c) => request.companions.includes(c.id));

        for (const companion of targetCompanions) {
          if (this.disposed) break;
          if (this.options.getActiveTurnCount() > 0) {
            deferredMidBatch = true;
            this.mergeQueuedRequest({
              mode,
              harnesses: [],
              companions: targetCompanions
                .slice(targetCompanions.indexOf(companion))
                .map((c) => c.id),
              force,
            });
            break;
          }

          const key = companionItemKey(companion.id);
          const existingRec = this.persisted.items[key];
          const hasAnyScript = Boolean(
            companion.installCommand?.trim() || companion.installCommandWindows?.trim(),
          );
          if (!hasAnyScript) continue;

          if (!isCompanionApplicableForPlatform(this.platform, companion)) {
            this.setItemStatus(key, {
              kind: 'companion',
              id: companion.id,
              name: companion.name,
              state: 'skipped',
              detail:
                this.platform === 'win32'
                  ? 'No Windows install command configured'
                  : 'No POSIX install command configured for this platform',
              lastCheckedAt: new Date(this.now()).toISOString(),
              lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
              nextRetryAt: null,
            });
            continue;
          }

          if (!this.options.isCompanionPermitted(companion.binary)) {
            this.setItemStatus(key, {
              kind: 'companion',
              id: companion.id,
              name: companion.name,
              state: 'skipped',
              detail: `Binary "${companion.binary}" not permitted by ALLOWED_WRAPPER_BINARIES`,
              lastCheckedAt: new Date(this.now()).toISOString(),
              lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
              nextRetryAt: null,
            });
            continue;
          }

          const labelCheck = runnerMatchesRequiredLabels(
            this.effectiveLabels,
            companion.requiredRunnerLabels,
          );
          if (!labelCheck.matched) {
            this.setItemStatus(key, {
              kind: 'companion',
              id: companion.id,
              name: companion.name,
              state: 'skipped',
              detail: `Runner missing required labels: ${labelCheck.missing.join(', ')}`,
              lastCheckedAt: new Date(this.now()).toISOString(),
              lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
              nextRetryAt: null,
            });
            continue;
          }

          if (!force && existingRec?.nextRetryAt) {
            const retryMs = Date.parse(existingRec.nextRetryAt);
            if (Number.isFinite(retryMs) && this.now() < retryMs) {
              this.setItemStatus(key, {
                kind: 'companion',
                id: companion.id,
                name: companion.name,
                state: 'unreachable',
                method: existingRec.lastMethod ?? null,
                detail: existingRec.lastDetail ?? 'Waiting for retry backoff',
                lastCheckedAt: existingRec.lastCheckedAt ?? null,
                lastUpdatedAt: existingRec.lastUpdatedAt ?? null,
                nextRetryAt: existingRec.nextRetryAt,
              });
              continue;
            }
          }

          let available = false;
          try {
            available = await this.isCompanionBinaryAvailableImpl(companion.binary, process.env);
          } catch {
            available = false;
          }

          if (available && mode === 'ensure_missing' && !force) {
            this.setItemStatus(key, {
              kind: 'companion',
              id: companion.id,
              name: companion.name,
              state: 'up_to_date',
              detail: 'Installed',
              lastCheckedAt: new Date(this.now()).toISOString(),
              lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
              nextRetryAt: null,
            });
            continue;
          }

          if (available && mode === 'update_all' && !force && !this.isDueForPeriodicUpdate(key)) {
            this.setItemStatus(key, {
              kind: 'companion',
              id: companion.id,
              name: companion.name,
              state: 'up_to_date',
              detail: 'Recently updated',
              lastCheckedAt: new Date(this.now()).toISOString(),
              lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
              nextRetryAt: null,
            });
            continue;
          }

          const locked = this.options.acquireCompanionLock
            ? this.options.acquireCompanionLock(companion.id)
            : true;
          if (!locked) {
            // A manual install_companion RPC already holds this companion's lock.
            continue;
          }

          const action = available ? 'updating' : 'installing';
          this.currentTarget = companion.name;
          this.setItemStatus(key, {
            kind: 'companion',
            id: companion.id,
            name: companion.name,
            state: action,
            method: this.platform === 'win32' ? 'powershell' : 'bash',
            detail: available
              ? `Updating ${companion.name}…`
              : `Installing ${companion.name}…`,
            lastCheckedAt: new Date(this.now()).toISOString(),
            lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
            nextRetryAt: null,
          });
          this.emitStatus(undefined, request.requestId);

          let res: InstallCompanionResult;
          try {
            res = await this.installCompanionImpl({
              name: companion.name,
              binary: companion.binary,
              installCommand: companion.installCommand,
              installCommandWindows: companion.installCommandWindows,
              stateRoot: this.options.stateRoot,
              stateDirs: companion.stateDirs,
              baseEnv: process.env,
              homeDir: this.homeDir,
              platform: this.platform,
              timeoutMs: this.options.syncTimeoutMs,
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            res = {
              ok: false,
              exitCode: 1,
              output: '',
              error: msg,
            };
          } finally {
            this.options.releaseCompanionLock?.(companion.id);
          }

          const checkedIso = new Date(this.now()).toISOString();
          if (res.ok) {
            if (this.persisted.items[key]) {
              this.persisted.items[key]!.consecutiveUnreachable = 0;
            }
            this.setItemStatus(key, {
              kind: 'companion',
              id: companion.id,
              name: companion.name,
              state: 'up_to_date',
              method: this.platform === 'win32' ? 'powershell' : 'bash',
              detail: available ? 'Updated' : 'Installed',
              lastCheckedAt: checkedIso,
              lastUpdatedAt: checkedIso,
              nextRetryAt: null,
            });
          } else if (res.skipped) {
            this.setItemStatus(key, {
              kind: 'companion',
              id: companion.id,
              name: companion.name,
              state: 'skipped',
              detail: res.error ?? 'No install script for this platform',
              lastCheckedAt: checkedIso,
              lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
              nextRetryAt: null,
            });
          } else if (res.unreachable) {
            const failures = (this.persisted.items[key]?.consecutiveUnreachable ?? 0) + 1;
            const nextRetryIso = new Date(this.now() + computeBackoffMs(failures)).toISOString();
            this.persisted.items[key] = {
              ...(this.persisted.items[key] ?? {}),
              consecutiveUnreachable: failures,
            };
            this.setItemStatus(key, {
              kind: 'companion',
              id: companion.id,
              name: companion.name,
              state: 'unreachable',
              method: this.platform === 'win32' ? 'powershell' : 'bash',
              detail: res.error ?? 'Network unreachable',
              lastCheckedAt: checkedIso,
              lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
              nextRetryAt: nextRetryIso,
            });
            this.options.logger?.info?.(
              `[harness-manager] Companion "${companion.name}" unreachable (${res.error ?? 'network'}); retrying after ${nextRetryIso}`,
            );
          } else {
            hadHardFailure = true;
            firstFailureMessage =
              firstFailureMessage ?? res.error ?? `${companion.name} install failed`;
            this.setItemStatus(key, {
              kind: 'companion',
              id: companion.id,
              name: companion.name,
              state: 'failed',
              method: this.platform === 'win32' ? 'powershell' : 'bash',
              detail: res.error ?? `Install exited with code ${res.exitCode}`,
              lastCheckedAt: checkedIso,
              lastUpdatedAt: existingRec?.lastUpdatedAt ?? null,
              nextRetryAt: null,
            });
          }
          this.emitStatus(undefined, request.requestId);
        }
      }
    } catch (err) {
      hadHardFailure = true;
      firstFailureMessage =
        firstFailureMessage ?? (err instanceof Error ? err.message : String(err));
      this.options.logger?.warn?.(
        `[harness-manager] unexpected sync batch error: ${firstFailureMessage}`,
      );
    } finally {
      this.currentTarget = null;
      if (!deferredMidBatch) {
        const completedIso = new Date(this.now()).toISOString();
        this.persisted.lastCompletedAt = completedIso;
        if (mode === 'update_all') {
          this.persisted.lastUpdateCompletedAt = completedIso;
        }
      }
      await this.saveState();
      if (deferredMidBatch) {
        this.runState = 'deferred';
        this.runReason = 'active_turns';
      } else if (!this.disposed && this.queuedDeferredRequest) {
        if (this.options.getActiveTurnCount() > 0) {
          this.runState = 'deferred';
          this.runReason = 'active_turns';
        } else {
          this.runState = 'running';
          this.runReason = null;
        }
      } else {
        this.runState = 'idle';
        this.runReason = null;
      }
    }

    const finalStatus = this.getStatus();
    this.emitStatus(latestCaps, request.requestId);

    return {
      ok: !hadHardFailure,
      accepted: true,
      deferred: deferredMidBatch,
      status: finalStatus,
      capabilities: latestCaps,
      error: firstFailureMessage,
    };
  }
}
