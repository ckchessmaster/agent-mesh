import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { selectProvider } from './model-router.js';
import { DEFAULT_ROUTING_POLICY_CONFIG } from './policy-store.js';
import type { RoutingPolicyConfig } from './policy-store.js';
import { InMemoryProviderAccountStore } from './provider-store.js';
import type { ProviderAccountDto } from './provider-store.js';
import {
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
    baseUrl: null,
    hasCredentials: false,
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
    ...overrides,
  };
}

describe('Phase-Aware ModelRouter & QuotaHealthTracker', () => {
  // Wednesday 2026-07-15 10:00 EDT (14:00Z) - inside Copilot working hours
  const workHoursNow = new Date('2026-07-15T14:00:00Z');
  // Wednesday 2026-07-15 19:00 EDT (23:00Z) - outside Copilot working hours
  const afterHoursNow = new Date('2026-07-15T23:00:00Z');

  it('routes phases to the right default tier (heavy, workhorse, local-fast)', () => {
    const providers = buildStandardProviders();
    const policy = clonePolicy();

    const grill = selectProvider({ policy, providers, phase: 'grill_me', now: workHoursNow });
    expect(grill.tier).toBe('heavy');
    expect(grill.selected?.id).toBe('antigravity');
    expect(grill.escalated).toBe(false);

    const triage = selectProvider({ policy, providers, phase: 'triage', now: workHoursNow });
    expect(triage.tier).toBe('heavy');
    expect(triage.selected?.id).toBe('antigravity');

    const impl = selectProvider({ policy, providers, phase: 'implement', now: workHoursNow });
    expect(impl.tier).toBe('workhorse');
    expect(impl.selected?.id).toBe('copilot');

    const ciFix = selectProvider({ policy, providers, phase: 'ci_fix', now: workHoursNow });
    expect(ciFix.tier).toBe('local-fast');
    expect(ciFix.selected?.id).toBe('spence-qwen');

    const chat = selectProvider({ policy, providers, phase: 'chat', now: workHoursNow });
    expect(chat.tier).toBe('local-fast');
    expect(chat.selected?.id).toBe('spence-qwen');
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

  it('auto-escalates to heavy tier after consecutiveFailures >= threshold (default 2)', () => {
    const providers = buildStandardProviders();
    const policy = clonePolicy();

    // 1 failure -> stays on local-fast
    const oneFailure = selectProvider({
      policy,
      providers,
      phase: 'ci_fix',
      consecutiveFailures: 1,
      now: workHoursNow,
    });
    expect(oneFailure.tier).toBe('local-fast');
    expect(oneFailure.escalated).toBe(false);
    expect(oneFailure.selected?.id).toBe('spence-qwen');

    // 2 failures -> auto-escalates to heavy (antigravity)
    const twoFailures = selectProvider({
      policy,
      providers,
      phase: 'ci_fix',
      consecutiveFailures: 2,
      now: workHoursNow,
    });
    expect(twoFailures.tier).toBe('heavy');
    expect(twoFailures.escalated).toBe(true);
    expect(twoFailures.selected?.id).toBe('antigravity');
  });

  it('respects explicit per-session routingOverride (tier or specific providerId)', () => {
    const providers = buildStandardProviders();
    const policy = clonePolicy();

    // Tier override
    const tierOverride = selectProvider({
      policy,
      providers,
      phase: 'chat',
      routingOverride: 'heavy',
      now: workHoursNow,
    });
    expect(tierOverride.tier).toBe('heavy');
    expect(tierOverride.selected?.id).toBe('antigravity');
    expect(tierOverride.escalated).toBe(false);

    // Specific providerId override
    const providerOverride = selectProvider({
      policy,
      providers,
      phase: 'grill_me',
      routingOverride: 'openrouter-deepseek',
      now: workHoursNow,
    });
    expect(providerOverride.selected?.id).toBe('openrouter-deepseek');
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

    // 3. Scoped healthy report (accountId) recovers 503-cooled-down custom provider
    const scopedRecovery = await tracker.applyRunnerHealthReport(
      {
        accountId: spenceCodex.id,
        harness: 'codex',
        baseUrl: spenceCodex.baseUrl!,
        healthState: 'healthy',
        httpStatus: 200,
        detail: 'Endpoint reachable',
        checkedAt: t0.toISOString(),
      },
      t0,
    );
    expect(scopedRecovery.map((p) => p.id)).toEqual([spenceCodex.id]);
    expect((await store.getById(spenceCodex.id))?.healthState).toBe('healthy');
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
