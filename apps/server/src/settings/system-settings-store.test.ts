import { randomBytes } from 'node:crypto';
import { ZodError } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  SYSTEM_SETTING_DEFAULTS,
  type SystemSettingKey,
  type SystemSettingsValues,
} from '@agentmesh/shared';
import { loadConfig, type AppConfig } from '../config.js';
import {
  buildLockedSettingsSummary,
  buildRunnerFleetDefaults,
  changedSettingKeys,
  InMemorySystemSettingsStore,
  SystemSettingsService,
  SystemSettingsValidationError,
} from './system-settings-store.js';

function makeConfig(overrides: Partial<NodeJS.ProcessEnv> = {}): AppConfig {
  return loadConfig(
    {
      NODE_ENV: 'test',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      STATIC_API_KEY: 'test-api-key',
      ...overrides,
    },
    { warn: () => {} },
  );
}

function makeService(
  config: AppConfig = makeConfig(),
  env: Record<string, string | undefined> = {},
): { service: SystemSettingsService; store: InMemorySystemSettingsStore } {
  const store = new InMemorySystemSettingsStore();
  const service = new SystemSettingsService({ config, store, env });
  return { service, store };
}

describe('SystemSettingsService precedence', () => {
  it('resolves code defaults when neither override nor env is set', () => {
    const { service } = makeService();
    const values = service.getValues();
    expect(values.mcpMaxBatchSize).toBe(20);
    expect(values.mcpRateLimitMax).toBe(60);
    expect(values.maxAttachmentBytes).toBe(26_214_400);
    expect(values.authentikSigningKeyName).toBeNull();
    expect(values.authentikPropertyMappingNames).toEqual([]);

    const snapshot = service.getSnapshot();
    expect(snapshot.sources.mcpMaxBatchSize).toBe('default');
    expect(snapshot.fallbackSources.mcpMaxBatchSize).toBe('default');
    expect(snapshot.envDefaults.mcpRateLimitMax).toBe(60);
    expect(snapshot.overrides).toEqual({});
    expect(snapshot.updatedAt).toBeNull();
  });

  it('prefers explicit env over code default and reports source "env"', () => {
    const { service } = makeService(
      makeConfig({ MCP_MAX_BATCH_SIZE: '5', MAX_ATTACHMENT_BYTES: '2097152' }),
      { MCP_MAX_BATCH_SIZE: '5', MAX_ATTACHMENT_BYTES: '2097152' },
    );
    const snapshot = service.getSnapshot();
    expect(service.getValues().mcpMaxBatchSize).toBe(5);
    expect(service.getValues().maxAttachmentBytes).toBe(2_097_152);
    expect(snapshot.sources.mcpMaxBatchSize).toBe('env');
    expect(snapshot.fallbackSources.mcpMaxBatchSize).toBe('env');
    expect(snapshot.envDefaults.mcpMaxBatchSize).toBe(5);
    // Untouched keys stay on code defaults.
    expect(snapshot.sources.mcpRateLimitMax).toBe('default');
  });

  it('prefers DB override over env and default', async () => {
    const { service } = makeService(
      makeConfig({ MCP_MAX_BATCH_SIZE: '5' }),
      { MCP_MAX_BATCH_SIZE: '5' },
    );
    await service.patch({ mcpMaxBatchSize: 9 }, 'tester');
    const snapshot = service.getSnapshot();
    expect(service.getValues().mcpMaxBatchSize).toBe(9);
    expect(snapshot.sources.mcpMaxBatchSize).toBe('db');
    // Fallback (env) value is still surfaced for the reset UX.
    expect(snapshot.envDefaults.mcpMaxBatchSize).toBe(5);
    expect(snapshot.fallbackSources.mcpMaxBatchSize).toBe('env');
    expect(snapshot.overrides.mcpMaxBatchSize).toBe(9);
    expect(snapshot.updatedBy).toBe('tester');
  });

  it('clears an override with null, restoring env/default', async () => {
    const { service } = makeService();
    await service.patch({ mcpMaxBatchSize: 9 }, 'tester');
    expect(service.getValues().mcpMaxBatchSize).toBe(9);

    await service.patch({ mcpMaxBatchSize: null }, 'tester');
    expect(service.getValues().mcpMaxBatchSize).toBe(20);
    const snapshot = service.getSnapshot();
    expect(snapshot.sources.mcpMaxBatchSize).toBe('default');
    expect(snapshot.overrides).not.toHaveProperty('mcpMaxBatchSize');
  });

  it('ignores invalid stored values on read so schema evolution never crashes', async () => {
    const store = new InMemorySystemSettingsStore();
    await store.patchOverrides(
      { mcpMaxBatchSize: 'not-a-number', mcpRateLimitMax: 33 },
      'tester',
    );
    const service = new SystemSettingsService({
      config: makeConfig(),
      store,
      env: {},
    });
    await service.refresh();
    expect(service.getValues().mcpMaxBatchSize).toBe(20);
    expect(service.getValues().mcpRateLimitMax).toBe(33);
    expect(service.getSnapshot().overrides).not.toHaveProperty('mcpMaxBatchSize');
  });
});

describe('SystemSettingsService validation', () => {
  it('rejects unknown or Helm-locked keys with a Zod validation error', async () => {
    const { service } = makeService();
    await expect(
      service.patch({ readOnly: true } as never, 'tester'),
    ).rejects.toThrow(ZodError);
    await expect(
      service.patch({ mcpReadOnly: false } as never, 'tester'),
    ).rejects.toThrow(ZodError);
  });

  it('rejects out-of-range and malformed values', async () => {
    const { service } = makeService();
    await expect(service.patch({ mcpMaxBatchSize: 0 }, 'tester')).rejects.toThrow();
    await expect(service.patch({ mcpMaxBatchSize: 1.5 }, 'tester')).rejects.toThrow();
    await expect(
      service.patch({ runnerGitAuthorEmail: 'not-an-email' }, 'tester'),
    ).rejects.toThrow();
    await expect(
      service.patch({ runnerUpdateGithubRepo: 'missing-slash' }, 'tester'),
    ).rejects.toThrow();
  });

  it('enforces turnInactivityTimeoutMs <= turnMaxWallClockMs against merged values', async () => {
    const { service } = makeService();
    // Default wall clock is 7_200_000; 7_300_000 exceeds it.
    await expect(
      service.patch({ turnInactivityTimeoutMs: 7_300_000 }, 'tester'),
    ).rejects.toThrow(/turnInactivityTimeoutMs/);
    // A valid combination persists.
    await service.patch(
      { turnInactivityTimeoutMs: 60_000, turnMaxWallClockMs: 120_000 },
      'tester',
    );
    expect(service.getValues().turnInactivityTimeoutMs).toBe(60_000);
    expect(service.getValues().turnMaxWallClockMs).toBe(120_000);
  });

  it('validates atomic clear+update patches against post-patch fallback values', async () => {
    const { service } = makeService();
    // Pre-patch: inactivity 30min, wall clock 1h (both overrides, valid).
    await service.patch(
      { turnInactivityTimeoutMs: 1_800_000, turnMaxWallClockMs: 3_600_000 },
      'tester',
    );
    // Clearing inactivity (falls back to the 20min code default) while
    // lowering wall clock to 25min is valid post-patch (20min <= 25min),
    // even though the PRE-patch inactivity (30min) exceeded 25min.
    const res = await service.patch(
      { turnInactivityTimeoutMs: null, turnMaxWallClockMs: 1_500_000 },
      'tester',
    );
    expect(res.values.turnInactivityTimeoutMs).toBe(1_200_000);
    expect(res.values.turnMaxWallClockMs).toBe(1_500_000);
  });

  it('rejects a clear that would leave the turn-timeout invariant invalid', async () => {
    const { service } = makeService();
    await service.patch(
      { turnInactivityTimeoutMs: 600_000, turnMaxWallClockMs: 900_000 },
      'tester',
    );
    // Clearing inactivity falls back to the 20min default, which would exceed
    // the 15min wall-clock override — reject instead of persisting an
    // invalid effective state.
    await expect(
      service.patch({ turnInactivityTimeoutMs: null }, 'tester'),
    ).rejects.toThrow(/turnInactivityTimeoutMs/);
    expect(service.getValues().turnInactivityTimeoutMs).toBe(600_000);
  });

  it('enforces the turn-timeout invariant on resets', async () => {
    const { service } = makeService();
    await service.patch(
      { turnInactivityTimeoutMs: 600_000, turnMaxWallClockMs: 900_000 },
      'tester',
    );
    // Resetting only inactivity would fall back to 20min > the 15min
    // wall-clock override — reject before persisting.
    await expect(
      service.reset({ keys: ['turnInactivityTimeoutMs'] }, 'tester'),
    ).rejects.toThrow(/turnInactivityTimeoutMs/);
    expect(service.getValues().turnInactivityTimeoutMs).toBe(600_000);
    // Resetting both keys together is valid (20min default <= 2h default).
    const res = await service.reset(
      { keys: ['turnInactivityTimeoutMs', 'turnMaxWallClockMs'] },
      'tester',
    );
    expect(res.values.turnInactivityTimeoutMs).toBe(1_200_000);
    expect(res.values.turnMaxWallClockMs).toBe(7_200_000);
  });

  it('rejects empty patches', async () => {
    const { service } = makeService();
    await expect(service.patch({}, 'tester')).rejects.toThrow(SystemSettingsValidationError);
  });
});

describe('SystemSettingsService resets', () => {
  it('resets a single section without touching others', async () => {
    const { service } = makeService();
    await service.patch(
      { mcpMaxBatchSize: 9, mcpRateLimitMax: 7, shipPollIntervalMs: 9_999 },
      'tester',
    );
    await service.reset({ section: 'mcp_gateway' }, 'tester');
    expect(service.getValues().mcpMaxBatchSize).toBe(20);
    expect(service.getValues().mcpRateLimitMax).toBe(60);
    expect(service.getValues().shipPollIntervalMs).toBe(9_999);
  });

  it('resets explicit keys only', async () => {
    const { service } = makeService();
    await service.patch(
      { mcpMaxBatchSize: 9, mcpRateLimitMax: 7, shipPollIntervalMs: 9_999 },
      'tester',
    );
    await service.reset({ keys: ['mcpMaxBatchSize'] }, 'tester');
    expect(service.getValues().mcpMaxBatchSize).toBe(20);
    expect(service.getValues().mcpRateLimitMax).toBe(7);
    expect(service.getValues().shipPollIntervalMs).toBe(9_999);
  });

  it('resets everything when no scope is given', async () => {
    const { service } = makeService();
    await service.patch(
      { mcpMaxBatchSize: 9, shipPollIntervalMs: 9_999 },
      'tester',
    );
    await service.reset({}, 'tester');
    expect(service.getValues().mcpMaxBatchSize).toBe(20);
    expect(service.getValues().shipPollIntervalMs).toBe(15_000);
    expect(service.getSnapshot().overrides).toEqual({});
  });
});

describe('SystemSettingsService change notification', () => {
  it('fires onChange with changed keys on local writes and replica refreshes', async () => {
    const { service, store } = makeService();
    const events: Array<{ changed: SystemSettingKey[]; next: SystemSettingsValues }> = [];
    service.onChange((next, _prev, changed) => {
      events.push({ changed, next });
    });

    await service.patch({ mcpMaxBatchSize: 9 }, 'tester');
    expect(events).toHaveLength(1);
    expect(events[0].changed).toEqual(['mcpMaxBatchSize']);
    expect(events[0].next.mcpMaxBatchSize).toBe(9);

    // Simulate another replica writing directly to the store.
    await store.patchOverrides({ mcpRateLimitMax: 42 }, 'other-replica');
    await service.refresh();
    expect(events).toHaveLength(2);
    expect(events[1].changed).toEqual(['mcpRateLimitMax']);
    expect(service.getValues().mcpRateLimitMax).toBe(42);

    // A no-op refresh (same overrides) does not fire again.
    await service.refresh();
    expect(events).toHaveLength(2);
  });

  it('does not fire onChange when effective values are unchanged', async () => {
    const { service } = makeService();
    let fired = 0;
    service.onChange(() => {
      fired += 1;
    });
    // Setting a key to its current effective value still writes an override,
    // but the effective value is unchanged -> no notification.
    await service.patch({ mcpMaxBatchSize: 20 }, 'tester');
    expect(service.getSnapshot().overrides.mcpMaxBatchSize).toBe(20);
    expect(fired).toBe(0);
  });

  it('unsubscribe stops notifications', async () => {
    const { service } = makeService();
    let fired = 0;
    const unsubscribe = service.onChange(() => {
      fired += 1;
    });
    await service.patch({ mcpMaxBatchSize: 9 }, 'tester');
    expect(fired).toBe(1);
    unsubscribe();
    await service.patch({ mcpRateLimitMax: 7 }, 'tester');
    expect(fired).toBe(1);
  });
});

describe('settings helpers', () => {
  it('changedSettingKeys lists only differing keys', () => {
    const prev: SystemSettingsValues = { ...SYSTEM_SETTING_DEFAULTS };
    const next: SystemSettingsValues = {
      ...SYSTEM_SETTING_DEFAULTS,
      mcpMaxBatchSize: 9,
      shipPollIntervalMs: 30_000,
    };
    expect(changedSettingKeys(prev, next)).toEqual(['mcpMaxBatchSize', 'shipPollIntervalMs']);
    expect(changedSettingKeys(prev, { ...SYSTEM_SETTING_DEFAULTS })).toEqual([]);
  });

  it('buildRunnerFleetDefaults includes only db/env-sourced keys', () => {
    const values: SystemSettingsValues = {
      ...({} as SystemSettingsValues),
      runnerWorktreeTtlHours: 12,
      runnerGitAuthorName: 'Fleet Bot',
    } as SystemSettingsValues;
    const sources: Record<string, 'db' | 'env' | 'default'> = {
      runnerWorktreeTtlHours: 'db',
      runnerGitAuthorName: 'env',
      runnerHeartbeatIntervalMs: 'default',
      runnerPlaywrightIdleTimeoutMs: 'default',
    };
    const fleet = buildRunnerFleetDefaults(values, sources);
    expect(fleet.worktreeTtlHours).toBe(12);
    expect(fleet.gitAuthorName).toBe('Fleet Bot');
    expect(fleet.heartbeatIntervalMs).toBeUndefined();
    expect(fleet.playwrightIdleTimeoutMs).toBeUndefined();
  });

  it('buildLockedSettingsSummary surfaces non-secret Helm policy values', () => {
    const config = makeConfig({
      MCP_READ_ONLY: 'true',
      MCP_ALLOW_SESSION_WRITES: 'false',
      MCP_ALLOWED_ORIGINS: 'https://a.example.com,https://b.example.com',
    });
    const locked = buildLockedSettingsSummary(config);
    const byKey = Object.fromEntries(locked.map((entry) => [entry.key, entry.value]));
    expect(byKey.mcpReadOnly).toBe(true);
    expect(byKey.allowSessionWrites).toBe(false);
    expect(byKey.allowedOrigins).toBe('https://a.example.com, https://b.example.com');
    expect(byKey.allowStdioRegistration).toBe(false);
  });

  it('buildLockedSettingsSummary tolerates partial hand-built configs', () => {
    const locked = buildLockedSettingsSummary({} as AppConfig);
    expect(locked).toHaveLength(5);
    expect(locked.every((entry) => entry.value !== undefined)).toBe(true);
  });
});

