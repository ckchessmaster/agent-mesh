import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { selectProvider } from './model-router.js';
import {
  DEFAULT_ROUTING_POLICY_CONFIG,
  normalizeRoutingPolicyConfig,
  pruneRoutingPolicyConfig,
} from './policy-store.js';
import type { RoutingPolicyConfig } from './policy-store.js';
import { InMemoryProviderAccountStore } from './provider-store.js';
import type { ProviderAccountDto } from './provider-store.js';
import {
  classifyProviderFailure,
  isFailoverEligibleFailure,
  normalizeBaseUrl,
  OpenRouterBalancePoller,
  QuotaHealthTracker,
} from './quota-health.js';
import type { ProviderUsageStats } from './usage-store.js';

function makeProvider(
  overrides: Partial<ProviderAccountDto> & Pick<ProviderAccountDto, 'id' | 'harnessType' | 'modelId'>,
): ProviderAccountDto {
  const now = new Date('2026-07-15T12:00:00Z').toISOString();
  return {
    name: overrides.id,
    kind: 'cli',
    baseUrl: null,
    commandPrefix: [],
    maxAutopilotContinues: null,
    maxConcurrentTurns: null,
    contextWindowTokens: null,
    httpTimeoutMs: null,
    fallbackProviderId: null,
    companionId: null,
    hasCredentials: false,
    envKeys: [],
    scheduleJson: [],
    quotaConfigJson: {},
    healthState: 'healthy',
    cooldownUntil: null,
    lastError: null,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function buildStandardProviders(): ProviderAccountDto[] {
  return [
    makeProvider({
      id: 'antigravity',
      name: 'Antigravity Frontier',
      harnessType: 'agy',
      modelId: 'claude-opus-4-6',
    }),
    makeProvider({
      id: 'copilot',
      name: 'GitHub Copilot (Work Hours)',
      harnessType: 'copilot',
      modelId: 'claude-sonnet-4-5',
      scheduleJson: [
        {
          daysOfWeek: [1, 2, 3, 4, 5],
          startHour: 8,
          startMinute: 0,
          endHour: 17,
          endMinute: 0,
          timezone: 'America/New_York',
        },
      ],
    }),
    makeProvider({
      id: 'spence-qwen',
      name: 'Spence Local Qwen',
      harnessType: 'claude',
      modelId: 'qwen3-coder-32b',
      baseUrl: 'http://spence.homelab.local:8080/v1',
    }),
    makeProvider({
      id: 'openrouter-deepseek',
      name: 'OpenRouter DeepSeek',
      harnessType: 'codex',
      modelId: 'deepseek/deepseek-chat',
      baseUrl: 'https://openrouter.ai/api/v1',
      quotaConfigJson: { openRouterKeyCheck: true },
    }),
    makeProvider({
      id: 'openrouter-frontier',
      name: 'OpenRouter Frontier',
      harnessType: 'claude',
      modelId: 'anthropic/claude-opus-4',
      baseUrl: 'https://openrouter.ai/api/v1',
      quotaConfigJson: { openRouterKeyCheck: true },
    }),
  ];
}

function clonePolicy(overrides: Partial<RoutingPolicyConfig> = {}): RoutingPolicyConfig {
  return {
    ...structuredClone(DEFAULT_ROUTING_POLICY_CONFIG),
    tiers: {
      high: [
        { providerId: 'antigravity', modelId: 'gemini-2.5-pro' },
        { providerId: 'copilot', modelId: 'claude-opus-4' },
        { providerId: 'openrouter-frontier' },
      ],
      medium: [
        { providerId: 'copilot' },
        { providerId: 'spence-qwen' },
        { providerId: 'openrouter-deepseek' },
        { providerId: 'antigravity' },
      ],
      low: [
        { providerId: 'spence-qwen' },
        { providerId: 'antigravity', modelId: 'gemini-2.5-flash' },
        { providerId: 'openrouter-deepseek' },
      ],
    },
    ...overrides,
  };
}

describe('3-Tier (Provider + Model) ModelRouter & QuotaHealthTracker', () => {
  // Wednesday 2026-07-15 10:00 EDT (14:00Z) - inside Copilot working hours
  const workHoursNow = new Date('2026-07-15T14:00:00Z');
  // Wednesday 2026-07-15 19:00 EDT (23:00Z) - outside Copilot working hours
  const afterHoursNow = new Date('2026-07-15T23:00:00Z');

  it('routes Plan vs Chat modes to modeDefaults (high, medium, low) and resolves per-tier model overrides', () => {
    const providers = buildStandardProviders();
    const policy = clonePolicy();

    const grill = selectProvider({
      policy,
      providers,
      mode: 'grill_me',
      phase: 'grill_me',
      now: workHoursNow,
    });
    expect(grill.tier).toBe('high');
    expect(grill.selected?.id).toBe('antigravity');
    expect(grill.modelId).toBe('gemini-2.5-pro');

    const chat = selectProvider({
      policy,
      providers,
      mode: 'autopilot',
      phase: 'chat',
      now: workHoursNow,
    });
    expect(chat.tier).toBe('medium');
    expect(chat.selected?.id).toBe('copilot');
    expect(chat.modelId).toBe('claude-sonnet-4-5');

    const low = selectProvider({
      policy,
      providers,
      mode: 'autopilot',
      phase: 'chat',
      routingOverride: 'low',
      now: workHoursNow,
    });
    expect(low.tier).toBe('low');
    expect(low.selected?.id).toBe('spence-qwen');
    expect(low.modelId).toBe('qwen3-coder-32b');
  });

  it('gates Copilot outside working hours and respects workHoursOverride', () => {
    const providers = buildStandardProviders();
    const policy = clonePolicy();

    // After hours -> Copilot skipped, falls through to spence-qwen
    const afterHours = selectProvider({ policy, providers, phase: 'implement', now: afterHoursNow });
    expect(afterHours.selected?.id).toBe('spence-qwen');
    expect(afterHours.skipped).toEqual([
      expect.objectContaining({
        providerId: 'copilot',
        reason: expect.stringContaining('outside_schedule_window'),
      }),
    ]);

    // Force ON -> Copilot selected even after hours
    const forcedOn = selectProvider({
      policy: clonePolicy({ workHoursOverride: 'force_on' }),
      providers,
      phase: 'implement',
      now: afterHoursNow,
    });
    expect(forcedOn.selected?.id).toBe('copilot');

    // Force OFF -> Copilot skipped even during weekday noon
    const forcedOff = selectProvider({
      policy: clonePolicy({ workHoursOverride: 'force_off' }),
      providers,
      phase: 'implement',
      now: workHoursNow,
    });
    expect(forcedOff.selected?.id).toBe('spence-qwen');
  });

  it('applies 503 exponential backoff (30s -> 120s -> 300s) and skips cooling-down providers', async () => {
    const store = new InMemoryProviderAccountStore(randomBytes(32));
    const qwen = await store.create({
      id: 'spence-qwen',
      name: 'Spence Qwen',
      harnessType: 'claude',
      modelId: 'qwen3-coder',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    const deepseek = await store.create({
      id: 'openrouter-deepseek',
      name: 'OpenRouter DeepSeek',
      harnessType: 'codex',
      modelId: 'deepseek/deepseek-chat',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });

    const tracker = new QuotaHealthTracker(store);
    const t0 = new Date('2026-07-15T14:00:00Z');

    const f1 = await tracker.recordFailure(qwen, { httpStatus: 503, errorCode: 'companion_offline' }, t0);
    expect(f1.cooldownSeconds).toBe(30);
    expect(f1.outcome).toBe('503_failover');

    const f2 = await tracker.recordFailure(qwen, { httpStatus: 503, errorCode: 'service_unavailable' }, t0);
    expect(f2.cooldownSeconds).toBe(120);

    const f3 = await tracker.recordFailure(qwen, { httpStatus: 503 }, t0);
    expect(f3.cooldownSeconds).toBe(300);

    const f4 = await tracker.recordFailure(qwen, { httpStatus: 503 }, t0);
    expect(f4.cooldownSeconds).toBe(300); // capped

    // During cooldown -> router skips spence-qwen and picks openrouter-deepseek
    const providersDuringCooldown = await store.list();
    const during = selectProvider({
      policy: clonePolicy(),
      providers: providersDuringCooldown,
      phase: 'ci_fix',
      routingOverride: 'low',
      now: new Date(t0.getTime() + 60_000),
    });
    expect(during.selected?.id).toBe(deepseek.id);
    expect(during.skipped[0]?.providerId).toBe('spence-qwen');
    expect(during.skipped[0]?.reason).toContain('cooldown_until_');

    // After 301s cooldown expiry -> spence-qwen is eligible again!
    const afterExpiry = selectProvider({
      policy: clonePolicy(),
      providers: providersDuringCooldown,
      phase: 'ci_fix',
      routingOverride: 'low',
      now: new Date(t0.getTime() + 301_000),
    });
    expect(afterExpiry.selected?.id).toBe('spence-qwen');
  });

  it('applies 429 cooldown (default 15m or configured cooldownSecondsOn429)', async () => {
    const store = new InMemoryProviderAccountStore(randomBytes(32));
    const copilot = await store.create({
      id: 'copilot',
      name: 'Copilot',
      harnessType: 'copilot',
      modelId: 'claude-sonnet-4-5',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    const custom429 = await store.create({
      id: 'openrouter-deepseek',
      name: 'DeepSeek',
      harnessType: 'codex',
      modelId: 'deepseek/deepseek-chat',
      scheduleJson: [],
      quotaConfigJson: { cooldownSecondsOn429: 180 },
      enabled: true,
    });

    const tracker = new QuotaHealthTracker(store);
    const t0 = new Date('2026-07-15T14:00:00Z');

    const defaultCooldown = await tracker.recordFailure(
      copilot,
      { httpStatus: 429, errorCode: 'rate_limited' },
      t0,
    );
    expect(defaultCooldown.cooldownSeconds).toBe(900);
    expect(defaultCooldown.outcome).toBe('429_quota');

    const configuredCooldown = await tracker.recordFailure(
      custom429,
      { errorCode: 'quota_exhausted' },
      t0,
    );
    expect(configuredCooldown.cooldownSeconds).toBe(180);
    expect(configuredCooldown.outcome).toBe('429_quota');
  });

  it('skips soft-capped providers and gracefully falls back if all eligible providers are soft-capped', () => {
    const providers = buildStandardProviders().map((p) =>
      p.id === 'copilot' || p.id === 'spence-qwen'
        ? { ...p, quotaConfigJson: { dailyTurnSoftCap: 10 } }
        : p,
    );
    const policy = clonePolicy();

    const usageMap = new Map<string, ProviderUsageStats>([
      [
        'copilot',
        {
          providerId: 'copilot',
          dailyTurns: 10,
          weeklyTurns: 10,
          dailyInputTokens: 0,
          dailyOutputTokens: 0,
          weeklyInputTokens: 0,
          weeklyOutputTokens: 0,
          dailyCostUsd: 0,
          weeklyCostUsd: 0,
          dailyFailovers: 0,
          weeklyFailovers: 0,
        },
      ],
    ]);

    // Copilot is over soft cap -> skips to spence-qwen
    const res1 = selectProvider({
      policy,
      providers,
      phase: 'implement',
      dailyUsageMap: usageMap,
      now: workHoursNow,
    });
    expect(res1.selected?.id).toBe('spence-qwen');
    expect(res1.skipped).toEqual([
      expect.objectContaining({
        providerId: 'copilot',
        reason: expect.stringContaining('soft_cap_exceeded'),
      }),
    ]);

    // Now ALL providers in workhorse tier are soft-capped -> graceful fallback picks first (copilot)
    const allSoftCapped = providers.map((p) => ({
      ...p,
      quotaConfigJson: { manualRemainingPct: 0 },
    }));
    const res2 = selectProvider({
      policy,
      providers: allSoftCapped,
      phase: 'implement',
      now: workHoursNow,
    });
    expect(res2.selected?.id).toBe('copilot');
    expect(res2.usedSoftCapFallback).toBe(true);
  });

  it('supports the same provider with different models per tier, cross-tier fallback, legacy migration, and policy pruning', () => {
    const providers = buildStandardProviders();
    const policy = clonePolicy({
      tiers: {
        high: [{ providerId: 'antigravity', modelId: 'gemini-2.5-pro' }],
        medium: [{ providerId: 'copilot', modelId: 'claude-sonnet-4.5' }],
        low: [{ providerId: 'antigravity', modelId: 'gemini-2.5-flash' }],
      },
    });

    // Same provider ('antigravity') serves different models on high vs low
    const highPick = selectProvider({
      policy,
      providers,
      phase: 'chat',
      routingOverride: 'high',
      now: workHoursNow,
    });
    expect(highPick.selected?.id).toBe('antigravity');
    expect(highPick.modelId).toBe('gemini-2.5-pro');

    const lowPick = selectProvider({
      policy,
      providers,
      phase: 'chat',
      routingOverride: 'low',
      now: workHoursNow,
    });
    expect(lowPick.selected?.id).toBe('antigravity');
    expect(lowPick.modelId).toBe('gemini-2.5-flash');

    // Cross-tier fallback ON: medium after hours skips copilot and falls back to low
    const crossTierOn = selectProvider({
      policy,
      providers,
      phase: 'chat',
      routingOverride: 'medium',
      now: afterHoursNow,
    });
    expect(crossTierOn.tier).toBe('low');
    expect(crossTierOn.requestedTier).toBe('medium');
    expect(crossTierOn.usedCrossTierFallback).toBe(true);
    expect(crossTierOn.selected?.id).toBe('antigravity');
    expect(crossTierOn.modelId).toBe('gemini-2.5-flash');

    // Cross-tier fallback OFF: medium after hours returns selected: null
    const crossTierOff = selectProvider({
      policy: {
        ...policy,
        failoverConfig: { allowCrossTierFallback: false, maxFailoverHops: 3 },
      },
      providers,
      phase: 'chat',
      routingOverride: 'medium',
      now: afterHoursNow,
    });
    expect(crossTierOff.selected).toBeNull();
    expect(crossTierOff.tier).toBe('medium');

    // Empty default policy gracefully falls back to first eligible configured provider
    const emptyPolicyResult = selectProvider({
      policy: structuredClone(DEFAULT_ROUTING_POLICY_CONFIG),
      providers,
      phase: 'chat',
      now: workHoursNow,
    });
    expect(emptyPolicyResult.selected?.id).toBe('antigravity');
    expect(emptyPolicyResult.modelId).toBe('claude-opus-4-6');

    // Legacy policy migration + pruning dangling provider IDs
    const migrated = normalizeRoutingPolicyConfig({
      tiersJson: {
        heavy: ['antigravity', 'deleted-placeholder'],
        workhorse: ['copilot'],
        'local-fast': ['spence-qwen'],
        budget: ['openrouter-deepseek'],
      },
      phaseMapJson: {
        grill_me: 'heavy',
        implement: 'workhorse',
      },
      escalationConfigJson: {
        enabled: true,
        maxFailoverHops: 5,
      },
    });
    expect(migrated.modeDefaults).toEqual({ plan: 'high', chat: 'medium', prReview: 'high' });
    expect(migrated.failoverConfig).toEqual({ allowCrossTierFallback: true, maxFailoverHops: 5 });
    expect(migrated.tiers.low).toEqual([
      { providerId: 'spence-qwen' },
      { providerId: 'openrouter-deepseek' },
    ]);

    const pruned = pruneRoutingPolicyConfig(migrated, new Set(['antigravity', 'copilot']));
    expect(pruned.tiers.high).toEqual([{ providerId: 'antigravity' }]);
    expect(pruned.tiers.low).toEqual([]);
  });

  it('respects explicit per-session routingOverride (tier or providerId::modelId)', () => {
    const providers = buildStandardProviders();
    const policy = clonePolicy();

    // Tier override (canonical and legacy)
    const tierOverride = selectProvider({
      policy,
      providers,
      phase: 'chat',
      routingOverride: 'high',
      now: workHoursNow,
    });
    expect(tierOverride.tier).toBe('high');
    expect(tierOverride.selected?.id).toBe('antigravity');
    expect(tierOverride.modelId).toBe('gemini-2.5-pro');

    const legacyTierOverride = selectProvider({
      policy,
      providers,
      phase: 'chat',
      routingOverride: 'heavy',
      now: workHoursNow,
    });
    expect(legacyTierOverride.tier).toBe('high');
    expect(legacyTierOverride.selected?.id).toBe('antigravity');

    // Specific providerId override
    const providerOverride = selectProvider({
      policy,
      providers,
      phase: 'grill_me',
      routingOverride: 'openrouter-deepseek',
      now: workHoursNow,
    });
    expect(providerOverride.selected?.id).toBe('openrouter-deepseek');
    expect(providerOverride.modelId).toBe('deepseek/deepseek-chat');

    // Specific providerId::modelId override (preserving colons in modelId)
    const providerModelOverride = selectProvider({
      policy,
      providers,
      phase: 'chat',
      routingOverride: 'spence-qwen::qwen2.5-coder:32b',
      now: workHoursNow,
    });
    expect(providerModelOverride.selected?.id).toBe('spence-qwen');
    expect(providerModelOverride.modelId).toBe('qwen2.5-coder:32b');
    expect(providerModelOverride.pinnedProvider).toBe(true);
  });

  it('polls OpenRouter /api/v1/auth/key balance with configurable fetch injector and caching', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          label: 'agentmesh-prod',
          usage: 3.25,
          limit: 25.0,
          limit_remaining: 21.75,
          is_free_tier: false,
        },
      }),
    });

    const poller = new OpenRouterBalancePoller({
      fetchFn: fetchMock as unknown as typeof fetch,
      cacheTtlMs: 60_000,
    });

    const t0 = new Date('2026-07-15T14:00:00Z');
    const bal1 = await poller.fetchBalance('openrouter-deepseek', 'sk-or-test', { now: t0 });
    expect(bal1.remainingUsd).toBe(21.75);
    expect(bal1.limitUsd).toBe(25.0);
    expect(bal1.usageUsd).toBe(3.25);
    expect(bal1.label).toBe('agentmesh-prod');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Cached within TTL
    const bal2 = await poller.fetchBalance('openrouter-deepseek', 'sk-or-test', {
      now: new Date(t0.getTime() + 10_000),
    });
    expect(bal2.remainingUsd).toBe(21.75);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('scopes companion health reports by baseUrl without degrading direct or OpenRouter providers', async () => {
    expect(normalizeBaseUrl('  HTTP://127.0.0.1:11434/  ')).toBe('http://127.0.0.1:11434');
    expect(normalizeBaseUrl('https://Example.COM/V1/Api///')).toBe('https://example.com/V1/Api');

    const store = new InMemoryProviderAccountStore(randomBytes(32));
    const localClaude = await store.create({
      id: 'local-claude',
      name: 'Local Claude Companion',
      harnessType: 'claude',
      modelId: 'qwen3-coder',
      baseUrl: 'http://127.0.0.1:11434/anthropic',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    const localCodex = await store.create({
      id: 'local-codex',
      name: 'Local Codex Companion',
      harnessType: 'codex',
      modelId: 'qwen3-coder',
      baseUrl: 'http://127.0.0.1:11434/v1',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    const directClaude = await store.create({
      id: 'anthropic-direct',
      name: 'Anthropic Direct',
      harnessType: 'claude',
      modelId: 'claude-sonnet-4-5',
      baseUrl: null,
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    const openRouterClaude = await store.create({
      id: 'openrouter-claude',
      name: 'OpenRouter Claude',
      harnessType: 'claude',
      modelId: 'anthropic/claude-sonnet-4-5',
      baseUrl: 'https://openrouter.ai/api/v1',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    const openRouterCodex = await store.create({
      id: 'openrouter-codex',
      name: 'OpenRouter Codex',
      harnessType: 'codex',
      modelId: 'openai/gpt-5',
      baseUrl: 'https://openrouter.ai/api/v1',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });

    const tracker = new QuotaHealthTracker(store);
    const now = new Date('2026-07-15T14:00:00Z');

    // Offline companion report scoped to http://127.0.0.1:11434 for claude
    const updatedClaude = await tracker.applyRunnerHealthReport(
      {
        harness: 'claude',
        baseUrl: 'http://127.0.0.1:11434',
        healthState: 'degraded',
        detail: 'Companion offline',
        checkedAt: now.toISOString(),
      },
      now,
    );
    expect(updatedClaude.map((p) => p.id)).toEqual([localClaude.id]);

    // Offline companion report scoped to http://127.0.0.1:11434/ for codex
    const updatedCodex = await tracker.applyRunnerHealthReport(
      {
        harness: 'codex',
        baseUrl: 'http://127.0.0.1:11434/',
        healthState: 'degraded',
        detail: 'Companion offline',
        checkedAt: now.toISOString(),
      },
      now,
    );
    expect(updatedCodex.map((p) => p.id)).toEqual([localCodex.id]);

    // Verify local companion providers are degraded while direct/OpenRouter stay healthy
    expect((await store.getById(localClaude.id))?.healthState).toBe('degraded');
    expect((await store.getById(localCodex.id))?.healthState).toBe('degraded');
    expect((await store.getById(directClaude.id))?.healthState).toBe('healthy');
    expect((await store.getById(openRouterClaude.id))?.healthState).toBe('healthy');
    expect((await store.getById(openRouterCodex.id))?.healthState).toBe('healthy');

    // Report without baseUrl or accountId still falls back to all providers of that harness
    const updatedAllClaude = await tracker.applyRunnerHealthReport(
      {
        harness: 'claude',
        healthState: 'degraded',
        detail: 'claude binary missing',
        checkedAt: now.toISOString(),
      },
      now,
    );
    expect(updatedAllClaude.map((p) => p.id).sort()).toEqual(
      [directClaude.id, localClaude.id, openRouterClaude.id].sort(),
    );
  });

  it('prevents harness-wide healthy reports from wiping cooldowns, preserves 429 cooldowns on scoped recovery, and fails fast when pinned provider is unavailable', async () => {
    const store = new InMemoryProviderAccountStore(randomBytes(32));
    const spenceCodex = await store.create({
      id: 'spence-codex',
      name: 'Spence Local Qwen',
      harnessType: 'codex',
      modelId: 'qwen3-coder',
      baseUrl: 'http://spence.tail123.ts.net:8080/v1',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    const openRouter = await store.create({
      id: 'openrouter-deepseek',
      name: 'OpenRouter DeepSeek',
      harnessType: 'codex',
      modelId: 'deepseek/deepseek-chat',
      baseUrl: 'https://openrouter.ai/api/v1',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });

    const tracker = new QuotaHealthTracker(store);
    const t0 = new Date('2026-07-15T14:00:00Z');

    // 1. Put spence-codex in 503 cooldown using a Codex Reconnecting network error
    const f1 = await tracker.recordFailure(
      spenceCodex,
      {
        errorCode: 'process_error',
        errorMessage: 'Reconnecting... waiting for network (Connection failed: error sending request)',
      },
      t0,
    );
    expect(f1.kind).toBe('service_unavailable');
    expect(f1.failoverEligible).toBe(true);
    expect(tracker.getConsecutive503Count(spenceCodex.id)).toBe(1);

    // Put openrouter in disabled state (simulate CLI missing previously)
    await store.updateHealth(openRouter.id, {
      healthState: 'disabled',
      cooldownUntil: null,
      lastError: 'codex binary missing',
    });

    // 2. Harness-wide healthy report (CLI binary available) must NOT wipe spence-codex's cooldown,
    // lastError, or consecutive503Count, while still restoring disabled openRouter
    const harnessWideRes = await tracker.applyRunnerHealthReport(
      {
        harness: 'codex',
        healthState: 'healthy',
        detail: 'codex CLI available',
        checkedAt: t0.toISOString(),
      },
      t0,
    );
    expect(harnessWideRes.map((p) => p.id)).toEqual([openRouter.id]);

    const afterWide = await store.getById(spenceCodex.id);
    expect(afterWide?.healthState).toBe('cooldown');
    expect(afterWide?.cooldownUntil).not.toBeNull();
    expect(afterWide?.lastError).toContain('Connection failed');
    expect(tracker.getConsecutive503Count(spenceCodex.id)).toBe(1);

    // 3. Scoped healthy report (accountId) while 503 cooldown is active must preserve
    //    both the cooldown and consecutive503Count (companion auth probes like `aip status`
    //    do not prove backend model availability).
    const scopedDuringCooldown = await tracker.applyRunnerHealthReport(
      {
        accountId: spenceCodex.id,
        harness: 'codex',
        baseUrl: spenceCodex.baseUrl!,
        healthState: 'healthy',
        httpStatus: 200,
        detail: 'Endpoint reachable',
        checkedAt: new Date(t0.getTime() + 8_000).toISOString(),
      },
      new Date(t0.getTime() + 8_000),
    );
    expect(scopedDuringCooldown).toEqual([]);
    expect((await store.getById(spenceCodex.id))?.healthState).toBe('cooldown');
    expect(tracker.getConsecutive503Count(spenceCodex.id)).toBe(1);

    // Once cooldown expires, scoped healthy report transitions healthState back to healthy
    // while retaining consecutive503Count until a real turn succeeds (`recordSuccess`).
    const afterCooldownExpiry = new Date(t0.getTime() + 60_000);
    const scopedAfterExpiry = await tracker.applyRunnerHealthReport(
      {
        accountId: spenceCodex.id,
        harness: 'codex',
        baseUrl: spenceCodex.baseUrl!,
        healthState: 'healthy',
        httpStatus: 200,
        detail: 'Endpoint reachable',
        checkedAt: afterCooldownExpiry.toISOString(),
      },
      afterCooldownExpiry,
    );
    expect(scopedAfterExpiry.map((p) => p.id)).toEqual([spenceCodex.id]);
    expect((await store.getById(spenceCodex.id))?.healthState).toBe('healthy');
    expect(tracker.getConsecutive503Count(spenceCodex.id)).toBe(1);

    await tracker.recordSuccess(spenceCodex.id);
    expect(tracker.getConsecutive503Count(spenceCodex.id)).toBe(0);

    // 4. Scoped healthy report must preserve active 429 rate-limit cooldown
    await tracker.recordFailure(
      (await store.getById(spenceCodex.id))!,
      { httpStatus: 429, errorCode: 'rate_limited', errorMessage: 'HTTP 429 rate limit exceeded' },
      t0,
    );
    const preserved429 = await tracker.applyRunnerHealthReport(
      {
        accountId: spenceCodex.id,
        harness: 'codex',
        baseUrl: spenceCodex.baseUrl!,
        healthState: 'healthy',
        httpStatus: 200,
        checkedAt: new Date(t0.getTime() + 10_000).toISOString(),
      },
      new Date(t0.getTime() + 10_000),
    );
    expect(preserved429).toEqual([]);
    expect((await store.getById(spenceCodex.id))?.healthState).toBe('cooldown');

    // 5. Pinned routingOverride fails fast (returns selected: null + pinnedProvider: true) when cooling down
    const allProviders = await store.list();
    const pinnedBlocked = selectProvider({
      policy: clonePolicy(),
      providers: allProviders,
      phase: 'chat',
      routingOverride: spenceCodex.id,
      now: new Date(t0.getTime() + 10_000),
    });
    expect(pinnedBlocked.selected).toBeNull();
    expect(pinnedBlocked.pinnedProvider).toBe(true);
    expect(pinnedBlocked.skipped[0]?.providerId).toBe(spenceCodex.id);
  });
});

describe('selectProvider per-provider concurrency capacity', () => {
  const workHoursNow = new Date('2026-07-15T14:00:00Z');

  it('spills over to the next eligible provider in the tier when the primary is at capacity', () => {
    const providers = buildStandardProviders().map((p) =>
      p.id === 'copilot' ? { ...p, maxConcurrentTurns: 1 } : p,
    );

    const result = selectProvider({
      policy: clonePolicy(),
      providers,
      mode: 'autopilot',
      phase: 'chat',
      activeConcurrencyMap: new Map([['copilot', 1]]),
      now: workHoursNow,
    });

    // Medium tier order: copilot (at cap) -> spence-qwen
    expect(result.selected?.id).toBe('spence-qwen');
    expect(result.tier).toBe('medium');
    expect(
      result.skipped.some(
        (s) => s.providerId === 'copilot' && s.reason.startsWith('at_concurrency_capacity'),
      ),
    ).toBe(true);
  });

  it('reports atCapacityCandidates when every hard-eligible provider in the tier is full', () => {
    const providers = buildStandardProviders().map((p) =>
      p.id === 'copilot' || p.id === 'spence-qwen'
        ? { ...p, maxConcurrentTurns: 1 }
        : p,
    );
    const policy = clonePolicy({
      tiers: {
        ...clonePolicy().tiers,
        medium: [{ providerId: 'copilot' }, { providerId: 'spence-qwen' }],
      },
      failoverConfig: { ...DEFAULT_ROUTING_POLICY_CONFIG.failoverConfig, allowCrossTierFallback: false },
    });

    const result = selectProvider({
      policy,
      providers,
      mode: 'autopilot',
      phase: 'chat',
      activeConcurrencyMap: { copilot: 1, 'spence-qwen': 1 },
      now: workHoursNow,
    });

    expect(result.selected).toBeNull();
    expect(result.atCapacityCandidates?.map((c) => c.provider.id)).toEqual([
      'copilot',
      'spence-qwen',
    ]);
    expect(result.skipped.every((s) => s.reason.startsWith('at_concurrency_capacity'))).toBe(true);
  });

  it('falls back across tiers when the requested tier is entirely at capacity', () => {
    const providers = buildStandardProviders().map((p) =>
      p.id === 'copilot' ||
      p.id === 'spence-qwen' ||
      p.id === 'openrouter-deepseek' ||
      p.id === 'antigravity'
        ? { ...p, maxConcurrentTurns: 1 }
        : p,
    );
    const policy = clonePolicy();

    const result = selectProvider({
      policy,
      providers,
      mode: 'autopilot',
      phase: 'chat',
      activeConcurrencyMap: {
        copilot: 1,
        'spence-qwen': 1,
        'openrouter-deepseek': 1,
        antigravity: 1,
      },
      now: workHoursNow,
    });

    // Medium fully capped -> cross-tier fallback lands on high tier
    // (antigravity and copilot capped there too; openrouter-frontier is open)
    expect(result.selected?.id).toBe('openrouter-frontier');
    expect(result.tier).toBe('high');
    expect(result.usedCrossTierFallback).toBe(true);
  });

  it('returns the pinned provider with atCapacity when its cap is reached', () => {
    const providers = buildStandardProviders().map((p) =>
      p.id === 'spence-qwen' ? { ...p, maxConcurrentTurns: 1 } : p,
    );

    const result = selectProvider({
      policy: clonePolicy(),
      providers,
      mode: 'autopilot',
      phase: 'chat',
      routingOverride: 'spence-qwen',
      activeConcurrencyMap: new Map([['spence-qwen', 1]]),
      now: workHoursNow,
    });

    expect(result.selected?.id).toBe('spence-qwen');
    expect(result.pinnedProvider).toBe(true);
    expect(result.atCapacity).toBe(true);
  });

  it('selects the pinned provider normally when it has capacity', () => {
    const providers = buildStandardProviders().map((p) =>
      p.id === 'spence-qwen' ? { ...p, maxConcurrentTurns: 2 } : p,
    );

    const result = selectProvider({
      policy: clonePolicy(),
      providers,
      mode: 'autopilot',
      phase: 'chat',
      routingOverride: 'spence-qwen',
      activeConcurrencyMap: new Map([['spence-qwen', 1]]),
      now: workHoursNow,
    });

    expect(result.selected?.id).toBe('spence-qwen');
    expect(result.atCapacity).toBeUndefined();
  });

  it('treats providers without a cap as unlimited', () => {
    const providers = buildStandardProviders();

    const result = selectProvider({
      policy: clonePolicy(),
      providers,
      mode: 'autopilot',
      phase: 'chat',
      activeConcurrencyMap: new Map([['copilot', 999]]),
      now: workHoursNow,
    });

    expect(result.selected?.id).toBe('copilot');
  });

  it('follows fallbackProviderId chain first for both pinned and tier-routed sessions with cycle protection', () => {
    const workstationLocal = makeProvider({
      id: 'local-workstation',
      name: 'Local Workstation LLM',
      kind: 'custom',
      harnessType: 'codex',
      baseUrl: 'http://my-workstation:8080/v1',
      modelId: 'local-model',
      httpTimeoutMs: 180_000,
      fallbackProviderId: 'backup-local',
      healthState: 'cooldown',
      cooldownUntil: new Date(workHoursNow.getTime() + 60_000).toISOString(),
    });
    const backupLocal = makeProvider({
      id: 'backup-local',
      name: 'Backup Local',
      kind: 'custom',
      harnessType: 'claude',
      baseUrl: 'http://backup.local:8080',
      modelId: 'local-backup-model',
      fallbackProviderId: 'openrouter-frontier',
      healthState: 'cooldown',
      cooldownUntil: new Date(workHoursNow.getTime() + 60_000).toISOString(),
    });
    const cloudFallback = makeProvider({
      id: 'openrouter-frontier',
      name: 'OpenRouter Frontier',
      kind: 'openrouter',
      harnessType: 'claude',
      modelId: 'anthropic/claude-sonnet-4.5',
    });
    const otherTierTarget = makeProvider({
      id: 'copilot',
      name: 'Copilot',
      harnessType: 'copilot',
      modelId: 'claude-sonnet-4-5',
    });

    const providers = [workstationLocal, backupLocal, cloudFallback, otherTierTarget];

    // 1. Pinned session walks multi-hop fallbackProviderId chain -> cloudFallback
    const pinnedRes = selectProvider({
      policy: clonePolicy(),
      providers,
      mode: 'autopilot',
      phase: 'chat',
      routingOverride: 'local-workstation',
      now: workHoursNow,
    });
    expect(pinnedRes.selected?.id).toBe('openrouter-frontier');
    expect(pinnedRes.pinnedProvider).toBe(true);
    expect(pinnedRes.usedFallbackProvider).toBe(true);
    expect(pinnedRes.fallbackFromProviderId).toBe('local-workstation');

    // 2. Tier-routed session prefers local-workstation's fallbackProviderId chain BEFORE other targets in the tier
    const tierPolicy: RoutingPolicyConfig = {
      ...clonePolicy(),
      tiers: {
        high: [{ providerId: 'openrouter-frontier' }],
        medium: [{ providerId: 'local-workstation' }, { providerId: 'copilot' }],
        low: [],
      },
    };
    const tierRes = selectProvider({
      policy: tierPolicy,
      providers,
      mode: 'autopilot',
      phase: 'chat',
      now: workHoursNow,
    });
    expect(tierRes.selected?.id).toBe('openrouter-frontier');
    expect(tierRes.usedFallbackProvider).toBe(true);
    expect(tierRes.fallbackFromProviderId).toBe('local-workstation');

    // 3. When fallback chain is also excluded/unavailable, tier routing falls through to next tier target (copilot)
    const fallthroughRes = selectProvider({
      policy: tierPolicy,
      providers,
      mode: 'autopilot',
      phase: 'chat',
      excludeTargets: ['openrouter-frontier::anthropic/claude-sonnet-4.5'],
      now: workHoursNow,
    });
    expect(fallthroughRes.selected?.id).toBe('copilot');

    // 4. Runtime cycle guard protects against corrupted circular fallbackProviderId references
    const cycA = makeProvider({
      id: 'cyc-a',
      harnessType: 'codex',
      modelId: 'm-a',
      fallbackProviderId: 'cyc-b',
      healthState: 'cooldown',
      cooldownUntil: new Date(workHoursNow.getTime() + 60_000).toISOString(),
    });
    const cycB = makeProvider({
      id: 'cyc-b',
      harnessType: 'codex',
      modelId: 'm-b',
      fallbackProviderId: 'cyc-a',
      healthState: 'cooldown',
      cooldownUntil: new Date(workHoursNow.getTime() + 60_000).toISOString(),
    });
    const cycRes = selectProvider({
      policy: clonePolicy(),
      providers: [cycA, cycB],
      mode: 'autopilot',
      phase: 'chat',
      routingOverride: 'cyc-a',
      now: workHoursNow,
    });
    expect(cycRes.selected).toBeNull();
    expect(cycRes.skipped.some((s) => s.reason === 'fallback_cycle_detected')).toBe(true);
  });

  it('classifies preflight_unreachable as service_unavailable even on 401/403/404 HTTP statuses', () => {
    for (const status of [401, 403, 404, 503]) {
      expect(
        classifyProviderFailure({
          errorCode: 'preflight_unreachable',
          httpStatus: status,
          errorMessage: `Custom endpoint returned HTTP ${status}`,
        }),
      ).toBe('service_unavailable');
    }
    expect(
      classifyProviderFailure({
        errorCode: 'preflight_unreachable',
        httpStatus: 429,
        errorMessage: 'Custom endpoint rate-limited',
      }),
    ).toBe('rate_limit');
    // Runtime CLI auth_failed is now classified as auth_failure (failover-eligible)
    expect(
      classifyProviderFailure({
        errorCode: 'auth_failed',
        httpStatus: 401,
        errorMessage: 'Unauthorized',
      }),
    ).toBe('auth_failure');
    expect(
      isFailoverEligibleFailure({
        errorCode: 'auth_failed',
        httpStatus: 401,
        errorMessage: 'Unauthorized',
      }),
    ).toBe(true);
    // `credential identity request unavailable` is a DNS/Tailscale transport outage, not auth_failure
    expect(
      classifyProviderFailure({
        errorMessage: 'aip: credential identity request unavailable',
      }),
    ).toBe('service_unavailable');
    expect(
      classifyProviderFailure({
        errorMessage: 'aip: credential identity request refused',
      }),
    ).toBe('auth_failure');
  });

  it('cools down providers on auth_failure / 401 probes for failover and clears only auth cooldowns on fresh login', async () => {
    const store = new InMemoryProviderAccountStore(randomBytes(32));
    const aip = await store.create({
      id: 'aip-codex',
      name: 'AIP Codex',
      kind: 'custom',
      harnessType: 'codex',
      modelId: 'gpt-5',
      enabled: true,
    });
    const tracker = new QuotaHealthTracker(store);
    const t0 = new Date('2026-07-15T14:00:00Z');

    // Scoped 401 probe puts provider into short auth-failure cooldown
    await tracker.applyRunnerHealthReport(
      {
        accountId: aip.id,
        harness: 'codex',
        healthState: 'degraded',
        httpStatus: 401,
        detail: 'Companion authentication required (aip status): login required',
        checkedAt: t0.toISOString(),
      },
      t0,
    );
    const cooled = await store.getById(aip.id);
    expect(cooled?.healthState).toBe('cooldown');
    expect(cooled?.cooldownUntil).not.toBeNull();

    // Fresh login clears auth-failure cooldown immediately
    const cleared = await tracker.clearAuthFailureCooldowns([aip.id]);
    expect(cleared).toHaveLength(1);
    const restored = await store.getById(aip.id);
    expect(restored?.healthState).toBe('healthy');
    expect(restored?.cooldownUntil).toBeNull();

    // 429 cooldown must NOT be cleared by clearAuthFailureCooldowns
    await tracker.recordFailure(restored!, { httpStatus: 429, errorCode: 'rate_limited' }, t0);
    const stillCooled = await tracker.clearAuthFailureCooldowns([aip.id]);
    expect(stillCooled).toHaveLength(0);
    expect((await store.getById(aip.id))?.healthState).toBe('cooldown');

    // HTTP 401/403 fallback error strings and generic 401 probe details must classify and clear
    expect(classifyProviderFailure({ errorMessage: 'HTTP 401' })).toBe('auth_failure');
    expect(classifyProviderFailure({ errorMessage: 'HTTP 403' })).toBe('auth_failure');
    await tracker.recordFailure(restored!, { httpStatus: 401 }, t0);
    expect((await store.getById(aip.id))?.lastError).toBe('HTTP 401');
    expect(await tracker.clearAuthFailureCooldowns([aip.id])).toHaveLength(1);
    expect((await store.getById(aip.id))?.healthState).toBe('healthy');

    // Generic 401 probe detail with no auth keyword clears on healthy scoped probe
    await tracker.applyRunnerHealthReport(
      {
        accountId: aip.id,
        harness: 'codex',
        healthState: 'degraded',
        httpStatus: 401,
        detail: 'Companion check returned status 401',
        checkedAt: t0.toISOString(),
      },
      t0,
    );
    expect((await store.getById(aip.id))?.healthState).toBe('cooldown');
    await tracker.applyRunnerHealthReport(
      {
        accountId: aip.id,
        harness: 'codex',
        healthState: 'healthy',
        httpStatus: 200,
        detail: 'ok',
        checkedAt: t0.toISOString(),
      },
      t0,
    );
    expect((await store.getById(aip.id))?.healthState).toBe('healthy');
  });

  it('allows autoStartableProviderIds to bypass unreachable cooldowns without bypassing 429, disabled, or excludeTargets', () => {
    const now = new Date('2026-07-15T14:00:00Z');
    const futureCooldown = new Date(now.getTime() + 60_000).toISOString();

    const strataProvider = makeProvider({
      id: 'strata-qwen4',
      name: 'Strata Qwen4',
      kind: 'custom',
      harnessType: 'codex',
      baseUrl: 'http://192.168.20.159:8080/v1',
      modelId: 'qwen4-35b-a3b',
      healthState: 'cooldown',
      cooldownUntil: futureCooldown,
      lastError: 'Custom endpoint unreachable (ECONNREFUSED)',
      fallbackProviderId: 'cloud-fallback',
    });
    const cloudFallback = makeProvider({
      id: 'cloud-fallback',
      name: 'Cloud Fallback',
      kind: 'openrouter',
      harnessType: 'claude',
      modelId: 'anthropic/claude-sonnet-4.5',
    });

    const policy = clonePolicy({
      tiers: {
        high: [],
        medium: [{ providerId: 'strata-qwen4' }],
        low: [],
      },
    });

    // Without autoStartableProviderIds: falls back to cloud-fallback
    const withoutAutoStart = selectProvider({
      policy,
      providers: [strataProvider, cloudFallback],
      phase: 'chat',
      mode: 'autopilot',
      now,
    });
    expect(withoutAutoStart.selected?.id).toBe('cloud-fallback');

    // With autoStartableProviderIds: selects strata-qwen4 despite unreachable cooldown
    const withAutoStart = selectProvider({
      policy,
      providers: [strataProvider, cloudFallback],
      phase: 'chat',
      mode: 'autopilot',
      autoStartableProviderIds: new Set(['strata-qwen4']),
      now,
    });
    expect(withAutoStart.selected?.id).toBe('strata-qwen4');

    // Rate-limit (429) cooldown must NOT be bypassed
    const rateLimitedStrata = {
      ...strataProvider,
      lastError: 'HTTP 429 rate limit exceeded',
    };
    const rateLimitedRes = selectProvider({
      policy,
      providers: [rateLimitedStrata, cloudFallback],
      phase: 'chat',
      mode: 'autopilot',
      autoStartableProviderIds: new Set(['strata-qwen4']),
      now,
    });
    expect(rateLimitedRes.selected?.id).toBe('cloud-fallback');

    // excludeTargets (after auto-start failed in current turn) must NOT be bypassed
    const excludedRes = selectProvider({
      policy,
      providers: [strataProvider, cloudFallback],
      phase: 'chat',
      mode: 'autopilot',
      excludeTargets: ['strata-qwen4::qwen4-35b-a3b'],
      autoStartableProviderIds: new Set(['strata-qwen4']),
      now,
    });
    expect(excludedRes.selected?.id).toBe('cloud-fallback');

    // Disabled provider must NOT be bypassed
    const disabledStrata = { ...strataProvider, enabled: false };
    const disabledRes = selectProvider({
      policy,
      providers: [disabledStrata, cloudFallback],
      phase: 'chat',
      mode: 'autopilot',
      autoStartableProviderIds: new Set(['strata-qwen4']),
      now,
    });
    expect(disabledRes.selected?.id).toBe('cloud-fallback');
  });
});

describe('selectProvider unavailable backing-resource guard', () => {
  const now = new Date('2026-07-15T14:00:00Z');

  const makeStrataFixture = () => {
    const strataProvider = makeProvider({
      id: 'strata-beeline',
      name: 'Strata Beeline Laptop',
      kind: 'strata',
      harnessType: 'claude',
      modelId: 'qwen4-35b-a3b',
      fallbackProviderId: 'cloud-fallback',
    });
    const cloudFallback = makeProvider({
      id: 'cloud-fallback',
      name: 'Cloud Fallback',
      kind: 'openrouter',
      harnessType: 'claude',
      modelId: 'anthropic/claude-sonnet-4.5',
    });
    const policy = clonePolicy({
      tiers: {
        high: [],
        medium: [{ providerId: 'strata-beeline' }],
        low: [],
      },
    });
    return { strataProvider, cloudFallback, policy };
  };

  it('skips providers with an unavailable backing resource using the explicit reason and fails over', () => {
    const { strataProvider, cloudFallback, policy } = makeStrataFixture();
    const result = selectProvider({
      policy,
      providers: [strataProvider, cloudFallback],
      phase: 'chat',
      mode: 'autopilot',
      unavailableProviderReasons: new Map([['strata-beeline', 'strata_stopped_autostart_disabled']]),
      now,
    });
    expect(result.selected?.id).toBe('cloud-fallback');
    expect(result.skipped).toContainEqual(
      expect.objectContaining({
        providerId: 'strata-beeline',
        reason: 'strata_stopped_autostart_disabled',
      }),
    );
  });

  it('selects the provider normally when it is not marked unavailable', () => {
    const { strataProvider, cloudFallback, policy } = makeStrataFixture();
    const result = selectProvider({
      policy,
      providers: [strataProvider, cloudFallback],
      phase: 'chat',
      mode: 'autopilot',
      unavailableProviderReasons: new Map([['other-provider', 'strata_runner_offline']]),
      now,
    });
    expect(result.selected?.id).toBe('strata-beeline');
  });

  it('applies the guard to pinned overrides instead of dispatching a doomed turn', () => {
    const { strataProvider, cloudFallback, policy } = makeStrataFixture();
    const result = selectProvider({
      policy,
      providers: [strataProvider, cloudFallback],
      phase: 'chat',
      mode: 'autopilot',
      routingOverride: 'strata-beeline::qwen4-35b-a3b',
      unavailableProviderReasons: new Map([['strata-beeline', 'strata_runner_offline']]),
      now,
    });
    // Pinned turn falls through the configured fallback chain.
    expect(result.selected?.id).toBe('cloud-fallback');
    expect(result.usedFallbackProvider).toBe(true);
    expect(result.skipped).toContainEqual(
      expect.objectContaining({
        providerId: 'strata-beeline',
        reason: 'strata_runner_offline',
      }),
    );
  });
});

describe('selectProvider runner harness availability filtering', () => {
  const now = new Date('2026-07-15T14:00:00Z');

  it('skips providers whose harness no eligible runner supports and spills within the tier', () => {
    const providers = buildStandardProviders();
    const selection = selectProvider({
      policy: clonePolicy(),
      providers,
      mode: 'autopilot',
      phase: 'chat',
      availableHarnesses: new Set(['claude']),
      now,
    });
    expect(selection.selected?.id).toBe('spence-qwen');
    expect(selection.skipped).toContainEqual(
      expect.objectContaining({ providerId: 'copilot', reason: 'runner_missing_harness' }),
    );
  });

  it('leaves pinned overrides unfiltered so pins surface a clear runner-constraint error', () => {
    const providers = buildStandardProviders();
    const selection = selectProvider({
      policy: clonePolicy(),
      providers,
      mode: 'autopilot',
      phase: 'chat',
      routingOverride: 'copilot',
      availableHarnesses: new Set(['claude']),
      now,
    });
    expect(selection.pinnedProvider).toBe(true);
    expect(selection.selected?.id).toBe('copilot');
  });

  it('does not filter when availableHarnesses is null (legacy runners report no capabilities)', () => {
    const providers = buildStandardProviders();
    const unconstrained = selectProvider({
      policy: clonePolicy(),
      providers,
      mode: 'autopilot',
      phase: 'chat',
      availableHarnesses: null,
      now,
    });
    expect(unconstrained.selected?.id).toBe('copilot');
    expect(
      unconstrained.skipped.filter((s) => s.reason === 'runner_missing_harness'),
    ).toHaveLength(0);
  });
});
