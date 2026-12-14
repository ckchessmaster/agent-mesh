import {
  shouldCheckOpenRouterBalance,
  type ProviderQuotaProbeTarget,
  type ProviderQuotaSnapshot,
} from '@agentmesh/shared';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import {
  parseSafeCommandTokens,
  type CliCompanionDto,
  type CliCompanionStore,
} from './companion-store.js';
import type { ProviderAccountDto, ProviderAccountStore } from './provider-store.js';
import type { OpenRouterBalanceInfo } from './quota-health.js';

export interface ProviderQuotaServiceOptions {
  cacheTtlMs?: number;
  runnerTimeoutMs?: number;
}

interface CacheEntry {
  snapshot: ProviderQuotaSnapshot | null;
  fetchedAtMs: number;
}

const DEFAULT_CACHE_TTL_MS = 60_000;
const DEFAULT_RUNNER_TIMEOUT_MS = 6_000;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function clampPct(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

export function openRouterBalanceToQuotaSnapshot(
  providerId: string,
  balance: OpenRouterBalanceInfo,
): ProviderQuotaSnapshot {
  const hasLimit = typeof balance.limitUsd === 'number' && balance.limitUsd > 0;
  const remainingUsd =
    typeof balance.remainingUsd === 'number'
      ? Math.max(0, round2(balance.remainingUsd))
      : null;
  const remainingPct =
    hasLimit && remainingUsd !== null && balance.limitUsd
      ? clampPct((remainingUsd / balance.limitUsd) * 100)
      : undefined;

  const usedUsd =
    typeof balance.usageUsd === 'number' ? round2(balance.usageUsd) : undefined;

  return {
    providerId,
    source: 'openrouter',
    supported: true,
    plan: balance.isFreeTier ? 'Free tier' : 'Pay-as-you-go',
    windows: [
      {
        id: 'credits',
        label: hasLimit ? 'Credits' : 'Spend',
        ...(remainingPct !== undefined ? { remainingPct } : {}),
        ...(usedUsd !== undefined ? { used: usedUsd } : {}),
        ...(remainingUsd !== null ? { remaining: remainingUsd } : {}),
        ...(hasLimit && balance.limitUsd !== null ? { limit: round2(balance.limitUsd) } : {}),
        unit: 'usd',
        unlimited: !hasLimit,
        resetsAt: null,
      },
    ],
    checkedAt: balance.checkedAt,
    error: balance.error ?? null,
  };
}

export function manualQuotaToSnapshot(
  provider: ProviderAccountDto,
  now: Date,
): ProviderQuotaSnapshot | null {
  const pct = provider.quotaConfigJson?.manualRemainingPct;
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return null;

  return {
    providerId: provider.id,
    source: 'manual',
    supported: true,
    windows: [
      {
        id: 'manual',
        label: 'Remaining',
        remainingPct: clampPct(pct),
        unit: 'percent',
        unlimited: false,
        resetsAt: null,
      },
    ],
    checkedAt: now.toISOString(),
  };
}

export class ProviderQuotaService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlightRefreshes = new Set<string>();
  private readonly cacheTtlMs: number;
  private readonly runnerTimeoutMs: number;

  constructor(options: ProviderQuotaServiceOptions = {}) {
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.runnerTimeoutMs = options.runnerTimeoutMs ?? DEFAULT_RUNNER_TIMEOUT_MS;
  }

  clearCache(providerId?: string): void {
    if (providerId) {
      this.cache.delete(providerId);
      this.inFlightRefreshes.delete(providerId);
    } else {
      this.cache.clear();
      this.inFlightRefreshes.clear();
    }
  }

  async resolveQuotas(params: {
    providers: ProviderAccountDto[];
    openRouterBalances: Map<string, OpenRouterBalanceInfo | null>;
    providerStore: ProviderAccountStore;
    companionStore?: CliCompanionStore;
    runnerHub?: RunnerDispatcher;
    now?: Date;
    forceRefresh?: boolean;
  }): Promise<Map<string, ProviderQuotaSnapshot | null>> {
    const now = params.now ?? new Date();
    const nowMs = now.getTime();
    const forceRefresh = params.forceRefresh ?? false;
    const results = new Map<string, ProviderQuotaSnapshot | null>();
    const runnerTargets: ProviderQuotaProbeTarget[] = [];
    const backgroundTargets: ProviderQuotaProbeTarget[] = [];

    const companionById = new Map<string, CliCompanionDto>();
    const companionByBinary = new Map<string, CliCompanionDto>();
    if (params.companionStore) {
      try {
        const companions = await params.companionStore.list();
        for (const c of companions) {
          companionById.set(c.id, c);
          if (c.enabled && !companionByBinary.has(c.binary)) {
            companionByBinary.set(c.binary, c);
          }
        }
      } catch {
        // Ignore companion lookup errors; continue with standard quota resolution
      }
    }

    for (const provider of params.providers) {
      // 1. OpenRouter balance is fetched server-side via OpenRouterBalancePoller
      if (shouldCheckOpenRouterBalance(provider)) {
        const balance = params.openRouterBalances.get(provider.id);
        if (balance) {
          results.set(provider.id, openRouterBalanceToQuotaSnapshot(provider.id, balance));
        } else {
          results.set(provider.id, manualQuotaToSnapshot(provider, now));
        }
        continue;
      }

      const linkedCompanion =
        (provider.companionId ? companionById.get(provider.companionId) : undefined) ??
        (provider.commandPrefix.length > 0
          ? companionByBinary.get(provider.commandPrefix[0]!)
          : undefined);

      const effectiveCommandPrefix =
        provider.commandPrefix.length > 0
          ? provider.commandPrefix
          : linkedCompanion
            ? [linkedCompanion.binary]
            : [];

      const effectiveQuotaCommand =
        parseSafeCommandTokens(provider.quotaConfigJson?.quotaCommand) ??
        parseSafeCommandTokens(linkedCompanion?.quotaCommand) ??
        parseSafeCommandTokens(linkedCompanion?.authCheckCommand);
      const effectiveQuotaRegex =
        provider.quotaConfigJson?.quotaRegex?.trim() ||
        linkedCompanion?.quotaRegex?.trim() ||
        undefined;
      const effectiveQuotaLabel =
        provider.quotaConfigJson?.quotaLabel?.trim() ||
        linkedCompanion?.quotaLabel?.trim() ||
        undefined;
      const effectiveQuotaUnit =
        provider.quotaConfigJson?.quotaUnit ??
        linkedCompanion?.quotaUnit ??
        undefined;

      // 2. Providers with a custom baseUrl (and no explicit quotaCommand) don't expose CLI OAuth quotas
      if (
        provider.baseUrl &&
        provider.baseUrl.trim().length > 0 &&
        !effectiveQuotaCommand
      ) {
        results.set(provider.id, manualQuotaToSnapshot(provider, now));
        continue;
      }

      // 3. Check cache entry (fresh or stale-while-revalidate)
      const cached = !forceRefresh ? this.cache.get(provider.id) : undefined;
      if (cached && nowMs - cached.fetchedAtMs < this.cacheTtlMs) {
        results.set(
          provider.id,
          cached.snapshot ?? manualQuotaToSnapshot(provider, now),
        );
        continue;
      }

      // 4. Build target for batched runner quota probe
      let cliProfile: string | undefined;
      try {
        const creds = await params.providerStore.getDecryptedCredentials(provider.id);
        if (creds?.cliProfile?.trim()) {
          cliProfile = creds.cliProfile.trim();
        }
      } catch {
        // Ignore decryption failures; probe default profile
      }

      const target: ProviderQuotaProbeTarget = {
        providerId: provider.id,
        harness: provider.harnessType,
        ...(cliProfile ? { cliProfile } : {}),
        ...(provider.modelId ? { modelId: provider.modelId } : {}),
        ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
        ...(effectiveCommandPrefix.length > 0 ? { commandPrefix: effectiveCommandPrefix } : {}),
        ...(effectiveQuotaCommand ? { quotaCommand: effectiveQuotaCommand } : {}),
        ...(effectiveQuotaRegex ? { quotaRegex: effectiveQuotaRegex } : {}),
        ...(effectiveQuotaLabel ? { quotaLabel: effectiveQuotaLabel } : {}),
        ...(effectiveQuotaUnit ? { quotaUnit: effectiveQuotaUnit } : {}),
      };

      if (cached && !forceRefresh) {
        // Stale-while-revalidate: serve stale snapshot immediately without blocking HTTP,
        // and refresh asynchronously in the background (deduplicated per provider).
        results.set(
          provider.id,
          cached.snapshot ?? manualQuotaToSnapshot(provider, now),
        );
        if (!this.inFlightRefreshes.has(provider.id)) {
          backgroundTargets.push(target);
        }
        continue;
      }

      runnerTargets.push(target);
    }

    const requestBackgroundQuotas = params.runnerHub?.requestProviderQuotas?.bind(params.runnerHub);
    if (
      backgroundTargets.length > 0 &&
      requestBackgroundQuotas &&
      params.runnerHub?.hasOnlineRunner()
    ) {
      for (const target of backgroundTargets) {
        this.inFlightRefreshes.add(target.providerId);
      }
      const bgNowMs = nowMs;
      void requestBackgroundQuotas({
        targets: backgroundTargets,
        timeoutMs: this.runnerTimeoutMs,
      })
        .then((response) => {
          const byProviderId = new Map<string, ProviderQuotaSnapshot>();
          for (const snapshot of response.snapshots) {
            if (snapshot.providerId) {
              byProviderId.set(snapshot.providerId, snapshot);
            }
          }
          for (const target of backgroundTargets) {
            const snap = byProviderId.get(target.providerId);
            const normalized = snap && snap.supported ? snap : null;
            this.cache.set(target.providerId, {
              snapshot: normalized,
              fetchedAtMs: bgNowMs,
            });
          }
        })
        .catch(() => {
          // Keep existing stale cache entry on background refresh failure
        })
        .finally(() => {
          for (const target of backgroundTargets) {
            this.inFlightRefreshes.delete(target.providerId);
          }
        });
    }

    if (
      runnerTargets.length > 0 &&
      params.runnerHub?.requestProviderQuotas &&
      params.runnerHub.hasOnlineRunner()
    ) {
      try {
        const response = await params.runnerHub.requestProviderQuotas({
          targets: runnerTargets,
          timeoutMs: this.runnerTimeoutMs,
        });

        const byProviderId = new Map<string, ProviderQuotaSnapshot>();
        for (const snapshot of response.snapshots) {
          if (snapshot.providerId) {
            byProviderId.set(snapshot.providerId, snapshot);
          }
        }

        for (const target of runnerTargets) {
          const snap = byProviderId.get(target.providerId);
          const normalized = snap && snap.supported ? snap : null;
          this.cache.set(target.providerId, {
            snapshot: normalized,
            fetchedAtMs: nowMs,
          });
          const provider = params.providers.find((p) => p.id === target.providerId);
          results.set(
            target.providerId,
            normalized ?? (provider ? manualQuotaToSnapshot(provider, now) : null),
          );
        }
      } catch {
        // Runner offline or timed out: serve stale cache if available, else manual fallback
        for (const target of runnerTargets) {
          const stale = this.cache.get(target.providerId);
          const provider = params.providers.find((p) => p.id === target.providerId);
          results.set(
            target.providerId,
            stale?.snapshot ?? (provider ? manualQuotaToSnapshot(provider, now) : null),
          );
        }
      }
    } else {
      // No online runner: serve stale cache if available, else manual fallback
      for (const target of runnerTargets) {
        const stale = this.cache.get(target.providerId);
        const provider = params.providers.find((p) => p.id === target.providerId);
        results.set(
          target.providerId,
          stale?.snapshot ?? (provider ? manualQuotaToSnapshot(provider, now) : null),
        );
      }
    }

    return results;
  }
}
