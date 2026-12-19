import type { ProviderQuotaProbeTarget, ProviderQuotaSnapshot } from '@agentmesh/shared';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import {
  ProviderQuotaService,
  openRouterBalanceToQuotaSnapshot,
} from './provider-quota.js';
import { InMemoryProviderAccountStore } from './provider-store.js';
import {
  DEFAULT_COOLDOWN_429_SECONDS,
  OpenRouterBalancePoller,
  QuotaHealthTracker,
  parseResetDelaySeconds,
} from './quota-health.js';

describe('ProviderQuotaService', () => {
  it('converts OpenRouter balance snapshots into normalized quota snapshots', () => {
    const limited = openRouterBalanceToQuotaSnapshot('or-1', {
      label: 'personal',
      usageUsd: 7.5,
      limitUsd: 20,
      remainingUsd: 12.5,
      isFreeTier: false,
      checkedAt: '2026-12-03T12:00:00.000Z',
    });

    expect(limited).toEqual({
      providerId: 'or-1',
      source: 'openrouter',
      supported: true,
      plan: 'Pay-as-you-go',
      windows: [
        {
          id: 'credits',
          label: 'Credits',
          remainingPct: 62.5,
          used: 7.5,
          remaining: 12.5,
          limit: 20,
          unit: 'usd',
          unlimited: false,
          resetsAt: null,
        },
      ],
      checkedAt: '2026-12-03T12:00:00.000Z',
      error: null,
    });

    const unlimited = openRouterBalanceToQuotaSnapshot('or-2', {
      label: null,
      usageUsd: 3.1,
      limitUsd: null,
      remainingUsd: null,
      isFreeTier: true,
      checkedAt: '2026-12-03T12:00:00.000Z',
    });

    expect(unlimited.plan).toBe('Free tier');
    expect(unlimited.windows[0]).toMatchObject({
      label: 'Spend',
      used: 3.1,
      unit: 'usd',
      unlimited: true,
    });
  });

  it('batches runner quota probes, respects TTL cache, handles custom baseUrl & manual fallback', async () => {
    const store = new InMemoryProviderAccountStore('0'.repeat(64));
    const agyProvider = await store.create({
      id: 'agy-1',
      name: 'Antigravity Gemini',
      harnessType: 'agy',
      modelId: 'gemini-3-pro',
      credentials: { cliProfile: 'work' },
    });
    const localProvider = await store.create({
      id: 'local-1',
      name: 'Local Ollama',
      harnessType: 'codex',
      baseUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'qwen3-coder',
    });
    const manualProvider = await store.create({
      id: 'manual-1',
      name: 'Custom Proxy',
      harnessType: 'claude',
      baseUrl: 'https://proxy.example.local/v1',
      modelId: 'claude-sonnet',
      quotaConfigJson: { manualRemainingPct: 55 },
    });

    const capturedTargets: ProviderQuotaProbeTarget[][] = [];
    const requestProviderQuotas = vi.fn(
      async (params: { targets: ProviderQuotaProbeTarget[] }) => {
        capturedTargets.push(params.targets);
        const snapshots: ProviderQuotaSnapshot[] = params.targets.map((t) => ({
          providerId: t.providerId,
          source: t.harness,
          supported: true,
          plan: 'Google AI Pro',
          windows: [
            {
              id: 'gemini-5h',
              label: 'Gemini · 5h',
              remainingPct: 88,
              unit: 'percent',
              unlimited: false,
              resetsAt: '2026-12-03T16:00:00.000Z',
            },
          ],
          checkedAt: '2026-12-03T12:00:00.000Z',
        }));
        return { snapshots, error: null };
      },
    );

    const mockRunnerHub = {
      hasOnlineRunner: () => true,
      requestProviderQuotas,
    } as unknown as RunnerDispatcher;

    const service = new ProviderQuotaService({ cacheTtlMs: 60_000 });
    const t0 = new Date('2026-12-03T12:00:00.000Z');
    const providers = [agyProvider, localProvider, manualProvider];

    const first = await service.resolveQuotas({
      providers,
      openRouterBalances: new Map(),
      providerStore: store,
      runnerHub: mockRunnerHub,
      now: t0,
    });

    expect(requestProviderQuotas).toHaveBeenCalledTimes(1);
    expect(capturedTargets[0]).toEqual([
      {
        providerId: 'agy-1',
        harness: 'agy',
        cliProfile: 'work',
        modelId: 'gemini-3-pro',
      },
    ]);
    expect(first.get('agy-1')?.plan).toBe('Google AI Pro');
    expect(first.get('local-1')).toBeNull();
    expect(first.get('manual-1')).toMatchObject({
      source: 'manual',
      supported: true,
      windows: [{ id: 'manual', remainingPct: 55, unit: 'percent' }],
    });

    // Within TTL -> no additional runner RPC
    await service.resolveQuotas({
      providers,
      openRouterBalances: new Map(),
      providerStore: store,
      runnerHub: mockRunnerHub,
      now: new Date(t0.getTime() + 10_000),
    });
    expect(requestProviderQuotas).toHaveBeenCalledTimes(1);

    // Past TTL -> stale-while-revalidate returns cached snapshot immediately and triggers async refresh
    const staleResult = await service.resolveQuotas({
      providers,
      openRouterBalances: new Map(),
      providerStore: store,
      runnerHub: mockRunnerHub,
      now: new Date(t0.getTime() + 65_000),
    });
    expect(staleResult.get('agy-1')?.plan).toBe('Google AI Pro');
    await Promise.resolve();
    expect(requestProviderQuotas).toHaveBeenCalledTimes(2);

    // forceRefresh bypasses cache synchronously
    await service.resolveQuotas({
      providers,
      openRouterBalances: new Map(),
      providerStore: store,
      runnerHub: mockRunnerHub,
      now: new Date(t0.getTime() + 70_000),
      forceRefresh: true,
    });
    expect(requestProviderQuotas).toHaveBeenCalledTimes(3);
  });

  it('exposes providerQuota in GET /api/providers/status for OpenRouter and runner-probed providers', async () => {
    const openRouterPoller = new OpenRouterBalancePoller({
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            data: {
              label: 'main-key',
              usage: 4,
              limit: 25,
              limit_remaining: 21,
              is_free_tier: false,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
    });

    const app = await buildApp({
      config: {
        port: 0,
        host: '127.0.0.1',
        nodeEnv: 'test',
        staticApiKey: 'test-key',
        masterEncryptionKey: '0'.repeat(64),
        maxAttachmentBytes: 1024 * 1024,
      },
      openRouterPoller,
      startShipPoller: false,
    });

    try {
      await app.ctx.providerStore.create({
        id: 'or-main',
        name: 'OpenRouter Claude',
        harnessType: 'claude',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'anthropic/claude-sonnet-4',
        credentials: { apiKey: 'sk-or-test' },
      });

      const firstClassOr = await app.ctx.providerStore.create({
        id: 'fallback-pool-1',
        name: 'Fallback Credits',
        kind: 'openrouter',
        harnessType: 'claude',
        modelId: 'anthropic/claude-sonnet-4',
        credentials: { apiKey: 'sk-or-first-class' },
      });
      expect(firstClassOr.kind).toBe('openrouter');
      expect(firstClassOr.baseUrl).toBe('https://openrouter.ai/api');

      const magicIdCli = await app.ctx.providerStore.create({
        id: 'openrouter-named-cli',
        name: 'Named OpenRouter But Actually CLI',
        kind: 'cli',
        harnessType: 'claude',
        modelId: 'sonnet',
      });
      expect(magicIdCli.kind).toBe('cli');

      const res = await app.inject({
        method: 'GET',
        url: '/api/providers/status?refreshQuota=true',
        headers: { authorization: 'Bearer test-key' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as {
        providers: Array<{
          provider: { id: string; kind: string };
          openRouterBalance: { remainingUsd: number | null } | null;
          providerQuota: ProviderQuotaSnapshot | null;
        }>;
      };

      const item = body.providers.find((p) => p.provider.id === 'or-main');
      expect(item?.openRouterBalance?.remainingUsd).toBe(21);
      expect(item?.providerQuota).toMatchObject({
        providerId: 'or-main',
        source: 'openrouter',
        supported: true,
        plan: 'Pay-as-you-go',
        windows: [
          {
            id: 'credits',
            remainingPct: 84,
            used: 4,
            remaining: 21,
            limit: 25,
            unit: 'usd',
          },
        ],
      });

      const firstClassItem = body.providers.find((p) => p.provider.id === 'fallback-pool-1');
      expect(firstClassItem?.provider.kind).toBe('openrouter');
      expect(firstClassItem?.openRouterBalance?.remainingUsd).toBe(21);
      expect(firstClassItem?.providerQuota?.source).toBe('openrouter');

      const magicIdItem = body.providers.find((p) => p.provider.id === 'openrouter-named-cli');
      expect(magicIdItem?.provider.kind).toBe('cli');
      expect(magicIdItem?.openRouterBalance).toBeNull();
    } finally {
      await app.close();
    }
  });
});

describe('parseResetDelaySeconds & 429 cooldown reset durations', () => {
  it('parses compound and unit reset durations from provider error messages', () => {
    expect(parseResetDelaySeconds(
      '⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 50h21m18s.',
    )).toBe(50 * 3600 + 21 * 60 + 18);
    expect(parseResetDelaySeconds('Rate limit exceeded. Try again in 2h 15m.')).toBe(2 * 3600 + 15 * 60);
    expect(parseResetDelaySeconds('Too many requests. retry after 45s')).toBe(45);
    expect(parseResetDelaySeconds('Quota exhausted; wait 1d 3h before retrying')).toBe(27 * 3600);
    expect(parseResetDelaySeconds('Usage limit reached. Resets in 30 minutes.')).toBe(1800);
    expect(parseResetDelaySeconds('429: retry-after: 120')).toBe(120);
    expect(parseResetDelaySeconds('Retry-After 90')).toBe(90);
  });

  it('caps parsed durations at 7 days and ignores missing/zero/invalid durations', () => {
    expect(parseResetDelaySeconds('Resets in 30d')).toBe(7 * 24 * 3600);
    expect(parseResetDelaySeconds('Resets in 0s')).toBeNull();
    expect(parseResetDelaySeconds('Rate limit exceeded')).toBeNull();
    expect(parseResetDelaySeconds('try again')).toBeNull();
    expect(parseResetDelaySeconds('')).toBeNull();
    expect(parseResetDelaySeconds(null)).toBeNull();
    expect(parseResetDelaySeconds(undefined)).toBeNull();
  });

  it('uses the parsed reset duration for rate-limit cooldowns, falling back to config/default', async () => {
    const store = new InMemoryProviderAccountStore('0'.repeat(64));
    const plainProvider = await store.create({
      id: 'quota-plain',
      name: 'Plain Provider',
      harnessType: 'agy',
      modelId: 'gemini-3-pro',
      credentials: { cliProfile: 'work' },
    });
    const configuredProvider = await store.create({
      id: 'quota-configured',
      name: 'Configured Provider',
      harnessType: 'codex',
      modelId: 'gpt-5',
      credentials: { cliProfile: 'work' },
      quotaConfigJson: { cooldownSecondsOn429: 180 },
    });

    const tracker = new QuotaHealthTracker(store);
    const t0 = new Date('2026-12-19T14:00:00Z');

    const withReset = await tracker.recordFailure(
      plainProvider,
      {
        httpStatus: 429,
        errorCode: 'quota_exhausted',
        errorMessage:
          '⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 50h21m18s.',
      },
      t0,
    );
    expect(withReset.kind).toBe('rate_limit');
    expect(withReset.failoverEligible).toBe(true);
    expect(withReset.cooldownSeconds).toBe(50 * 3600 + 21 * 60 + 18);
    expect(withReset.cooldownUntil?.toISOString()).toBe(
      new Date(t0.getTime() + (50 * 3600 + 21 * 60 + 18) * 1000).toISOString(),
    );
    expect(withReset.outcome).toBe('429_quota');

    const withoutReset = await tracker.recordFailure(
      plainProvider,
      { httpStatus: 429, errorCode: 'rate_limited', errorMessage: 'Too many requests' },
      t0,
    );
    expect(withoutReset.cooldownSeconds).toBe(DEFAULT_COOLDOWN_429_SECONDS);

    const configuredFallback = await tracker.recordFailure(
      configuredProvider,
      { errorCode: 'quota_exhausted', errorMessage: 'Insufficient quota' },
      t0,
    );
    expect(configuredFallback.cooldownSeconds).toBe(180);

    const configuredWithReset = await tracker.recordFailure(
      configuredProvider,
      {
        errorCode: 'rate_limited',
        errorMessage: 'Rate limit exceeded. Try again in 15m.',
      },
      t0,
    );
    expect(configuredWithReset.cooldownSeconds).toBe(900);
  });
});
