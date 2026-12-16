import {
  FailoverConfigSchema,
  normalizeRoutingTier,
  RoutingModeDefaultsSchema,
  RoutingTierInputSchema,
  RoutingTierSchema,
} from '@agentmesh/shared';
import type {
  FailoverConfig,
  RoutingModeDefaults,
  RoutingTier,
  RoutingTierTarget,
} from '@agentmesh/shared';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { routingPolicies } from '../db/schema.js';
import type { RoutingPolicyRow, WorkHoursOverride } from '../db/schema.js';

export const WorkHoursOverrideSchema = z.enum(['auto', 'force_on', 'force_off']);

export type RoutingTiersMap = Record<RoutingTier, RoutingTierTarget[]>;

export const RoutingTierTargetInputSchema = z.object({
  providerId: z.string().trim().min(1),
  modelId: z
    .string()
    .trim()
    .optional()
    .transform((val) => (val && val.length > 0 ? val : undefined)),
});

export const RoutingTiersMapSchema = z.object({
  high: z.array(RoutingTierTargetInputSchema).default([]),
  medium: z.array(RoutingTierTargetInputSchema).default([]),
  low: z.array(RoutingTierTargetInputSchema).default([]),
});

export const RoutingModeDefaultsInputSchema = z.object({
  plan: RoutingTierInputSchema.default('high'),
  chat: RoutingTierInputSchema.default('medium'),
  prReview: RoutingTierInputSchema.default('high'),
});

export const FailoverConfigInputSchema = FailoverConfigSchema;

export const UpdateRoutingPolicyBodySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  tiers: RoutingTiersMapSchema.partial().optional(),
  modeDefaults: RoutingModeDefaultsInputSchema.partial().optional(),
  failoverConfig: FailoverConfigInputSchema.partial().optional(),
  workHoursOverride: WorkHoursOverrideSchema.optional(),
});
export type UpdateRoutingPolicyBody = z.infer<typeof UpdateRoutingPolicyBodySchema>;

export interface RoutingPolicyConfig {
  tiers: RoutingTiersMap;
  modeDefaults: RoutingModeDefaults;
  failoverConfig: FailoverConfig;
  workHoursOverride: WorkHoursOverride;
}

export interface RoutingPolicyDto extends RoutingPolicyConfig {
  id: string;
  name: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export const DEFAULT_POLICY_ID = 'default';

export const DEFAULT_ROUTING_POLICY_CONFIG: RoutingPolicyConfig = {
  tiers: {
    high: [],
    medium: [],
    low: [],
  },
  modeDefaults: {
    plan: 'high',
    chat: 'medium',
    prReview: 'high',
  },
  failoverConfig: {
    allowCrossTierFallback: true,
    maxFailoverHops: 3,
  },
  workHoursOverride: 'auto',
};

function dedupeTierTargets(targets: RoutingTierTarget[]): RoutingTierTarget[] {
  const seen = new Set<string>();
  const result: RoutingTierTarget[] = [];
  for (const target of targets) {
    const providerId = target.providerId.trim();
    if (!providerId) continue;
    const modelId = target.modelId?.trim() || undefined;
    const key = `${providerId}::${modelId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(modelId ? { providerId, modelId } : { providerId });
  }
  return result;
}

function parseRawTierTargetList(raw: unknown): RoutingTierTarget[] {
  if (!Array.isArray(raw)) return [];
  const parsed: RoutingTierTarget[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const pid = item.trim();
      if (pid) parsed.push({ providerId: pid });
    } else if (item && typeof item === 'object') {
      const obj = item as { providerId?: unknown; modelId?: unknown };
      const pid = typeof obj.providerId === 'string' ? obj.providerId.trim() : '';
      if (!pid) continue;
      const mid = typeof obj.modelId === 'string' ? obj.modelId.trim() : '';
      parsed.push(mid ? { providerId: pid, modelId: mid } : { providerId: pid });
    }
  }
  return dedupeTierTargets(parsed);
}

export function normalizeRoutingPolicyConfig(raw: {
  tiersJson?: Record<string, unknown>;
  phaseMapJson?: Record<string, unknown>;
  escalationConfigJson?: Record<string, unknown>;
  workHoursOverride?: WorkHoursOverride;
}): RoutingPolicyConfig {
  const tiers: RoutingTiersMap = {
    high: [],
    medium: [],
    low: [],
  };

  if (raw.tiersJson && typeof raw.tiersJson === 'object') {
    const hasCanonical = RoutingTierSchema.options.some((t) =>
      Object.prototype.hasOwnProperty.call(raw.tiersJson, t),
    );
    if (hasCanonical) {
      for (const tier of RoutingTierSchema.options) {
        tiers[tier] = parseRawTierTargetList(raw.tiersJson[tier]);
      }
    } else {
      // Transparent migration from legacy heavy / workhorse / local-fast / budget keys
      tiers.high = parseRawTierTargetList(raw.tiersJson['heavy']);
      tiers.medium = parseRawTierTargetList(raw.tiersJson['workhorse']);
      tiers.low = dedupeTierTargets([
        ...parseRawTierTargetList(raw.tiersJson['local-fast']),
        ...parseRawTierTargetList(raw.tiersJson['budget']),
      ]);
    }
  }

  const modeDefaults: RoutingModeDefaults = { ...DEFAULT_ROUTING_POLICY_CONFIG.modeDefaults };
  if (raw.phaseMapJson && typeof raw.phaseMapJson === 'object') {
    const rawPlan =
      raw.phaseMapJson['plan'] ??
      raw.phaseMapJson['grill_me'] ??
      raw.phaseMapJson['triage'];
    const parsedPlan = typeof rawPlan === 'string' ? normalizeRoutingTier(rawPlan) : null;
    if (parsedPlan) {
      modeDefaults.plan = parsedPlan;
    }

    const rawChat =
      raw.phaseMapJson['chat'] ??
      raw.phaseMapJson['implement'];
    const parsedChat = typeof rawChat === 'string' ? normalizeRoutingTier(rawChat) : null;
    if (parsedChat) {
      modeDefaults.chat = parsedChat;
    }

    // Backfilled for policies saved before the PR Review tier existed.
    const rawPrReview = raw.phaseMapJson['prReview'] ?? raw.phaseMapJson['pr_review'];
    const parsedPrReview =
      typeof rawPrReview === 'string' ? normalizeRoutingTier(rawPrReview) : null;
    if (parsedPrReview) {
      modeDefaults.prReview = parsedPrReview;
    }
  }

  const parsedFailover = FailoverConfigSchema.safeParse(raw.escalationConfigJson ?? {});
  const failoverConfig: FailoverConfig = parsedFailover.success
    ? parsedFailover.data
    : { ...DEFAULT_ROUTING_POLICY_CONFIG.failoverConfig };

  const workHoursOverride: WorkHoursOverride = WorkHoursOverrideSchema.safeParse(
    raw.workHoursOverride,
  ).success
    ? (raw.workHoursOverride as WorkHoursOverride)
    : 'auto';

  return {
    tiers,
    modeDefaults,
    failoverConfig,
    workHoursOverride,
  };
}

export function pruneRoutingPolicyConfig<T extends RoutingPolicyConfig>(
  config: T,
  validProviderIds: ReadonlySet<string>,
): T {
  const tiers: RoutingTiersMap = {
    high: config.tiers.high.filter((t) => validProviderIds.has(t.providerId)),
    medium: config.tiers.medium.filter((t) => validProviderIds.has(t.providerId)),
    low: config.tiers.low.filter((t) => validProviderIds.has(t.providerId)),
  };
  return {
    ...config,
    tiers,
  };
}

function rowToDto(row: RoutingPolicyRow): RoutingPolicyDto {
  const normalized = normalizeRoutingPolicyConfig({
    tiersJson: row.tiersJson,
    phaseMapJson: row.phaseMapJson,
    escalationConfigJson: row.escalationConfigJson,
    workHoursOverride: row.workHoursOverride,
  });

  return {
    id: row.id,
    name: row.name,
    isDefault: row.isDefault,
    ...normalized,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface RoutingPolicyStore {
  getDefault(): Promise<RoutingPolicyDto>;
  updateDefault(input: UpdateRoutingPolicyBody): Promise<RoutingPolicyDto>;
  setWorkHoursOverride(override: WorkHoursOverride): Promise<RoutingPolicyDto>;
  removeProviderReferences(providerId: string): Promise<RoutingPolicyDto>;
  getById(id: string): Promise<RoutingPolicyDto | null>;
}

export class DrizzleRoutingPolicyStore implements RoutingPolicyStore {
  constructor(private readonly db: Database) {}

  async getDefault(): Promise<RoutingPolicyDto> {
    const existing = await this.db
      .select()
      .from(routingPolicies)
      .where(eq(routingPolicies.isDefault, true))
      .limit(1);

    if (existing[0]) {
      return rowToDto(existing[0]);
    }

    const now = new Date();
    const inserted = await this.db
      .insert(routingPolicies)
      .values({
        id: DEFAULT_POLICY_ID,
        name: 'Default Tier Routing Policy',
        isDefault: true,
        tiersJson: DEFAULT_ROUTING_POLICY_CONFIG.tiers,
        phaseMapJson: DEFAULT_ROUTING_POLICY_CONFIG.modeDefaults,
        escalationConfigJson: DEFAULT_ROUTING_POLICY_CONFIG.failoverConfig,
        workHoursOverride: DEFAULT_ROUTING_POLICY_CONFIG.workHoursOverride,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning();

    if (inserted[0]) {
      return rowToDto(inserted[0]);
    }

    const retry = await this.db
      .select()
      .from(routingPolicies)
      .where(eq(routingPolicies.id, DEFAULT_POLICY_ID))
      .limit(1);
    if (!retry[0]) {
      throw new Error('Failed to bootstrap default routing policy');
    }
    return rowToDto(retry[0]);
  }

  async updateDefault(input: UpdateRoutingPolicyBody): Promise<RoutingPolicyDto> {
    const current = await this.getDefault();
    const nextTiers: RoutingTiersMap = {
      high: dedupeTierTargets(input.tiers?.high ?? current.tiers.high),
      medium: dedupeTierTargets(input.tiers?.medium ?? current.tiers.medium),
      low: dedupeTierTargets(input.tiers?.low ?? current.tiers.low),
    };
    const nextModeDefaults: RoutingModeDefaults = RoutingModeDefaultsSchema.parse({
      ...current.modeDefaults,
      ...(input.modeDefaults ?? {}),
    });
    const nextFailover: FailoverConfig = FailoverConfigSchema.parse({
      ...current.failoverConfig,
      ...(input.failoverConfig ?? {}),
    });
    const nextOverride = input.workHoursOverride ?? current.workHoursOverride;
    const nextName = input.name ?? current.name;

    const updated = await this.db
      .update(routingPolicies)
      .set({
        name: nextName,
        tiersJson: nextTiers,
        phaseMapJson: nextModeDefaults,
        escalationConfigJson: nextFailover,
        workHoursOverride: nextOverride,
        updatedAt: new Date(),
      })
      .where(eq(routingPolicies.id, current.id))
      .returning();

    const row = updated[0];
    if (!row) {
      throw new Error('Failed to update default routing policy');
    }
    return rowToDto(row);
  }

  async setWorkHoursOverride(override: WorkHoursOverride): Promise<RoutingPolicyDto> {
    return this.updateDefault({ workHoursOverride: override });
  }

  async removeProviderReferences(providerId: string): Promise<RoutingPolicyDto> {
    const current = await this.getDefault();
    const nextTiers: RoutingTiersMap = {
      high: current.tiers.high.filter((t) => t.providerId !== providerId),
      medium: current.tiers.medium.filter((t) => t.providerId !== providerId),
      low: current.tiers.low.filter((t) => t.providerId !== providerId),
    };
    const changed =
      nextTiers.high.length !== current.tiers.high.length ||
      nextTiers.medium.length !== current.tiers.medium.length ||
      nextTiers.low.length !== current.tiers.low.length;
    if (!changed) {
      return current;
    }
    return this.updateDefault({ tiers: nextTiers });
  }

  async getById(id: string): Promise<RoutingPolicyDto | null> {
    const rows = await this.db
      .select()
      .from(routingPolicies)
      .where(eq(routingPolicies.id, id))
      .limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }
}

export class InMemoryRoutingPolicyStore implements RoutingPolicyStore {
  private readonly policies = new Map<string, RoutingPolicyDto>();

  private ensureDefault(): RoutingPolicyDto {
    for (const policy of this.policies.values()) {
      if (policy.isDefault) return policy;
    }

    const now = new Date().toISOString();
    const seed: RoutingPolicyDto = {
      id: DEFAULT_POLICY_ID,
      name: 'Default Tier Routing Policy',
      isDefault: true,
      tiers: {
        high: [],
        medium: [],
        low: [],
      },
      modeDefaults: { ...DEFAULT_ROUTING_POLICY_CONFIG.modeDefaults },
      failoverConfig: { ...DEFAULT_ROUTING_POLICY_CONFIG.failoverConfig },
      workHoursOverride: DEFAULT_ROUTING_POLICY_CONFIG.workHoursOverride,
      createdAt: now,
      updatedAt: now,
    };
    this.policies.set(seed.id, seed);
    return seed;
  }

  async getDefault(): Promise<RoutingPolicyDto> {
    return structuredClone(this.ensureDefault());
  }

  async updateDefault(input: UpdateRoutingPolicyBody): Promise<RoutingPolicyDto> {
    const current = this.ensureDefault();
    const updated: RoutingPolicyDto = {
      ...current,
      name: input.name ?? current.name,
      tiers: {
        high: dedupeTierTargets(input.tiers?.high ?? current.tiers.high),
        medium: dedupeTierTargets(input.tiers?.medium ?? current.tiers.medium),
        low: dedupeTierTargets(input.tiers?.low ?? current.tiers.low),
      },
      modeDefaults: RoutingModeDefaultsSchema.parse({
        ...current.modeDefaults,
        ...(input.modeDefaults ?? {}),
      }),
      failoverConfig: FailoverConfigSchema.parse({
        ...current.failoverConfig,
        ...(input.failoverConfig ?? {}),
      }),
      workHoursOverride: input.workHoursOverride ?? current.workHoursOverride,
      updatedAt: new Date().toISOString(),
    };
    this.policies.set(updated.id, updated);
    return structuredClone(updated);
  }

  async setWorkHoursOverride(override: WorkHoursOverride): Promise<RoutingPolicyDto> {
    return this.updateDefault({ workHoursOverride: override });
  }

  async removeProviderReferences(providerId: string): Promise<RoutingPolicyDto> {
    const current = this.ensureDefault();
    const nextTiers: RoutingTiersMap = {
      high: current.tiers.high.filter((t) => t.providerId !== providerId),
      medium: current.tiers.medium.filter((t) => t.providerId !== providerId),
      low: current.tiers.low.filter((t) => t.providerId !== providerId),
    };
    return this.updateDefault({ tiers: nextTiers });
  }

  async getById(id: string): Promise<RoutingPolicyDto | null> {
    this.ensureDefault();
    const found = this.policies.get(id);
    return found ? structuredClone(found) : null;
  }
}
