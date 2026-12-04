import { RoutingTierSchema } from '@agentmesh/shared';
import type { RoutingTier, SessionPhase } from '@agentmesh/shared';
import type { RoutingPolicyConfig, RoutingPolicyStore } from './policy-store.js';
import type { ProviderAccountDto, ProviderAccountStore } from './provider-store.js';
import { evaluateQuotaStatus, isProviderInCooldown } from './quota-health.js';
import { isWithinScheduleWindow } from './schedule.js';
import type { ProviderUsageStats, UsageLedgerStore } from './usage-store.js';

export interface SkippedProvider {
  providerId: string;
  reason: string;
}

export interface SelectProviderInput {
  policy: RoutingPolicyConfig;
  providers: ProviderAccountDto[];
  phase: SessionPhase;
  routingOverride?: string | null;
  excludeProviderIds?: string[];
  consecutiveFailures?: number;
  dailyUsageMap?: Map<string, ProviderUsageStats> | Record<string, ProviderUsageStats>;
  now?: Date;
}

export interface SelectProviderResult {
  selected: ProviderAccountDto | null;
  tier: RoutingTier;
  escalated: boolean;
  skipped: SkippedProvider[];
  usedSoftCapFallback?: boolean;
  pinnedProvider?: boolean;
}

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

function isRoutingTier(value: string): value is RoutingTier {
  return RoutingTierSchema.safeParse(value).success;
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

function checkHardEligibility(
  provider: ProviderAccountDto,
  excluded: Set<string>,
  policy: RoutingPolicyConfig,
  now: Date,
): string | null {
  if (excluded.has(provider.id)) {
    return 'excluded_from_attempt';
  }
  if (!provider.enabled || provider.healthState === 'disabled') {
    return 'disabled';
  }
  if (isProviderInCooldown(provider, now)) {
    return `cooldown_until_${provider.cooldownUntil}`;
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

/**
 * Pure phase-aware model router.
 *
 * - Maps phase -> tier using `policy.phaseMap`
 * - Respects explicit `routingOverride` (either a `RoutingTier` or a specific provider ID)
 * - Auto-escalates to `heavy` (or configured `escalateToTier`) when `consecutiveFailures >= threshold`
 *   on a non-heavy tier (unless overridden explicitly)
 * - Filters out excluded, disabled, cooling-down, out-of-schedule-window, and soft-capped providers
 * - Gracefully falls back to soft-capped providers if all otherwise-eligible candidates are soft-capped
 */
export function selectProvider(input: SelectProviderInput): SelectProviderResult {
  const now = input.now ?? new Date();
  const excluded = new Set(input.excludeProviderIds ?? []);
  const skipped: SkippedProvider[] = [];
  const baseTier: RoutingTier = input.policy.phaseMap[input.phase] ?? 'workhorse';

  const override = input.routingOverride?.trim() || null;
  let effectiveTier: RoutingTier = baseTier;
  let escalated = false;

  // 1. Explicit routing override
  if (override) {
    if (isRoutingTier(override)) {
      effectiveTier = override;
    } else {
      const explicitProvider = findProviderByRef(input.providers, override);
      if (explicitProvider) {
        const hardBlockReason = checkHardEligibility(explicitProvider, excluded, input.policy, now);
        if (!hardBlockReason) {
          // Explicit provider override is respected even if soft-capped
          return {
            selected: explicitProvider,
            tier: effectiveTier,
            escalated: false,
            skipped,
            pinnedProvider: true,
          };
        }
        skipped.push({
          providerId: explicitProvider.id,
          reason: hardBlockReason,
        });
      } else {
        skipped.push({
          providerId: override,
          reason: 'override_provider_not_found',
        });
      }

      // Explicitly pinned provider is unavailable or missing: fail fast without falling
      // back to another provider in the phase tier.
      return {
        selected: null,
        tier: effectiveTier,
        escalated: false,
        skipped,
        pinnedProvider: true,
      };
    }
  } else {
    // 2. Auto-escalation on consecutive failures (when not explicitly overridden)
    const esc = input.policy.escalationConfig;
    const failures = input.consecutiveFailures ?? 0;
    if (
      esc.enabled &&
      effectiveTier !== esc.escalateToTier &&
      failures >= esc.consecutiveFailureThreshold
    ) {
      effectiveTier = esc.escalateToTier;
      escalated = true;
    }
  }

  // 3. Build ordered candidate list for effectiveTier
  const tierRefs = input.policy.tiers[effectiveTier] ?? [];
  const seenIds = new Set<string>();
  const candidates: ProviderAccountDto[] = [];

  for (const ref of tierRefs) {
    const provider = findProviderByRef(input.providers, ref);
    if (provider && !seenIds.has(provider.id)) {
      seenIds.add(provider.id);
      candidates.push(provider);
    }
  }

  // If none of the configured providers match the tier references (e.g. brand-new custom UUIDs),
  // gracefully consider all configured providers in order.
  if (candidates.length === 0 && input.providers.length > 0) {
    for (const provider of input.providers) {
      if (!seenIds.has(provider.id)) {
        seenIds.add(provider.id);
        candidates.push(provider);
      }
    }
  }

  // 4. Evaluate candidates (soft-capped providers are deferred for graceful fallback)
  const softCappedFallbacks: Array<{ provider: ProviderAccountDto; reason: string }> = [];

  for (const provider of candidates) {
    // Skip if already recorded as skipped during explicit override check
    if (skipped.some((s) => s.providerId === provider.id)) {
      continue;
    }

    const hardBlockReason = checkHardEligibility(provider, excluded, input.policy, now);
    if (hardBlockReason) {
      skipped.push({ providerId: provider.id, reason: hardBlockReason });
      continue;
    }

    const usage = getUsageForProvider(input.dailyUsageMap, provider.id);
    const quota = evaluateQuotaStatus(provider, usage);
    if (quota.softCapped) {
      softCappedFallbacks.push({
        provider,
        reason: `soft_cap_exceeded: ${quota.reason ?? 'quota soft cap reached'}`,
      });
      continue;
    }

    // Selected a clean, non-soft-capped provider — record any earlier soft-capped providers as skipped
    for (const sc of softCappedFallbacks) {
      skipped.push({ providerId: sc.provider.id, reason: sc.reason });
    }

    return {
      selected: provider,
      tier: effectiveTier,
      escalated,
      skipped,
    };
  }

  // 5. Graceful fallback: if all otherwise-eligible candidates were soft-capped, pick the first one
  if (softCappedFallbacks.length > 0) {
    const chosen = softCappedFallbacks[0]!;
    return {
      selected: chosen.provider,
      tier: effectiveTier,
      escalated,
      skipped,
      usedSoftCapFallback: true,
    };
  }

  return {
    selected: null,
    tier: effectiveTier,
    escalated,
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
    routingOverride?: string | null;
    excludeProviderIds?: string[];
    consecutiveFailures?: number;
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
      routingOverride: options.routingOverride,
      excludeProviderIds: options.excludeProviderIds,
      consecutiveFailures: options.consecutiveFailures,
      dailyUsageMap,
      now,
    });
  }
}
