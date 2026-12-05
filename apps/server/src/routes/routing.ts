import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  pruneRoutingPolicyConfig,
  UpdateRoutingPolicyBodySchema,
  WorkHoursOverrideSchema,
} from '../routing/policy-store.js';
import type { RoutingPolicyStore } from '../routing/policy-store.js';
import type { ProviderAccountStore } from '../routing/provider-store.js';
import type { UsageLedgerStore } from '../routing/usage-store.js';

const WorkHoursToggleBodySchema = z
  .object({
    override: WorkHoursOverrideSchema.optional(),
    workHoursOverride: WorkHoursOverrideSchema.optional(),
  })
  .refine((val) => val.override !== undefined || val.workHoursOverride !== undefined, {
    message: 'Must provide override or workHoursOverride ("auto" | "force_on" | "force_off")',
  });

const UsageQuerySchema = z.object({
  since: z.string().datetime().optional(),
  until: z.string().datetime().optional(),
  providerId: z.string().min(1).optional(),
  days: z.coerce.number().int().min(1).max(365).optional(),
});

export interface RoutingRoutesDeps {
  policyStore: RoutingPolicyStore;
  providerStore?: ProviderAccountStore;
  usageStore: UsageLedgerStore;
  now?: () => Date;
}

export function registerRoutingRoutes(app: FastifyInstance, deps: RoutingRoutesDeps): void {
  const getNow = deps.now ?? (() => new Date());

  app.get('/api/routing/policy', async () => {
    const policy = await deps.policyStore.getDefault();
    if (deps.providerStore) {
      const providers = await deps.providerStore.list();
      const validIds = new Set(providers.map((p) => p.id));
      return { policy: pruneRoutingPolicyConfig(policy, validIds) };
    }
    return { policy };
  });

  app.put('/api/routing/policy', async (request) => {
    const parsed = UpdateRoutingPolicyBodySchema.parse(request.body);
    const policy = await deps.policyStore.updateDefault(parsed);
    if (deps.providerStore) {
      const providers = await deps.providerStore.list();
      const validIds = new Set(providers.map((p) => p.id));
      return { policy: pruneRoutingPolicyConfig(policy, validIds) };
    }
    return { policy };
  });

  app.post('/api/routing/work-hours', async (request) => {
    const parsed = WorkHoursToggleBodySchema.parse(request.body);
    const override = parsed.override ?? parsed.workHoursOverride!;
    const policy = await deps.policyStore.setWorkHoursOverride(override);
    return {
      workHoursOverride: policy.workHoursOverride,
      policy,
    };
  });

  app.get('/api/routing/usage', async (request) => {
    const query = UsageQuerySchema.parse(request.query ?? {});
    const now = getNow();
    const since = query.since
      ? new Date(query.since)
      : query.days
        ? new Date(now.getTime() - query.days * 24 * 60 * 60 * 1000)
        : undefined;
    const until = query.until ? new Date(query.until) : undefined;

    const rollup = await deps.usageStore.getRollup({
      since,
      until,
      providerId: query.providerId,
    });
    return { usage: rollup };
  });
}
