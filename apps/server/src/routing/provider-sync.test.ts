import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { InMemoryProviderAccountStore } from './provider-store.js';
import type { ProviderAccountDto } from './provider-store.js';
import { QuotaHealthTracker } from './quota-health.js';
import {
  normalizeStrataInstanceId,
  syncProvidersForCompanion,
  syncStrataProvidersForAutoStart,
  syncStrataProvidersForModelRemoval,
  syncStrataProvidersForRunnerToken,
} from './provider-sync.js';

const encryptionKey = randomBytes(32);

function makeStore(): InMemoryProviderAccountStore {
  return new InMemoryProviderAccountStore(encryptionKey);
}

async function seedStrataProvider(
  store: InMemoryProviderAccountStore,
  overrides: {
    id: string;
    strataRunnerId?: string | null;
    strataInstanceId?: string | null;
    modelId?: string;
    companionId?: string | null;
    enabled?: boolean;
  },
): Promise<ProviderAccountDto> {
  return store.create({
    id: overrides.id,
    name: overrides.id,
    kind: 'strata',
    harnessType: 'claude',
    modelId: overrides.modelId ?? 'qwen4-35b',
    commandPrefix: [],
    strataRunnerId: overrides.strataRunnerId ?? 'beeline-laptop',
    strataInstanceId: overrides.strataInstanceId ?? 'default',
    companionId: overrides.companionId ?? null,
    scheduleJson: [],
    quotaConfigJson: {},
    enabled: overrides.enabled ?? true,
  });
}

describe('provider-sync', () => {
  it('normalizeStrataInstanceId treats null/empty as default', () => {
    expect(normalizeStrataInstanceId(null)).toBe('default');
    expect(normalizeStrataInstanceId('')).toBe('default');
    expect(normalizeStrataInstanceId('  ')).toBe('default');
    expect(normalizeStrataInstanceId('gpu-a')).toBe('gpu-a');
  });

  it('disables matching Strata providers when auto-start is toggled off and re-enables with health reset when toggled on', async () => {
    const store = makeStore();
    const quotaHealth = new QuotaHealthTracker(store);
    const target = await seedStrataProvider(store, { id: 'strata-beeline' });
    const otherRunner = await seedStrataProvider(store, {
      id: 'strata-other',
      strataRunnerId: 'chris-desktop',
    });
    const otherInstance = await seedStrataProvider(store, {
      id: 'strata-gpu-a',
      strataInstanceId: 'gpu-a',
    });
    // Providers with null instanceId map to the default instance.
    const nullInstance = await seedStrataProvider(store, {
      id: 'strata-null-instance',
      strataInstanceId: null,
    });
    await quotaHealth.recordFailure(target, {
      httpStatus: 502,
      errorCode: 'preflight_unreachable',
      errorMessage: 'HTTP 502',
    });

    const off = await syncStrataProvidersForAutoStart(
      { providerStore: store, quotaHealth },
      { runnerId: 'beeline-laptop', instanceId: 'default', autoStartEnabled: false },
    );
    expect(off.disabled.map((p) => p.id).sort()).toEqual([
      'strata-beeline',
      'strata-null-instance',
    ]);
    expect((await store.getById('strata-beeline'))?.enabled).toBe(false);
    expect((await store.getById('strata-other'))?.enabled).toBe(true);
    expect((await store.getById('strata-gpu-a'))?.enabled).toBe(true);

    const on = await syncStrataProvidersForAutoStart(
      { providerStore: store, quotaHealth },
      { runnerId: 'beeline-laptop', instanceId: 'default', autoStartEnabled: true },
    );
    expect(on.enabled.map((p) => p.id).sort()).toEqual([
      'strata-beeline',
      'strata-null-instance',
    ]);
    const reenabled = await store.getById('strata-beeline');
    expect(reenabled?.enabled).toBe(true);
    // Stale 502 cooldown is cleared on re-enable.
    expect(reenabled?.healthState).toBe('healthy');
    expect(reenabled?.cooldownUntil).toBeNull();
    expect(reenabled?.lastError).toBeNull();
  });

  it('disables only providers pinned to the removed Strata model', async () => {
    const store = makeStore();
    await seedStrataProvider(store, { id: 'strata-qwen', modelId: 'qwen4-35b' });
    await seedStrataProvider(store, { id: 'strata-llama', modelId: 'llama3-70b' });

    const outcome = await syncStrataProvidersForModelRemoval(
      { providerStore: store },
      { runnerId: 'beeline-laptop', instanceId: 'default', model: 'qwen4-35b' },
    );
    expect(outcome.disabled.map((p) => p.id)).toEqual(['strata-qwen']);
    expect((await store.getById('strata-qwen'))?.enabled).toBe(false);
    expect((await store.getById('strata-llama'))?.enabled).toBe(true);
  });

  it('disables and re-enables Strata providers for runner token GPU inference changes', async () => {
    const store = makeStore();
    const quotaHealth = new QuotaHealthTracker(store);
    await seedStrataProvider(store, { id: 'strata-a', strataRunnerId: 'beeline-laptop' });
    await seedStrataProvider(store, { id: 'strata-b', strataRunnerId: 'chris-desktop' });

    const off = await syncStrataProvidersForRunnerToken(
      { providerStore: store, quotaHealth },
      { runnerIds: new Set(['beeline-laptop']), enabled: false },
    );
    expect(off.disabled.map((p) => p.id)).toEqual(['strata-a']);
    expect((await store.getById('strata-a'))?.enabled).toBe(false);

    const on = await syncStrataProvidersForRunnerToken(
      { providerStore: store, quotaHealth },
      { runnerIds: ['beeline-laptop'], enabled: true },
    );
    expect(on.enabled.map((p) => p.id)).toEqual(['strata-a']);
    expect((await store.getById('strata-a'))?.enabled).toBe(true);
  });

  it('returns an empty outcome when no runner ids match', async () => {
    const store = makeStore();
    await seedStrataProvider(store, { id: 'strata-a' });
    const outcome = await syncStrataProvidersForRunnerToken(
      { providerStore: store },
      { runnerIds: [], enabled: false },
    );
    expect(outcome).toEqual({ disabled: [], enabled: [], healthReset: [] });
    expect((await store.getById('strata-a'))?.enabled).toBe(true);
  });

  it('disables companion providers on disable/delete and re-enables with health reset when re-enabled', async () => {
    const store = makeStore();
    const quotaHealth = new QuotaHealthTracker(store);
    const provider = await store.create({
      id: 'cli-aip',
      name: 'AIP Companion Provider',
      kind: 'cli',
      harnessType: 'claude',
      modelId: '',
      commandPrefix: [],
      companionId: 'aip',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    expect(provider.companionId).toBe('aip');
    await quotaHealth.recordFailure(provider, {
      httpStatus: 503,
      errorCode: 'companion_offline',
      errorMessage: 'companion offline',
    });

    const off = await syncProvidersForCompanion(
      { providerStore: store, quotaHealth },
      { companionId: 'aip', enabled: false },
    );
    expect(off.disabled.map((p) => p.id)).toEqual(['cli-aip']);

    const on = await syncProvidersForCompanion(
      { providerStore: store, quotaHealth },
      { companionId: 'aip', enabled: true },
    );
    expect(on.enabled.map((p) => p.id)).toEqual(['cli-aip']);
    const restored = await store.getById('cli-aip');
    expect(restored?.enabled).toBe(true);
    expect(restored?.healthState).toBe('healthy');
    expect(restored?.cooldownUntil).toBeNull();
  });

  it('logs structured auto-disable/auto-enable events', async () => {
    const store = makeStore();
    await seedStrataProvider(store, { id: 'strata-a' });
    const logger = { info: vi.fn(), warn: vi.fn() };

    await syncStrataProvidersForAutoStart(
      { providerStore: store, logger },
      { runnerId: 'beeline-laptop', instanceId: 'default', autoStartEnabled: false },
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'providers_auto_disabled',
        trigger: 'strata_auto_start_toggle',
        runnerId: 'beeline-laptop',
        instanceId: 'default',
        providerIds: ['strata-a'],
      }),
      expect.any(String),
    );

    await syncStrataProvidersForAutoStart(
      { providerStore: store, logger },
      { runnerId: 'beeline-laptop', instanceId: 'default', autoStartEnabled: true },
    );
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'providers_auto_enabled',
        providerIds: ['strata-a'],
      }),
      expect.any(String),
    );
  });
});