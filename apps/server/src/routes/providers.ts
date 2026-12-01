import type { FastifyInstance } from 'fastify';
import type { RoutingPolicyStore } from '../routing/policy-store.js';
import {
  CreateProviderBodySchema,
  ProviderConflictError,
  UpdateProviderBodySchema,
} from '../routing/provider-store.js';
import type { ProviderAccountStore } from '../routing/provider-store.js';
import {
  evaluateQuotaStatus,
  getEffectiveHealthState,
  isProviderInCooldown,
} from '../routing/quota-health.js';
import type { OpenRouterBalancePoller, QuotaHealthTracker } from '../routing/quota-health.js';
import { isWithinScheduleWindow } from '../routing/schedule.js';
import type { UsageLedgerStore } from '../routing/usage-store.js';

export interface ProviderRoutesDeps {
  providerStore: ProviderAccountStore;
  policyStore: RoutingPolicyStore;
  usageStore: UsageLedgerStore;
  quotaHealth: QuotaHealthTracker;
  openRouterPoller: OpenRouterBalancePoller;
  now?: () => Date;
}

export function registerProviderRoutes(app: FastifyInstance, deps: ProviderRoutesDeps): void {
  const getNow = deps.now ?? (() => new Date());

  app.get('/api/providers', async () => {
    const providers = await deps.providerStore.list();
    return { providers };
  });

  app.get('/api/providers/status', async (request) => {
    const now = getNow();
    const query = request.query as { refreshBalance?: string } | undefined;
    const forceRefresh = query?.refreshBalance === 'true' || query?.refreshBalance === '1';

    const [providers, policy, usageMap] = await Promise.all([
      deps.providerStore.list(),
      deps.policyStore.getDefault(),
      deps.usageStore.getProviderRollingUsage(now),
    ]);

    const statuses = await Promise.all(
      providers.map(async (provider) => {
        const usage = usageMap.get(provider.id);
        const schedule = isWithinScheduleWindow(
          provider.scheduleJson,
          now,
          policy.workHoursOverride,
        );
        const quota = evaluateQuotaStatus(provider, usage);
        const effectiveHealth = getEffectiveHealthState(provider, now);
        const inCooldown = isProviderInCooldown(provider, now);
        const openRouterBalance = await deps.openRouterPoller.getAccountBalance(
          provider,
          deps.providerStore,
          { now, forceRefresh },
        );

        const eligible =
          provider.enabled &&
          effectiveHealth !== 'disabled' &&
          !inCooldown &&
          schedule.eligible;

        return {
          provider,
          effectiveHealthState: effectiveHealth,
          inCooldown,
          consecutive503Count: deps.quotaHealth.getConsecutive503Count(provider.id),
          eligible,
          schedule: {
            eligible: schedule.eligible,
            reason: schedule.reason,
            nextChangeAt: schedule.nextChangeAt?.toISOString() ?? null,
          },
          quota,
          usage: usage ?? {
            providerId: provider.id,
            dailyTurns: 0,
            weeklyTurns: 0,
            dailyInputTokens: 0,
            dailyOutputTokens: 0,
            weeklyInputTokens: 0,
            weeklyOutputTokens: 0,
            dailyCostUsd: 0,
            weeklyCostUsd: 0,
            dailyFailovers: 0,
            weeklyFailovers: 0,
          },
          openRouterBalance,
        };
      }),
    );

    return {
      evaluatedAt: now.toISOString(),
      workHoursOverride: policy.workHoursOverride,
      providers: statuses,
    };
  });

  app.get<{ Params: { id: string } }>('/api/providers/:id', async (request, reply) => {
    const provider = await deps.providerStore.getById(request.params.id);
    if (!provider) {
      return reply.code(404).send({ error: 'not_found', message: 'Provider account not found' });
    }
    return { provider };
  });

  app.post('/api/providers', async (request, reply) => {
    const parsed = CreateProviderBodySchema.parse(request.body);
    try {
      const provider = await deps.providerStore.create(parsed);
      return reply.code(201).send({ provider });
    } catch (err) {
      if (err instanceof ProviderConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>('/api/providers/:id', async (request, reply) => {
    const parsed = UpdateProviderBodySchema.parse(request.body);
    const provider = await deps.providerStore.update(request.params.id, parsed);
    if (!provider) {
      return reply.code(404).send({ error: 'not_found', message: 'Provider account not found' });
    }
    if (parsed.credentials !== undefined) {
      deps.openRouterPoller.clearCache(provider.id);
    }
    return { provider };
  });

  app.delete<{ Params: { id: string } }>('/api/providers/:id', async (request, reply) => {
    const deleted = await deps.providerStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'Provider account not found' });
    }
    deps.openRouterPoller.clearCache(request.params.id);
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/providers/:id/reset-health', async (request, reply) => {
    const provider = await deps.quotaHealth.resetHealth(request.params.id);
    if (!provider) {
      return reply.code(404).send({ error: 'not_found', message: 'Provider account not found' });
    }
    return { provider };
  });
}
