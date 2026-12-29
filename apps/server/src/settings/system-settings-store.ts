import { eq } from 'drizzle-orm';
import {
  PatchSystemSettingsInputSchema,
  SYSTEM_SETTING_DEFAULTS,
  SYSTEM_SETTING_KEYS,
  SYSTEM_SETTING_KEYS_BY_SECTION,
  SystemSettingsValuesSchema,
  type PatchSystemSettingsInput,
  type RunnerFleetDefaults,
  type SystemSettingKey,
  type SystemSettingSection,
  type SystemSettingsLockedEntry,
  type SystemSettingsOverrides,
  type SystemSettingsResponse,
  type SystemSettingsValues,
  type SystemSettingSource,
} from '@agentmesh/shared';
import type { Database } from '../db/index.js';
import { systemSettings, type SystemSettingsRow } from '../db/schema.js';
import type { AppConfig } from '../config.js';

/** Singleton row id for the `system_settings` table. */
export const SYSTEM_SETTINGS_ROW_ID = 'default';

/**
 * Per-key value schemas derived from the shared settings schema so bounds
 * never drift between server validation and the shared/web contract.
 */
const FIELD_SCHEMAS = SystemSettingsValuesSchema.shape as Record<
  SystemSettingKey,
  { safeParse: (value: unknown) => { success: boolean } }
>;

/**
 * Env var backing each setting key (server-side knowledge; bounds/defaults
 * live in `@agentmesh/shared`). Keys absent from this map have no env var and
 * always resolve from DB override or code default. Runner-fleet keys map to
 * runner-side env vars that the server may also see when the same Helm values
 * are applied to the server deployment.
 */
export const SYSTEM_SETTING_ENV_VARS: Partial<
  Record<SystemSettingKey, string>
> = {
  mcpMaxBatchSize: 'MCP_MAX_BATCH_SIZE',
  mcpRateLimitMax: 'MCP_RATE_LIMIT_MAX',
  mcpIpRateLimitMax: 'MCP_IP_RATE_LIMIT_MAX',
  mcpAuthFailRateLimitMax: 'MCP_AUTH_FAIL_RATE_LIMIT_MAX',
  apiAuthFailRateLimitMax: 'API_AUTH_FAIL_RATE_LIMIT_MAX',
  mcpDelegatedDiscoveryTimeoutMs: 'MCP_DELEGATED_DISCOVERY_TIMEOUT_MS',
  mcpDelegatedCallTimeoutMs: 'MCP_DELEGATED_CALL_TIMEOUT_MS',
  mcpDelegatedMaxResponseBytes: 'MCP_DELEGATED_MAX_RESPONSE_BYTES',
  mcpDelegatedCacheTtlMs: 'MCP_DELEGATED_CACHE_TTL_MS',
  maxAttachmentBytes: 'MAX_ATTACHMENT_BYTES',
  turnInactivityTimeoutMs: 'TURN_INACTIVITY_TIMEOUT_MS',
  turnMaxWallClockMs: 'TURN_MAX_WALL_CLOCK_MS',
  authentikAuthorizationFlowSlug: 'AUTHENTIK_AUTHORIZATION_FLOW_SLUG',
  authentikInvalidationFlowSlug: 'AUTHENTIK_INVALIDATION_FLOW_SLUG',
  authentikSigningKeyName: 'AUTHENTIK_SIGNING_KEY_NAME',
  authentikPropertyMappingNames: 'AUTHENTIK_PROPERTY_MAPPING_NAMES',
  runnerMinFreeDiskMb: 'RUNNER_MIN_FREE_DISK_MB',
  runnerUpdateGithubRepo: 'RUNNER_UPDATE_GITHUB_REPO',
  runnerWorktreeTtlHours: 'WORKTREE_TTL_HOURS',
  runnerWorktreeGcIntervalMs: 'WORKTREE_GC_INTERVAL_MS',
  runnerHeartbeatIntervalMs: 'HEARTBEAT_INTERVAL_MS',
  runnerGitAuthorName: 'GIT_AUTHOR_NAME',
  runnerGitAuthorEmail: 'GIT_AUTHOR_EMAIL',
  runnerAutoManageHarnesses: 'RUNNER_AUTO_MANAGE_HARNESSES',
  runnerHarnessUpdateIntervalHours: 'RUNNER_HARNESS_UPDATE_INTERVAL_HOURS',
  runnerPlaywrightIdleTimeoutMs: 'RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS',
};

/**
 * Per-key reader over the already-parsed `AppConfig`. Only consulted when the
 * backing env var is explicitly set (config.ts resolves env -> default at
 * boot, so an explicitly-set env var means the config value came from env).
 */
const CONFIG_READERS: Partial<
  Record<SystemSettingKey, (config: AppConfig) => unknown>
> = {
  mcpMaxBatchSize: (c) => c.mcpMaxBatchSize,
  mcpRateLimitMax: (c) => c.mcpRateLimitMax,
  mcpIpRateLimitMax: (c) => c.mcpIpRateLimitMax,
  mcpAuthFailRateLimitMax: (c) => c.mcpAuthFailRateLimitMax,
  apiAuthFailRateLimitMax: (c) => c.apiAuthFailRateLimitMax,
  mcpDelegatedDiscoveryTimeoutMs: (c) => c.mcpDelegatedDiscoveryTimeoutMs,
  mcpDelegatedCallTimeoutMs: (c) => c.mcpDelegatedCallTimeoutMs,
  mcpDelegatedMaxResponseBytes: (c) => c.mcpDelegatedMaxResponseBytes,
  mcpDelegatedCacheTtlMs: (c) => c.mcpDelegatedCacheTtlMs,
  maxAttachmentBytes: (c) => c.maxAttachmentBytes,
  turnInactivityTimeoutMs: (c) => c.turnInactivityTimeoutMs,
  turnMaxWallClockMs: (c) => c.turnMaxWallClockMs,
  authentikAuthorizationFlowSlug: (c) => c.authentikAuthorizationFlowSlug,
  authentikInvalidationFlowSlug: (c) => c.authentikInvalidationFlowSlug,
  authentikSigningKeyName: (c) => c.authentikSigningKeyName ?? null,
  authentikPropertyMappingNames: (c) => c.authentikPropertyMappingNames,
  runnerMinFreeDiskMb: (c) => c.runnerMinFreeDiskMb,
  runnerUpdateGithubRepo: (c) => c.runnerUpdateGithubRepo,
};

/** Raw env parsers for keys with no AppConfig field (runner-side vars). */
function parseRawEnvValue(key: SystemSettingKey, raw: string): unknown {
  const trimmed = raw.trim();
  switch (key) {
    case 'runnerAutoManageHarnesses':
      if (/^(true|1|yes|on)$/i.test(trimmed)) return true;
      if (/^(false|0|no|off)$/i.test(trimmed)) return false;
      return undefined;
    case 'runnerGitAuthorName':
    case 'runnerGitAuthorEmail':
      return trimmed;
    case 'runnerWorktreeTtlHours':
    case 'runnerHarnessUpdateIntervalHours': {
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : undefined;
    }
    default: {
      const num = Number(trimmed);
      return Number.isInteger(num) ? num : undefined;
    }
  }
}

/** Error carrying an HTTP status for the global Fastify error handler. */
export class SystemSettingsValidationError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'SystemSettingsValidationError';
  }
}

/** Keys whose effective value changed between two resolved snapshots. */
export function changedSettingKeys(
  prev: SystemSettingsValues,
  next: SystemSettingsValues,
): SystemSettingKey[] {
  return SYSTEM_SETTING_KEYS.filter((key) => prev[key] !== next[key]);
}

/**
 * Filter stored overrides down to known keys with valid values, ignoring
 * anything else so schema evolution (renamed/removed keys) never crashes boot.
 */
function sanitizeStoredOverrides(
  raw: Record<string, unknown> | null | undefined,
): SystemSettingsOverrides {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object') return out as SystemSettingsOverrides;
  for (const key of SYSTEM_SETTING_KEYS) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    if (FIELD_SCHEMAS[key].safeParse(value).success) {
      out[key] = value;
    }
  }
  return out as SystemSettingsOverrides;
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

export interface SystemSettingsStore {
  get(): Promise<SystemSettingsRow | null>;
  /** Merge non-null values into overrides; `null` values delete the key. */
  patchOverrides(patch: Record<string, unknown>, updatedBy: string): Promise<SystemSettingsRow>;
  /** Delete the given keys from overrides, or all keys when `keys` is null. */
  resetOverrides(keys: string[] | null, updatedBy: string): Promise<SystemSettingsRow>;
}

export class DrizzleSystemSettingsStore implements SystemSettingsStore {
  constructor(private readonly db: Database) {}

  async get(): Promise<SystemSettingsRow | null> {
    const [row] = await this.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.id, SYSTEM_SETTINGS_ROW_ID));
    return row ?? null;
  }

  async patchOverrides(
    patch: Record<string, unknown>,
    updatedBy: string,
  ): Promise<SystemSettingsRow> {
    // Last-write-wins merge: read-modify-write is acceptable for low-contention
    // admin settings; replicas converge via the 30s poll.
    const current = await this.get();
    const next = { ...((current?.overrides as Record<string, unknown>) ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
      if (!SYSTEM_SETTING_KEYS.includes(key as SystemSettingKey)) continue;
      if (value === null) delete next[key];
      else next[key] = value;
    }
    return this.upsert(next, updatedBy);
  }

  async resetOverrides(
    keys: string[] | null,
    updatedBy: string,
  ): Promise<SystemSettingsRow> {
    if (keys === null) {
      return this.upsert({}, updatedBy);
    }
    const current = await this.get();
    const next: Record<string, unknown> = {
      ...((current?.overrides as Record<string, unknown>) ?? {}),
    };
    for (const key of keys) delete next[key];
    return this.upsert(next, updatedBy);
  }

  private async upsert(
    overrides: Record<string, unknown>,
    updatedBy: string,
  ): Promise<SystemSettingsRow> {
    const now = new Date();
    const [row] = await this.db
      .insert(systemSettings)
      .values({
        id: SYSTEM_SETTINGS_ROW_ID,
        overrides,
        updatedAt: now,
        updatedBy,
      })
      .onConflictDoUpdate({
        target: systemSettings.id,
        set: {
          overrides,
          updatedAt: now,
          updatedBy,
        },
      })
      .returning();
    if (!row) {
      throw new Error('Failed to upsert system_settings row');
    }
    return row;
  }
}

export class InMemorySystemSettingsStore implements SystemSettingsStore {
  private overrides: Record<string, unknown> = {};
  private updatedAt: Date = new Date(0);
  private updatedBy: string | null = null;

  private row(): SystemSettingsRow {
    return {
      id: SYSTEM_SETTINGS_ROW_ID,
      overrides: { ...this.overrides },
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
    };
  }

  async get(): Promise<SystemSettingsRow | null> {
    return this.row();
  }

  async patchOverrides(
    patch: Record<string, unknown>,
    updatedBy: string,
  ): Promise<SystemSettingsRow> {
    for (const [key, value] of Object.entries(patch)) {
      if (!SYSTEM_SETTING_KEYS.includes(key as SystemSettingKey)) continue;
      if (value === null) delete this.overrides[key];
      else this.overrides[key] = value;
    }
    this.updatedAt = new Date();
    this.updatedBy = updatedBy;
    return this.row();
  }

  async resetOverrides(
    keys: string[] | null,
    updatedBy: string,
  ): Promise<SystemSettingsRow> {
    if (keys === null) this.overrides = {};
    else for (const key of keys) delete this.overrides[key];
    this.updatedAt = new Date();
    this.updatedBy = updatedBy;
    return this.row();
  }
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface SystemSettingsServiceOptions {
  config: AppConfig;
  store: SystemSettingsStore;
  /** Environment snapshot used to detect explicitly-set env vars. Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Multi-replica poll interval in ms. Defaults to 30_000. */
  pollIntervalMs?: number;
  /** Read-only Helm/env-locked policy summary surfaced by GET /api/settings. */
  locked?: SystemSettingsLockedEntry[];
  logger?: { warn?: (message: string) => void };
}

export type SystemSettingsChangeListener = (
  next: SystemSettingsValues,
  prev: SystemSettingsValues,
  changed: SystemSettingKey[],
) => void;

interface ResolvedSettings {
  values: SystemSettingsValues;
  envDefaults: SystemSettingsValues;
  sources: Record<string, SystemSettingSource>;
  fallbackSources: Record<string, 'env' | 'default'>;
}

/**
 * Resolves the effective value for every setting key with precedence
 * DB override -> explicit env -> code default, caches the resolution, and
 * notifies listeners when effective values change (local writes or replica
 * polls).
 */
export class SystemSettingsService {
  private readonly config: AppConfig;
  private readonly store: SystemSettingsStore;
  private readonly env: Record<string, string | undefined>;
  private readonly pollIntervalMs: number;
  private readonly locked: SystemSettingsLockedEntry[];
  private readonly logger?: { warn?: (message: string) => void };

  private overrides: SystemSettingsOverrides = {};
  private updatedAt: string | null = null;
  private updatedBy: string | null = null;
  private resolved: ResolvedSettings | null = null;
  private listeners = new Set<SystemSettingsChangeListener>();
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(options: SystemSettingsServiceOptions) {
    this.config = options.config;
    this.store = options.store;
    this.env = options.env ?? process.env;
    this.pollIntervalMs = options.pollIntervalMs ?? 30_000;
    this.locked = options.locked ?? [];
    this.logger = options.logger;
  }

  /** Begin the multi-replica refresh poll (unref'd; safe in tests). */
  start(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.refresh().catch((err) => {
        this.logger?.warn?.(
          `[system-settings] refresh failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /**
   * Reload overrides from the store; fires listeners when effective values
   * changed (e.g. another replica wrote an override).
   */
  async refresh(): Promise<void> {
    const row = await this.store.get();
    const overrides = sanitizeStoredOverrides(
      (row?.overrides as Record<string, unknown>) ?? {},
    );
    const updatedAt = row?.updatedAt ? row.updatedAt.toISOString() : null;
    const updatedBy = row?.updatedBy ?? null;
    const hash = JSON.stringify(overrides);
    if (hash === JSON.stringify(this.overrides) && this.resolved) {
      // Overrides unchanged; metadata may still differ after a no-op write.
      this.updatedAt = updatedAt;
      this.updatedBy = updatedBy;
      return;
    }

    const prevValues = this.resolved?.values ?? null;
    this.overrides = overrides;
    this.updatedAt = updatedAt;
    this.updatedBy = updatedBy;
    this.rebuild();
    if (prevValues) {
      const changed = changedSettingKeys(prevValues, this.resolved!.values);
      if (changed.length > 0) {
        this.emit(prevValues, this.resolved!.values, changed);
      }
    }
  }

  /** Fully resolved effective values for every key. */
  getValues(): SystemSettingsValues {
    if (!this.resolved) this.rebuild();
    return this.resolved!.values;
  }

  /** Full GET /api/settings response payload. */
  getSnapshot(): SystemSettingsResponse {
    if (!this.resolved) this.rebuild();
    const r = this.resolved!;
    return {
      values: r.values,
      overrides: this.overrides,
      envDefaults: r.envDefaults,
      sources: r.sources,
      fallbackSources: r.fallbackSources,
      locked: this.locked,
      updatedAt: this.updatedAt,
      updatedBy: this.updatedBy,
    };
  }

  /**
   * Post-write effective values for semantic validation: keys being cleared
   * (`null`, i.e. the override is deleted) fall back to their env/default
   * value rather than the pre-write effective value, so validation reflects
   * what the system will actually resolve to after the write.
   */
  private projectedValues(
    writes: Record<string, unknown>,
    prevValues: SystemSettingsValues,
  ): Record<string, unknown> {
    const envDefaults = this.resolved?.envDefaults ?? SYSTEM_SETTING_DEFAULTS;
    const projected: Record<string, unknown> = { ...prevValues };
    for (const [key, value] of Object.entries(writes)) {
      if (value === undefined) continue;
      projected[key] =
        value === null ? envDefaults[key as SystemSettingKey] : value;
    }
    return projected;
  }

  /**
   * Enforces the turn-timeout invariant (inactivity must not exceed the
   * wall-clock cap) against a projected effective-values map. Throws
   * SystemSettingsValidationError (mapped to 400 by the route handler).
   */
  private assertTurnTimeoutInvariant(values: Record<string, unknown>): void {
    const inactivity = values.turnInactivityTimeoutMs;
    const wallClock = values.turnMaxWallClockMs;
    if (
      typeof inactivity === 'number' &&
      typeof wallClock === 'number' &&
      inactivity > wallClock
    ) {
      throw new SystemSettingsValidationError(
        'turnInactivityTimeoutMs must be less than or equal to turnMaxWallClockMs',
      );
    }
  }

  /**
   * Validate and persist an override patch. `null` values clear the override
   * for that key. Throws SystemSettingsValidationError on semantic violations.
   */
  async patch(
    input: PatchSystemSettingsInput,
    updatedBy: string,
  ): Promise<SystemSettingsResponse> {
    const parsed = PatchSystemSettingsInputSchema.parse(input);
    const prevValues = this.getValues();

    const entries = Object.entries(parsed).filter(([, value]) => value !== undefined);
    if (entries.length === 0) {
      throw new SystemSettingsValidationError('No settings keys provided');
    }

    // Semantic validation against post-patch effective values: cleared keys
    // resolve to their env/default fallback, not the pre-patch value.
    this.assertTurnTimeoutInvariant(this.projectedValues(parsed, prevValues));

    const row = await this.store.patchOverrides(Object.fromEntries(entries), updatedBy);
    this.overrides = sanitizeStoredOverrides(
      (row.overrides as Record<string, unknown>) ?? {},
    );
    this.updatedAt = row.updatedAt.toISOString();
    this.updatedBy = row.updatedBy;
    this.rebuild();
    const nextValues = this.getValues();
    const changed = changedSettingKeys(prevValues, nextValues);
    if (changed.length > 0) this.emit(prevValues, nextValues, changed);
    return this.getSnapshot();
  }

  /** Clear overrides for a section, explicit keys, or all keys. */
  async reset(
    input: { section?: SystemSettingSection; keys?: SystemSettingKey[] },
    updatedBy: string,
  ): Promise<SystemSettingsResponse> {
    const prevValues = this.getValues();
    let keys: string[] | null;
    if (input.section) {
      keys = [...SYSTEM_SETTING_KEYS_BY_SECTION[input.section]];
    } else if (input.keys && input.keys.length > 0) {
      keys = [...input.keys];
    } else {
      keys = null; // reset everything
    }

    // Enforce cross-field invariants on the post-reset effective values
    // (reset keys fall back to env/default) before persisting.
    const resetWrites: Record<string, unknown> = {};
    const envDefaults = this.resolved?.envDefaults ?? SYSTEM_SETTING_DEFAULTS;
    for (const key of keys ?? SYSTEM_SETTING_KEYS) {
      resetWrites[key] = envDefaults[key as SystemSettingKey];
    }
    this.assertTurnTimeoutInvariant(this.projectedValues(resetWrites, prevValues));

    const row = await this.store.resetOverrides(keys, updatedBy);
    this.overrides = sanitizeStoredOverrides(
      (row.overrides as Record<string, unknown>) ?? {},
    );
    this.updatedAt = row.updatedAt.toISOString();
    this.updatedBy = row.updatedBy;
    this.rebuild();
    const nextValues = this.getValues();
    const changed = changedSettingKeys(prevValues, nextValues);
    if (changed.length > 0) this.emit(prevValues, nextValues, changed);
    return this.getSnapshot();
  }

  /** Subscribe to effective-value changes. Returns an unsubscribe function. */
  onChange(listener: SystemSettingsChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(
    prev: SystemSettingsValues,
    next: SystemSettingsValues,
    changed: SystemSettingKey[],
  ): void {
    for (const listener of this.listeners) {
      try {
        listener(next, prev, changed);
      } catch {
        // Listener errors must not break settings propagation.
      }
    }
  }

  private rebuild(): void {
    const values = { ...SYSTEM_SETTING_DEFAULTS } as Record<string, unknown>;
    const envDefaults: Record<string, unknown> = { ...SYSTEM_SETTING_DEFAULTS };
    const sources: Record<string, SystemSettingSource> = {};
    const fallbackSources: Record<string, 'env' | 'default'> = {};

    for (const key of SYSTEM_SETTING_KEYS) {
      const envVar = SYSTEM_SETTING_ENV_VARS[key];
      const rawEnv = envVar ? this.env[envVar] : undefined;
      // Prefer the config's explicit-env snapshot (matches the env object the
      // config was actually loaded from, incl. tests with custom envs); fall
      // back to scanning the raw env snapshot.
      const envExplicit = this.config.explicitEnvVars
        ? envVar !== undefined && this.config.explicitEnvVars.has(envVar)
        : rawEnv !== undefined && rawEnv.trim().length > 0;

      let envValue: unknown;
      if (envExplicit) {
        const reader = CONFIG_READERS[key];
        if (reader) {
          envValue = reader(this.config);
        } else if (rawEnv !== undefined && rawEnv.trim().length > 0) {
          // Runner-side var: only resolvable from the raw env snapshot the
          // service was given (explicitEnvVars may come from a different env).
          envValue = parseRawEnvValue(key, rawEnv);
        }
        if (envValue === undefined || !FIELD_SCHEMAS[key].safeParse(envValue).success) {
          envValue = undefined;
        }
      }

      const fallback =
        envValue !== undefined ? envValue : SYSTEM_SETTING_DEFAULTS[key];
      envDefaults[key] = fallback;
      fallbackSources[key] = envValue !== undefined ? 'env' : 'default';

      const stored = this.overrides[key];
      const storedValid =
        stored !== undefined &&
        stored !== null &&
        FIELD_SCHEMAS[key].safeParse(stored).success;
      values[key] = storedValid ? stored : fallback;
      sources[key] = storedValid ? 'db' : fallbackSources[key];
    }

    this.resolved = {
      values: values as SystemSettingsValues,
      envDefaults: envDefaults as SystemSettingsValues,
      sources,
      fallbackSources,
    };
  }
}

/** Read-only Helm/env-locked policy summary for operator visibility. */
export function buildLockedSettingsSummary(
  config: AppConfig,
): SystemSettingsLockedEntry[] {
  // Defensive: test harnesses sometimes pass partial config objects.
  const allowedOrigins = config.mcpAllowedOrigins ?? [];
  return [
    {
      key: 'mcpReadOnly',
      label: 'MCP read-only mode',
      value: config.mcpReadOnly ?? false,
    },
    {
      key: 'allowSessionWrites',
      label: 'MCP session writes',
      value: config.mcpAllowSessionWrites ?? true,
    },
    {
      key: 'allowStdioRegistration',
      label: 'MCP stdio server registration',
      value: config.mcpAllowStdioRegistration ?? false,
    },
    {
      key: 'allowPrivateServerUrls',
      label: 'MCP private server URLs',
      value: config.mcpAllowPrivateServerUrls ?? false,
    },
    {
      key: 'allowedOrigins',
      label: 'MCP allowed origins (CORS)',
      value: allowedOrigins.length > 0 ? allowedOrigins.join(', ') : null,
    },
  ];
}

/**
 * Build the `fleetDefaults` payload pushed to runners via `update_runner_config`.
 * Only keys whose source is `db` or `env` are included so runner-local boot
 * env defaults are never silently reverted for knobs nobody configured
 * centrally.
 */
export function buildRunnerFleetDefaults(
  values: SystemSettingsValues,
  sources: Record<string, SystemSettingSource>,
): RunnerFleetDefaults {
  const fleet: RunnerFleetDefaults = {};
  const managed = (key: SystemSettingKey): boolean => sources[key] !== 'default';

  if (managed('runnerWorktreeTtlHours'))
    fleet.worktreeTtlHours = values.runnerWorktreeTtlHours;
  if (managed('runnerWorktreeGcIntervalMs'))
    fleet.worktreeGcIntervalMs = values.runnerWorktreeGcIntervalMs;
  if (managed('runnerHeartbeatIntervalMs'))
    fleet.heartbeatIntervalMs = values.runnerHeartbeatIntervalMs;
  if (managed('runnerGitAuthorName'))
    fleet.gitAuthorName = values.runnerGitAuthorName;
  if (managed('runnerGitAuthorEmail'))
    fleet.gitAuthorEmail = values.runnerGitAuthorEmail;
  if (managed('runnerAutoManageHarnesses'))
    fleet.autoManageHarnesses = values.runnerAutoManageHarnesses;
  if (managed('runnerHarnessUpdateIntervalHours'))
    fleet.harnessUpdateIntervalHours = values.runnerHarnessUpdateIntervalHours;
  if (managed('runnerPlaywrightIdleTimeoutMs'))
    fleet.playwrightIdleTimeoutMs = values.runnerPlaywrightIdleTimeoutMs;

  return fleet;
}