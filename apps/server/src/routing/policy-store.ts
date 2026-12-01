import { RoutingTierSchema, SessionPhaseSchema } from '@agentmesh/shared';
import type { RoutingTier, SessionPhase } from '@agentmesh/shared';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { routingPolicies } from '../db/schema.js';
import type { RoutingPolicyRow, WorkHoursOverride } from '../db/schema.js';

export const WorkHoursOverrideSchema = z.enum(['auto', 'force_on', 'force_off']);

export const EscalationConfigSchema = z.object({
  enabled: z.boolean().default(true),
  consecutiveFailureThreshold: z.number().int().min(1).max(20).default(2),
  escalateToTier: RoutingTierSchema.default('heavy'),
  maxFailoverHops: z.number().int().min(0).max(10).default(3),
});
export type EscalationConfig = z.infer<typeof EscalationConfigSchema>;

export type RoutingTiersMap = Record<RoutingTier, string[]>;
export type RoutingPhaseMap = Record<SessionPhase, RoutingTier>;

export const RoutingTiersMapSchema = z.object({
  heavy: z.array(z.string().min(1)).default([]),
  workhorse: z.array(z.string().min(1)).default([]),
  'local-fast': z.array(z.string().min(1)).default([]),
  budget: z.array(z.string().min(1)).default([]),
});

export const RoutingPhaseMapSchema = z.object({
  chat: RoutingTierSchema.default('local-fast'),
  grill_me: RoutingTierSchema.default('heavy'),
  triage: RoutingTierSchema.default('heavy'),
  implement: RoutingTierSchema.default('workhorse'),
  ci_fix: RoutingTierSchema.default('local-fast'),
  ship: RoutingTierSchema.default('local-fast'),
  qa: RoutingTierSchema.default('local-fast'),
});

export const UpdateRoutingPolicyBodySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  tiers: RoutingTiersMapSchema.partial().optional(),
  phaseMap: RoutingPhaseMapSchema.partial().optional(),
  escalationConfig: EscalationConfigSchema.partial().optional(),
  workHoursOverride: WorkHoursOverrideSchema.optional(),
});
export type UpdateRoutingPolicyBody = z.infer<typeof UpdateRoutingPolicyBodySchema>;

export interface RoutingPolicyConfig {
  tiers: RoutingTiersMap;
  phaseMap: RoutingPhaseMap;
  escalationConfig: EscalationConfig;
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
    heavy: ['antigravity', 'copilot', 'openrouter-frontier'],
    workhorse: ['copilot', 'spence-qwen', 'openrouter-deepseek', 'antigravity'],
    'local-fast': ['spence-qwen', 'openrouter-deepseek', 'copilot', 'antigravity'],
    budget: ['openrouter-deepseek', 'spence-qwen', 'copilot', 'antigravity'],
  },
  phaseMap: {
    grill_me: 'heavy',
    triage: 'heavy',
    implement: 'workhorse',
    ci_fix: 'local-fast',
    ship: 'local-fast',
    qa: 'local-fast',
    chat: 'local-fast',
  },
  escalationConfig: {
    enabled: true,
    consecutiveFailureThreshold: 2,
    escalateToTier: 'heavy',
    maxFailoverHops: 3,
  },
  workHoursOverride: 'auto',
};

export function normalizeRoutingPolicyConfig(raw: {
  tiersJson?: Record<string, unknown>;
  phaseMapJson?: Record<string, unknown>;
  escalationConfigJson?: Record<string, unknown>;
  workHoursOverride?: WorkHoursOverride;
}): RoutingPolicyConfig {
  const tiers: RoutingTiersMap = {
    heavy: [...DEFAULT_ROUTING_POLICY_CONFIG.tiers.heavy],
    workhorse: [...DEFAULT_ROUTING_POLICY_CONFIG.tiers.workhorse],
    'local-fast': [...DEFAULT_ROUTING_POLICY_CONFIG.tiers['local-fast']],
    budget: [...DEFAULT_ROUTING_POLICY_CONFIG.tiers.budget],
  };

  if (raw.tiersJson && typeof raw.tiersJson === 'object') {
    for (const tier of RoutingTierSchema.options) {
      const candidate = raw.tiersJson[tier];
      if (Array.isArray(candidate)) {
        tiers[tier] = candidate.filter((item): item is string => typeof item === 'string' && item.length > 0);
      }
    }
  }

  const phaseMap: RoutingPhaseMap = { ...DEFAULT_ROUTING_POLICY_CONFIG.phaseMap };
  if (raw.phaseMapJson && typeof raw.phaseMapJson === 'object') {
    for (const phase of SessionPhaseSchema.options) {
      const candidate = raw.phaseMapJson[phase];
      const parsed = RoutingTierSchema.safeParse(candidate);
      if (parsed.success) {
        phaseMap[phase] = parsed.data;
      }
    }
  }

  const parsedEscalation = EscalationConfigSchema.safeParse(raw.escalationConfigJson ?? {});
  const escalationConfig: EscalationConfig = parsedEscalation.success
    ? parsedEscalation.data
    : { ...DEFAULT_ROUTING_POLICY_CONFIG.escalationConfig };

  const workHoursOverride: WorkHoursOverride = WorkHoursOverrideSchema.safeParse(
    raw.workHoursOverride,
  ).success
    ? (raw.workHoursOverride as WorkHoursOverride)
    : 'auto';

  return {
    tiers,
    phaseMap,
    escalationConfig,
    workHoursOverride,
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
        name: 'Default Phase-Aware Policy',
        isDefault: true,
        tiersJson: DEFAULT_ROUTING_POLICY_CONFIG.tiers,
        phaseMapJson: DEFAULT_ROUTING_POLICY_CONFIG.phaseMap,
        escalationConfigJson: DEFAULT_ROUTING_POLICY_CONFIG.escalationConfig,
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
      ...current.tiers,
      ...(input.tiers ?? {}),
    };
    const nextPhaseMap: RoutingPhaseMap = {
      ...current.phaseMap,
      ...(input.phaseMap ?? {}),
    };
    const nextEscalation: EscalationConfig = {
      ...current.escalationConfig,
      ...(input.escalationConfig ?? {}),
    };
    const nextOverride = input.workHoursOverride ?? current.workHoursOverride;
    const nextName = input.name ?? current.name;

    const updated = await this.db
      .update(routingPolicies)
      .set({
        name: nextName,
        tiersJson: nextTiers,
        phaseMapJson: nextPhaseMap,
        escalationConfigJson: nextEscalation,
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
      name: 'Default Phase-Aware Policy',
      isDefault: true,
      tiers: {
        heavy: [...DEFAULT_ROUTING_POLICY_CONFIG.tiers.heavy],
        workhorse: [...DEFAULT_ROUTING_POLICY_CONFIG.tiers.workhorse],
        'local-fast': [...DEFAULT_ROUTING_POLICY_CONFIG.tiers['local-fast']],
        budget: [...DEFAULT_ROUTING_POLICY_CONFIG.tiers.budget],
      },
      phaseMap: { ...DEFAULT_ROUTING_POLICY_CONFIG.phaseMap },
      escalationConfig: { ...DEFAULT_ROUTING_POLICY_CONFIG.escalationConfig },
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
        ...current.tiers,
        ...(input.tiers ?? {}),
      },
      phaseMap: {
        ...current.phaseMap,
        ...(input.phaseMap ?? {}),
      },
      escalationConfig: {
        ...current.escalationConfig,
        ...(input.escalationConfig ?? {}),
      },
      workHoursOverride: input.workHoursOverride ?? current.workHoursOverride,
      updatedAt: new Date().toISOString(),
    };
    this.policies.set(updated.id, updated);
    return structuredClone(updated);
  }

  async setWorkHoursOverride(override: WorkHoursOverride): Promise<RoutingPolicyDto> {
    return this.updateDefault({ workHoursOverride: override });
  }

  async getById(id: string): Promise<RoutingPolicyDto | null> {
    this.ensureDefault();
    const found = this.policies.get(id);
    return found ? structuredClone(found) : null;
  }
}
