import {
  formatProviderModelOverride,
  parseRoutingOverride,
} from '@agentmesh/shared';
import type {
  HarnessType,
  RoutingTier,
  RoutingTierTarget,
  SessionMode,
  SessionPhase,
} from '@agentmesh/shared';
import type { RoutingPolicyConfig, RoutingPolicyStore } from './policy-store.js';
import type { ProviderAccountDto, ProviderAccountStore } from './provider-store.js';
import { evaluateQuotaStatus, isProviderInCooldown, classifyProviderFailure } from './quota-health.js';
import { isWithinScheduleWindow } from './schedule.js';
import type { ProviderUsageStats, UsageLedgerStore } from './usage-store.js';

export interface SkippedProvider {
  providerId: string;
  modelId?: string;
  reason: string;
}

export interface SelectProviderInput {
  policy: RoutingPolicyConfig;
  providers: ProviderAccountDto[];
  phase: SessionPhase;
  mode?: SessionMode;
  routingOverride?: string | null;
  excludeProviderIds?: string[];
  excludeTargets?: string[];
  dailyUsageMap?: Map<string, ProviderUsageStats> | Record<string, ProviderUsageStats>;
  /** Live active-turn counts per provider (from `ProviderConcurrencyLimiter`). */
  activeConcurrencyMap?: Map<string, number> | Record<string, number>;
  /** Providers backed by a Strata runner with auto-start enabled (bypasses unreachable cooldown). */
  autoStartableProviderIds?: ReadonlySet<string>;
  /**
   * Providers whose backing resource (e.g. a Strata instance) cannot serve
   * inference right now, mapped to an explicit skip reason. Skipped at
   * hard-eligibility time so the turn fails over cleanly instead of triggering
   * 502 preflight cooldown loops. Providers recover automatically when their
   * backing resource becomes available again (no persistent disable).
   */
  unavailableProviderReasons?: ReadonlyMap<string, string>;
  /**
   * Harnesses actually supported by the runners matching the dispatch labels.
   * Tier-routed (`auto`) selection skips providers whose `harnessType` is
   * absent from this set (`runner_missing_harness`). `null`/omitted means
   * unconstrained (no matching runner or unknown capabilities). Explicit
   * pinned overrides are never filtered so pins surface a clear
   * runner-constraint error instead.
   */
  availableHarnesses?: ReadonlySet<HarnessType> | null;
  now?: Date;
}

export interface AtCapacityCandidate {
  provider: ProviderAccountDto;
  modelId: string;
  tier: RoutingTier;
}

export interface SelectProviderResult {
  selected: ProviderAccountDto | null;
  modelId: string;
  tier: RoutingTier;
  requestedTier: RoutingTier;
  usedCrossTierFallback?: boolean;
  usedSoftCapFallback?: boolean;
  usedFallbackProvider?: boolean;
  fallbackFromProviderId?: string;
  fallbackReason?: string;
  pinnedProvider?: boolean;
  /** Pinned selection that passed eligibility but is at its concurrency cap. */
  atCapacity?: boolean;
  /** Hard-eligible providers that are all at their concurrency cap (tier routing). */
  atCapacityCandidates?: AtCapacityCandidate[];
  skipped: SkippedProvider[];
}

const CROSS_TIER_ORDER: Record<RoutingTier, readonly RoutingTier[]> = {
  high: ['high', 'medium', 'low'],
  medium: ['medium', 'low', 'high'],
  low: ['low', 'medium', 'high'],
};

function getUsageForProvider(
  dailyUsageMap: SelectProviderInput['dailyUsageMap'],
  providerId: string,
): ProviderUsageStats | undefined {
  if (!dailyUsageMap) return undefined;
  if (dailyUsageMap instanceof Map) {
    return dailyUsageMap.get(providerId);
  }
  return dailyUsageMap[providerId];
}

function getActiveConcurrency(
  activeConcurrencyMap: SelectProviderInput['activeConcurrencyMap'],
  providerId: string,
): number {
  if (!activeConcurrencyMap) return 0;
  if (activeConcurrencyMap instanceof Map) {
    return activeConcurrencyMap.get(providerId) ?? 0;
  }
  return activeConcurrencyMap[providerId] ?? 0;
}

/**
 * Returns a skip reason when the provider has a `maxConcurrentTurns` cap and
 * all slots are busy; `null` when unlimited or capacity is available.
 */
function concurrencyCapacityReason(
  provider: ProviderAccountDto,
  activeConcurrencyMap: SelectProviderInput['activeConcurrencyMap'],
): string | null {
  if (provider.maxConcurrentTurns == null) return null;
  const active = getActiveConcurrency(activeConcurrencyMap, provider.id);
  if (active >= provider.maxConcurrentTurns) {
    return `at_concurrency_capacity (${active}/${provider.maxConcurrentTurns})`;
  }
  return null;
}

function findProviderByRef(
  providers: ProviderAccountDto[],
  ref: string,
): ProviderAccountDto | undefined {
  const exact = providers.find((p) => p.id === ref);
  if (exact) return exact;
  const lower = ref.toLowerCase();
  return providers.find((p) => p.name.toLowerCase() === lower);
}

export function resolveModeDefaultTier(
  policy: RoutingPolicyConfig,
  mode: SessionMode | undefined,
  phase: SessionPhase,
): RoutingTier {
  // The PR Review phase is an explicit dedicated tier, so it wins over the
  // session's plan/chat mode default.
  if (phase === 'pr_review') {
    return policy.modeDefaults.prReview;
  }
  if (mode === 'grill_me' || phase === 'grill_me' || phase === 'triage') {
    return policy.modeDefaults.plan;
  }
  return policy.modeDefaults.chat;
}

function checkHardEligibility(
  provider: ProviderAccountDto,
  effectiveModelId: string,
  excludedProviders: Set<string>,
  excludedTargets: Set<string>,
  policy: RoutingPolicyConfig,
  now: Date,
  autoStartableProviderIds?: ReadonlySet<string>,
  unavailableProviderReasons?: ReadonlyMap<string, string>,
): string | null {
  if (excludedProviders.has(provider.id)) {
    return 'excluded_from_attempt';
  }
  if (excludedTargets.has(formatProviderModelOverride(provider.id, effectiveModelId))) {
    return 'excluded_from_attempt';
  }
  if (!provider.enabled || provider.healthState === 'disabled') {
    return 'disabled';
  }
  const unavailableReason = unavailableProviderReasons?.get(provider.id);
  if (unavailableReason) {
    return unavailableReason;
  }
  if (isProviderInCooldown(provider, now)) {
    const canBypassForAutoStart =
      Boolean(autoStartableProviderIds?.has(provider.id)) &&
      classifyProviderFailure({ errorMessage: provider.lastError }) !== 'rate_limit';
    if (!canBypassForAutoStart) {
      return `cooldown_until_${provider.cooldownUntil}`;
    }
  }
  const scheduleResult = isWithinScheduleWindow(
    provider.scheduleJson,
    now,
    policy.workHoursOverride,
  );
  if (!scheduleResult.eligible) {
    return `outside_schedule_window: ${scheduleResult.reason}`;
  }
  return null;
}

interface ResolvedTargetCandidate {
  provider: ProviderAccountDto;
  modelId: string;
  tier: RoutingTier;
}

/**
 * Simplified 3-tier `(Provider + Model)` router.
 *
 * - Maps Plan vs Chat/Build mode to `high | medium | low` via `policy.modeDefaults`
 * - Respects explicit `routingOverride`: tier (`high | medium | low`, or legacy equivalents)
 *   or pinned target (`providerId` or `providerId::modelId`)
 * - Evaluates ordered `{ providerId, modelId? }` pairs inside the requested tier
 * - Optionally falls back across adjacent tiers when `policy.failoverConfig.allowCrossTierFallback` is enabled
 * - Falls back to configured providers in order when no tier has any configured target yet
 */
export function selectProvider(input: SelectProviderInput): SelectProviderResult {
  const now = input.now ?? new Date();
  const excludedProviders = new Set(input.excludeProviderIds ?? []);
  const excludedTargets = new Set(input.excludeTargets ?? []);
  const skipped: SkippedProvider[] = [];
  const modeDefaultTier = resolveModeDefaultTier(input.policy, input.mode, input.phase);
  const parsedOverride = parseRoutingOverride(input.routingOverride);

  const softCappedFallbacks: Array<{
    candidate: ResolvedTargetCandidate;
    reason: string;
  }> = [];
  const atCapacityCandidates: AtCapacityCandidate[] = [];
  const seenTargetKeys = new Set<string>();

  const resolveFallbackChain = (
    rootProvider: ProviderAccountDto,
    rootBlockReason: string,
    tier: RoutingTier,
    pinnedProvider: boolean,
  ): SelectProviderResult | null => {
    if (!rootProvider.fallbackProviderId) {
      return null;
    }
    const maxHops = Math.min(
      10,
      Math.max(0, input.policy.failoverConfig.maxFailoverHops ?? 3),
    );
    const visited = new Set<string>([rootProvider.id]);
    let cursorId: string | null = rootProvider.fallbackProviderId;
    let hops = 0;

    while (cursorId && hops < maxHops) {
      hops += 1;
      if (visited.has(cursorId)) {
        skipped.push({
          providerId: cursorId,
          reason: 'fallback_cycle_detected',
        });
        break;
      }
      visited.add(cursorId);

      const fb = findProviderByRef(input.providers, cursorId);
      if (!fb) {
        skipped.push({
          providerId: cursorId,
          reason: 'fallback_provider_not_found',
        });
        break;
      }

      const fbModelId = fb.modelId.trim();
      const fbTargetKey = formatProviderModelOverride(fb.id, fbModelId);
      if (!pinnedProvider) {
        seenTargetKeys.add(fbTargetKey);
      }

      const fbBlockReason = checkHardEligibility(
        fb,
        fbModelId,
        excludedProviders,
        excludedTargets,
        input.policy,
        now,
        input.autoStartableProviderIds,
        input.unavailableProviderReasons,
      );
      if (fbBlockReason) {
        skipped.push({
          providerId: fb.id,
          ...(fbModelId ? { modelId: fbModelId } : {}),
          reason: fbBlockReason,
        });
        cursorId = fb.fallbackProviderId ?? null;
        continue;
      }

      const fbCapacityReason = concurrencyCapacityReason(fb, input.activeConcurrencyMap);
      if (fbCapacityReason) {
        if (pinnedProvider) {
          skipped.push({
            providerId: fb.id,
            ...(fbModelId ? { modelId: fbModelId } : {}),
            reason: fbCapacityReason,
          });
          return {
            selected: fb,
            modelId: fbModelId,
            tier,
            requestedTier: tier,
            pinnedProvider: true,
            atCapacity: true,
            usedFallbackProvider: true,
            fallbackFromProviderId: rootProvider.id,
            fallbackReason: rootBlockReason,
            skipped,
          };
        }
        atCapacityCandidates.push({ provider: fb, modelId: fbModelId, tier });
        skipped.push({
          providerId: fb.id,
          ...(fbModelId ? { modelId: fbModelId } : {}),
          reason: fbCapacityReason,
        });
        cursorId = fb.fallbackProviderId ?? null;
        continue;
      }

      if (!pinnedProvider) {
        const fbUsage = getUsageForProvider(input.dailyUsageMap, fb.id);
        const fbQuota = evaluateQuotaStatus(fb, fbUsage);
        if (fbQuota.softCapped) {
          softCappedFallbacks.push({
            candidate: { provider: fb, modelId: fbModelId, tier },
            reason: `soft_cap_exceeded: ${fbQuota.reason ?? 'quota soft cap reached'}`,
          });
          cursorId = fb.fallbackProviderId ?? null;
          continue;
        }
      }

      return {
        selected: fb,
        modelId: fbModelId,
        tier,
        requestedTier: pinnedProvider ? tier : modeDefaultTier,
        ...(pinnedProvider
          ? { pinnedProvider: true }
          : { usedCrossTierFallback: tier !== (parsedOverride.kind === 'tier' ? parsedOverride.tier : modeDefaultTier) }),
        usedFallbackProvider: true,
        fallbackFromProviderId: rootProvider.id,
        fallbackReason: rootBlockReason,
        skipped,
      };
    }

    return null;
  };

  // 1. Explicit pinned provider(::model) override
  if (parsedOverride.kind === 'target') {
    const explicitProvider = findProviderByRef(input.providers, parsedOverride.providerId);
    if (explicitProvider) {
      const effectiveModelId = (parsedOverride.modelId ?? explicitProvider.modelId).trim();
      const hardBlockReason = checkHardEligibility(
        explicitProvider,
        effectiveModelId,
        excludedProviders,
        excludedTargets,
        input.policy,
        now,
        input.autoStartableProviderIds,
        input.unavailableProviderReasons,
      );
      if (!hardBlockReason) {
        // Pinned turns queue at the pinned provider instead of failing with
        // `provider_unavailable` when it is merely at its concurrency cap.
        const capacityReason = concurrencyCapacityReason(
          explicitProvider,
          input.activeConcurrencyMap,
        );
        if (capacityReason) {
          skipped.push({
            providerId: explicitProvider.id,
            ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
            reason: capacityReason,
          });
          return {
            selected: explicitProvider,
            modelId: effectiveModelId,
            tier: modeDefaultTier,
            requestedTier: modeDefaultTier,
            pinnedProvider: true,
            atCapacity: true,
            skipped,
          };
        }
        return {
          selected: explicitProvider,
          modelId: effectiveModelId,
          tier: modeDefaultTier,
          requestedTier: modeDefaultTier,
          pinnedProvider: true,
          skipped,
        };
      }
      skipped.push({
        providerId: explicitProvider.id,
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        reason: hardBlockReason,
      });

      const fallbackResult = resolveFallbackChain(
        explicitProvider,
        hardBlockReason,
        modeDefaultTier,
        true,
      );
      if (fallbackResult) {
        return fallbackResult;
      }
    } else {
      skipped.push({
        providerId: parsedOverride.providerId,
        ...(parsedOverride.modelId ? { modelId: parsedOverride.modelId } : {}),
        reason: 'override_provider_not_found',
      });
    }

    return {
      selected: null,
      modelId: '',
      tier: modeDefaultTier,
      requestedTier: modeDefaultTier,
      pinnedProvider: true,
      skipped,
    };
  }

  const requestedTier: RoutingTier =
    parsedOverride.kind === 'tier' ? parsedOverride.tier : modeDefaultTier;

  const tiersToSearch: readonly RoutingTier[] = input.policy.failoverConfig.allowCrossTierFallback
    ? CROSS_TIER_ORDER[requestedTier]
    : [requestedTier];

  // Check if the policy has ANY valid targets configured across the searched tiers
  const hasAnyValidPolicyTarget = (['high', 'medium', 'low'] as const).some((t) =>
    (input.policy.tiers[t] ?? []).some((target) => Boolean(findProviderByRef(input.providers, target.providerId))),
  );

  const evaluateTarget = (
    target: RoutingTierTarget,
    tier: RoutingTier,
  ): SelectProviderResult | null => {
    const provider = findProviderByRef(input.providers, target.providerId);
    if (!provider) {
      return null;
    }

    const effectiveModelId = (target.modelId ?? provider.modelId).trim();
    const targetKey = formatProviderModelOverride(provider.id, effectiveModelId);
    if (seenTargetKeys.has(targetKey)) {
      return null;
    }
    seenTargetKeys.add(targetKey);

    // Skip providers whose harness no eligible runner can execute, so routing
    // spills to a runnable provider instead of failing at dispatch time with
    // `missing_harness` (and wrongly penalizing the provider's health).
    if (input.availableHarnesses && !input.availableHarnesses.has(provider.harnessType)) {
      skipped.push({
        providerId: provider.id,
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        reason: 'runner_missing_harness',
      });
      return null;
    }

    const hardBlockReason = checkHardEligibility(
      provider,
      effectiveModelId,
      excludedProviders,
      excludedTargets,
      input.policy,
      now,
      input.autoStartableProviderIds,
      input.unavailableProviderReasons,
    );
    if (hardBlockReason) {
      skipped.push({
        providerId: provider.id,
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        reason: hardBlockReason,
      });
      const fallbackResult = resolveFallbackChain(
        provider,
        hardBlockReason,
        tier,
        false,
      );
      if (fallbackResult) {
        return {
          ...fallbackResult,
          requestedTier,
        };
      }
      return null;
    }

    // At-capacity providers are skipped so routing spills over to the next
    // eligible provider in the tier (and across tiers when cross-tier fallback
    // is enabled). They are recorded for FIFO queueing when all are full.
    const capacityReason = concurrencyCapacityReason(provider, input.activeConcurrencyMap);
    if (capacityReason) {
      atCapacityCandidates.push({ provider, modelId: effectiveModelId, tier });
      skipped.push({
        providerId: provider.id,
        ...(effectiveModelId ? { modelId: effectiveModelId } : {}),
        reason: capacityReason,
      });
      return null;
    }

    const usage = getUsageForProvider(input.dailyUsageMap, provider.id);
    const quota = evaluateQuotaStatus(provider, usage);
    if (quota.softCapped) {
      softCappedFallbacks.push({
        candidate: { provider, modelId: effectiveModelId, tier },
        reason: `soft_cap_exceeded: ${quota.reason ?? 'quota soft cap reached'}`,
      });
      return null;
    }

    for (const sc of softCappedFallbacks) {
      skipped.push({
        providerId: sc.candidate.provider.id,
        ...(sc.candidate.modelId ? { modelId: sc.candidate.modelId } : {}),
        reason: sc.reason,
      });
    }

    return {
      selected: provider,
      modelId: effectiveModelId,
      tier,
      requestedTier,
      usedCrossTierFallback: tier !== requestedTier,
      skipped,
    };
  };

  if (hasAnyValidPolicyTarget) {
    for (const tier of tiersToSearch) {
      const tierTargets = input.policy.tiers[tier] ?? [];
      for (const target of tierTargets) {
        const result = evaluateTarget(target, tier);
        if (result) {
          return result;
        }
      }
    }
  } else if (input.providers.length > 0) {
    // Fresh install / unconfigured tiers: fall back gracefully to configured providers in order
    for (const provider of input.providers) {
      const result = evaluateTarget({ providerId: provider.id }, requestedTier);
      if (result) {
        return result;
      }
    }
  }

  if (softCappedFallbacks.length > 0) {
    const chosen = softCappedFallbacks[0]!;
    return {
      selected: chosen.candidate.provider,
      modelId: chosen.candidate.modelId,
      tier: chosen.candidate.tier,
      requestedTier,
      usedCrossTierFallback: chosen.candidate.tier !== requestedTier,
      usedSoftCapFallback: true,
      skipped,
    };
  }

  return {
    selected: null,
    modelId: '',
    tier: requestedTier,
    requestedTier,
    ...(atCapacityCandidates.length > 0 ? { atCapacityCandidates } : {}),
    skipped,
  };
}

export class ModelRouter {
  constructor(
    private readonly providerStore: ProviderAccountStore,
    private readonly policyStore: RoutingPolicyStore,
    private readonly usageStore: UsageLedgerStore,
  ) {}

  async selectForTurn(options: {
    phase: SessionPhase;
    mode?: SessionMode;
    routingOverride?: string | null;
    excludeProviderIds?: string[];
    excludeTargets?: string[];
    activeConcurrencyMap?: Map<string, number> | Record<string, number>;
    now?: Date;
  }): Promise<SelectProviderResult> {
    const now = options.now ?? new Date();
    const [policy, providers, dailyUsageMap] = await Promise.all([
      this.policyStore.getDefault(),
      this.providerStore.list(),
      this.usageStore.getProviderRollingUsage(now),
    ]);

    return selectProvider({
      policy,
      providers,
      phase: options.phase,
      mode: options.mode,
      routingOverride: options.routingOverride,
      excludeProviderIds: options.excludeProviderIds,
      excludeTargets: options.excludeTargets,
      dailyUsageMap,
      activeConcurrencyMap: options.activeConcurrencyMap,
      now,
    });
  }
}
