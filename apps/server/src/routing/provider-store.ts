import { randomUUID } from 'node:crypto';
import {
  CostTierSchema,
  getDefaultOpenRouterBaseUrl,
  HarnessTypeSchema,
  inferDefaultCostTier,
  ProviderHealthStateSchema,
  ProviderHttpTimeoutMsSchema,
  ProviderKindSchema,
  QuotaConfigSchema,
  resolveProviderKind,
  ScheduleWindowSchema,
  THINKING_LEVELS,
  ThinkingLevelSchema,
} from '@agentmesh/shared';
import type {
  CostTier,
  HarnessType,
  ProviderHealthState,
  ProviderKind,
  QuotaConfig,
  ScheduleWindow,
  ThinkingLevel,
} from '@agentmesh/shared';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { providerAccounts } from '../db/schema.js';
import type { ProviderAccountRow } from '../db/schema.js';
import { decryptJson, encryptJson } from '../security/crypto.js';

export interface ProviderCredentials {
  apiKey?: string;
  cliProfile?: string;
  env?: Record<string, string>;
  [key: string]: unknown;
}

export const CommandPrefixTokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9._/:=@+-]+$/, 'Invalid command prefix token')
  .refine((token) => !token.split('/').includes('..') && !token.split('\\').includes('..'), {
    message: 'Command prefix token must not contain path traversal',
  });

export const CommandPrefixSchema = z.array(CommandPrefixTokenSchema).max(8);

export const MaxAutopilotContinuesSchema = z.number().int().min(1).max(200);

export const MaxConcurrentTurnsSchema = z.number().int().min(1).max(1000);

/** Manual per-provider context-window override (tokens); null/omitted = resolve by model. */
export const ContextWindowTokensSchema = z.number().int().min(1024).max(10_000_000);

export const HttpTimeoutMsSchema = ProviderHttpTimeoutMsSchema;

export const FallbackProviderIdSchema = z.string().trim().min(1).max(100);

export const ProviderCredentialsSchema = z.looseObject({
  apiKey: z.string().min(1).optional(),
  cliProfile: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

export const ProviderCredentialsUpdateSchema = z.looseObject({
  apiKey: z.string().min(1).nullable().optional(),
  cliProfile: z.string().min(1).nullable().optional(),
  env: z.record(z.string(), z.string().nullable()).optional(),
  removeEnvKeys: z.array(z.string().min(1)).optional(),
});

export type ProviderCredentialsUpdate = z.infer<typeof ProviderCredentialsUpdateSchema>;

export const CreateProviderBodySchema = z.object({
  id: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Provider ID must be alphanumeric with ._-')
    .optional(),
  name: z.string().min(1).max(200),
  kind: ProviderKindSchema.optional(),
  costTier: CostTierSchema.optional(),
  harnessType: HarnessTypeSchema,
  baseUrl: z.string().url().nullable().optional(),
  modelId: z.string().trim().max(200).optional().default(''),
  commandPrefix: CommandPrefixSchema.default([]),
  maxAutopilotContinues: MaxAutopilotContinuesSchema.nullable().optional(),
  maxConcurrentTurns: MaxConcurrentTurnsSchema.nullable().optional(),
  contextWindowTokens: ContextWindowTokensSchema.nullable().optional(),
  httpTimeoutMs: HttpTimeoutMsSchema.nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  fallbackProviderId: FallbackProviderIdSchema.nullable().optional(),
  strataRunnerId: z.string().min(1).max(200).nullable().optional(),
  strataInstanceId: z.string().min(1).max(200).nullable().optional(),
  companionId: z.string().min(1).max(100).nullable().optional(),
  credentials: ProviderCredentialsSchema.nullable().optional(),
  scheduleJson: z.array(ScheduleWindowSchema).default([]),
  quotaConfigJson: QuotaConfigSchema.default({}),
  enabled: z.boolean().default(true),
});

export type CreateProviderBody = z.infer<typeof CreateProviderBodySchema>;

export const UpdateProviderBodySchema = z.object({
  name: z.string().min(1).max(200).optional(),
  kind: ProviderKindSchema.optional(),
  costTier: CostTierSchema.optional(),
  harnessType: HarnessTypeSchema.optional(),
  baseUrl: z.string().url().nullable().optional(),
  modelId: z.string().trim().max(200).optional(),
  commandPrefix: CommandPrefixSchema.optional(),
  maxAutopilotContinues: MaxAutopilotContinuesSchema.nullable().optional(),
  maxConcurrentTurns: MaxConcurrentTurnsSchema.nullable().optional(),
  contextWindowTokens: ContextWindowTokensSchema.nullable().optional(),
  httpTimeoutMs: HttpTimeoutMsSchema.nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  fallbackProviderId: FallbackProviderIdSchema.nullable().optional(),
  strataRunnerId: z.string().min(1).max(200).nullable().optional(),
  strataInstanceId: z.string().min(1).max(200).nullable().optional(),
  companionId: z.string().min(1).max(100).nullable().optional(),
  credentials: ProviderCredentialsUpdateSchema.nullable().optional(),
  scheduleJson: z.array(ScheduleWindowSchema).optional(),
  quotaConfigJson: QuotaConfigSchema.optional(),
  healthState: ProviderHealthStateSchema.optional(),
  cooldownUntil: z.string().datetime().nullable().optional(),
  lastError: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
});

export type UpdateProviderBody = z.infer<typeof UpdateProviderBodySchema>;

export interface ProviderHealthPatch {
  healthState: ProviderHealthState;
  cooldownUntil: Date | null;
  lastError: string | null;
}

/**
 * Public-safe provider DTO: never leaks raw credentials or encrypted blobs.
 */
export interface ProviderAccountDto {
  id: string;
  name: string;
  kind: ProviderKind;
  costTier: CostTier;
  harnessType: HarnessType;
  baseUrl: string | null;
  modelId: string;
  commandPrefix: string[];
  maxAutopilotContinues: number | null;
  maxConcurrentTurns: number | null;
  contextWindowTokens: number | null;
  httpTimeoutMs: number | null;
  /** Optional provider-scoped thinking / reasoning effort override. */
  thinkingLevel: ThinkingLevel | null;
  fallbackProviderId: string | null;
  strataRunnerId: string | null;
  strataInstanceId: string | null;
  companionId: string | null;
  hasCredentials: boolean;
  envKeys: string[];
  scheduleJson: ScheduleWindow[];
  quotaConfigJson: QuotaConfig;
  healthState: ProviderHealthState;
  cooldownUntil: string | null;
  lastError: string | null;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export class ProviderConflictError extends Error {
  readonly code = 'PROVIDER_ID_CONFLICT';
  constructor(id: string) {
    super(`Provider account with id "${id}" already exists`);
    this.name = 'ProviderConflictError';
  }
}

export class ProviderValidationError extends Error {
  readonly code = 'INVALID_FALLBACK_PROVIDER';
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'ProviderValidationError';
  }
}

/**
 * Validates `fallbackProviderId` against self-references, unknown targets,
 * and direct/transitive cycles across existing provider accounts.
 */
export function validateFallbackProviderId(
  providerId: string,
  fallbackProviderId: string | null | undefined,
  allProviders: ReadonlyArray<{ id: string; fallbackProviderId: string | null }>,
): void {
  if (!fallbackProviderId) {
    return;
  }
  const normalizedTarget = fallbackProviderId.trim();
  if (!normalizedTarget) {
    return;
  }
  if (normalizedTarget === providerId) {
    throw new ProviderValidationError(
      `Provider "${providerId}" cannot set itself as fallbackProviderId`,
    );
  }

  const byId = new Map<string, string | null>();
  for (const row of allProviders) {
    byId.set(row.id, row.fallbackProviderId ?? null);
  }

  if (!byId.has(normalizedTarget)) {
    throw new ProviderValidationError(
      `Fallback provider "${normalizedTarget}" does not exist`,
    );
  }

  byId.set(providerId, normalizedTarget);

  const visited = new Set<string>([providerId]);
  const chain: string[] = [providerId];
  let cursor: string | null = normalizedTarget;
  while (cursor) {
    chain.push(cursor);
    if (visited.has(cursor)) {
      throw new ProviderValidationError(
        `Fallback provider cycle detected: ${chain.join(' -> ')}`,
      );
    }
    visited.add(cursor);
    cursor = byId.get(cursor) ?? null;
  }
}

export interface ProviderAccountStore {
  list(): Promise<ProviderAccountDto[]>;
  getById(id: string): Promise<ProviderAccountDto | null>;
  create(input: CreateProviderBody): Promise<ProviderAccountDto>;
  update(id: string, input: UpdateProviderBody): Promise<ProviderAccountDto | null>;
  updateHealth(id: string, patch: ProviderHealthPatch): Promise<ProviderAccountDto | null>;
  resetHealth(id: string): Promise<ProviderAccountDto | null>;
  delete(id: string): Promise<boolean>;
  getDecryptedCredentials(id: string): Promise<ProviderCredentials | null>;
}

function toIsoStringSafe(value: Date | string | null | undefined, fallback?: Date): string | null {
  if (!value) {
    return fallback ? fallback.toISOString() : null;
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return fallback ? fallback.toISOString() : null;
  }
  return date.toISOString();
}

function extractEnvKeys(encryptedCreds: string | null | undefined, encryptionKey: Buffer): string[] {
  if (!encryptedCreds) return [];
  try {
    const decrypted = decryptJson<ProviderCredentials>(encryptedCreds, encryptionKey);
    if (!decrypted?.env || typeof decrypted.env !== 'object' || Array.isArray(decrypted.env)) {
      return [];
    }
    return Object.keys(decrypted.env).sort();
  } catch {
    return [];
  }
}

function mergeProviderCredentials(
  existing: ProviderCredentials | null,
  patch: ProviderCredentialsUpdate | null,
): ProviderCredentials | null {
  if (patch === null) {
    return null;
  }

  const next: ProviderCredentials = existing ? { ...existing } : {};
  const nextEnv: Record<string, string> =
    existing?.env && typeof existing.env === 'object' ? { ...existing.env } : {};

  if (patch.apiKey === null) {
    delete next.apiKey;
  } else if (patch.apiKey !== undefined) {
    next.apiKey = patch.apiKey;
  }

  if (patch.cliProfile === null) {
    delete next.cliProfile;
  } else if (patch.cliProfile !== undefined) {
    next.cliProfile = patch.cliProfile;
  }

  if (Array.isArray(patch.removeEnvKeys)) {
    for (const key of patch.removeEnvKeys) {
      delete nextEnv[key];
    }
  }

  if (patch.env && typeof patch.env === 'object') {
    for (const [key, value] of Object.entries(patch.env)) {
      if (value === null) {
        delete nextEnv[key];
      } else {
        nextEnv[key] = value;
      }
    }
  }

  for (const [key, value] of Object.entries(patch)) {
    if (key === 'apiKey' || key === 'cliProfile' || key === 'env' || key === 'removeEnvKeys') {
      continue;
    }
    if (value === null) {
      delete next[key];
    } else if (value !== undefined) {
      next[key] = value;
    }
  }

  if (Object.keys(nextEnv).length > 0) {
    next.env = nextEnv;
  } else {
    delete next.env;
  }

  return Object.keys(next).length > 0 ? next : null;
}

/** Narrows an untrusted `thinking_level` column value to a valid `ThinkingLevel`. */
function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}

function rowToDto(row: ProviderAccountRow, encryptionKey: Buffer): ProviderAccountDto {
  const nowFallback = new Date();
  const quotaConfigJson =
    row.quotaConfigJson &&
    typeof row.quotaConfigJson === 'object' &&
    !Array.isArray(row.quotaConfigJson)
      ? row.quotaConfigJson
      : {};
  return {
    id: row.id,
    name: row.name,
    kind: resolveProviderKind({
      kind: row.kind,
      baseUrl: row.baseUrl,
      quotaConfigJson,
    }),
    costTier: inferDefaultCostTier({
      kind: row.kind,
      costTier: row.costTier,
      baseUrl: row.baseUrl,
      quotaConfigJson,
    }),
    harnessType: row.harnessType,
    baseUrl: row.baseUrl ?? null,
    modelId: row.modelId,
    commandPrefix: Array.isArray(row.commandPrefix) ? row.commandPrefix : [],
    maxAutopilotContinues:
      typeof row.maxAutopilotContinues === 'number' && Number.isInteger(row.maxAutopilotContinues)
        ? row.maxAutopilotContinues
        : null,
    maxConcurrentTurns:
      typeof row.maxConcurrentTurns === 'number' && Number.isInteger(row.maxConcurrentTurns)
        ? row.maxConcurrentTurns
        : null,
    contextWindowTokens:
      typeof row.contextWindowTokens === 'number' && Number.isInteger(row.contextWindowTokens)
        ? row.contextWindowTokens
        : null,
    httpTimeoutMs:
      typeof row.httpTimeoutMs === 'number' && Number.isInteger(row.httpTimeoutMs)
        ? row.httpTimeoutMs
        : null,
    thinkingLevel: isThinkingLevel(row.thinkingLevel) ? row.thinkingLevel : null,
    fallbackProviderId: row.fallbackProviderId ?? null,
    strataRunnerId: row.strataRunnerId ?? null,
    strataInstanceId: row.strataInstanceId ?? null,
    companionId: row.companionId ?? null,
    hasCredentials: Boolean(row.encryptedCreds),
    envKeys: extractEnvKeys(row.encryptedCreds, encryptionKey),
    scheduleJson: Array.isArray(row.scheduleJson) ? row.scheduleJson : [],
    quotaConfigJson,
    healthState: row.healthState,
    cooldownUntil: toIsoStringSafe(row.cooldownUntil),
    lastError: row.lastError ?? null,
    enabled: Boolean(row.enabled),
    createdAt: toIsoStringSafe(row.createdAt, nowFallback)!,
    updatedAt: toIsoStringSafe(row.updatedAt, nowFallback)!,
  };
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: string; cause?: { code?: string } };
  return candidate.code === '23505' || candidate.cause?.code === '23505';
}

export class DrizzleProviderAccountStore implements ProviderAccountStore {
  constructor(
    private readonly db: Database,
    private readonly encryptionKey: Buffer,
  ) {}

  async list(): Promise<ProviderAccountDto[]> {
    const rows = await this.db
      .select()
      .from(providerAccounts)
      .orderBy(asc(providerAccounts.name));
    return rows.map((row) => rowToDto(row, this.encryptionKey));
  }

  async getById(id: string): Promise<ProviderAccountDto | null> {
    const rows = await this.db
      .select()
      .from(providerAccounts)
      .where(eq(providerAccounts.id, id))
      .limit(1);
    const row = rows[0];
    return row ? rowToDto(row, this.encryptionKey) : null;
  }

  async create(input: CreateProviderBody): Promise<ProviderAccountDto> {
    const id = input.id ?? randomUUID();
    const now = new Date();
    const kind = resolveProviderKind(input);
    const resolvedBaseUrl =
      input.baseUrl ??
      (kind === 'openrouter' ? getDefaultOpenRouterBaseUrl(input.harnessType) : null);
    const costTier = inferDefaultCostTier({
      kind,
      costTier: input.costTier,
      baseUrl: resolvedBaseUrl,
      quotaConfigJson: input.quotaConfigJson,
    });
    const encryptedCreds = input.credentials
      ? encryptJson(input.credentials, this.encryptionKey)
      : null;

    if (input.fallbackProviderId) {
      const existingRows = await this.db
        .select({
          id: providerAccounts.id,
          fallbackProviderId: providerAccounts.fallbackProviderId,
        })
        .from(providerAccounts);
      validateFallbackProviderId(id, input.fallbackProviderId, existingRows);
    }

    try {
      const inserted = await this.db
        .insert(providerAccounts)
        .values({
          id,
          name: input.name,
          kind,
          costTier,
          harnessType: input.harnessType,
          baseUrl: resolvedBaseUrl,
          modelId: input.modelId,
          commandPrefix: input.commandPrefix ?? [],
          maxAutopilotContinues: input.maxAutopilotContinues ?? null,
          maxConcurrentTurns: input.maxConcurrentTurns ?? null,
          contextWindowTokens: input.contextWindowTokens ?? null,
          httpTimeoutMs: input.httpTimeoutMs ?? null,
          thinkingLevel: input.thinkingLevel ?? null,
          fallbackProviderId: input.fallbackProviderId ?? null,
          strataRunnerId: input.strataRunnerId ?? null,
          strataInstanceId: input.strataInstanceId ?? null,
          companionId: input.companionId ?? null,
          encryptedCreds,
          scheduleJson: input.scheduleJson ?? [],
          quotaConfigJson: input.quotaConfigJson ?? {},
          healthState: 'healthy',
          cooldownUntil: null,
          lastError: null,
          enabled: input.enabled ?? true,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const row = inserted[0];
      if (!row) {
        throw new Error('Failed to create provider account');
      }
      return rowToDto(row, this.encryptionKey);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new ProviderConflictError(id);
      }
      throw err;
    }
  }

  async update(id: string, input: UpdateProviderBody): Promise<ProviderAccountDto | null> {
    const patch: Partial<typeof providerAccounts.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (input.name !== undefined) patch.name = input.name;
    if (input.kind !== undefined) patch.kind = input.kind;
    if (input.costTier !== undefined) patch.costTier = input.costTier;
    if (input.harnessType !== undefined) patch.harnessType = input.harnessType;
    if (input.baseUrl !== undefined) patch.baseUrl = input.baseUrl;
    if (input.modelId !== undefined) patch.modelId = input.modelId;
    if (input.commandPrefix !== undefined) patch.commandPrefix = input.commandPrefix;
    if (input.maxAutopilotContinues !== undefined) {
      patch.maxAutopilotContinues = input.maxAutopilotContinues;
    }
    if (input.maxConcurrentTurns !== undefined) {
      patch.maxConcurrentTurns = input.maxConcurrentTurns;
    }
    if (input.contextWindowTokens !== undefined) {
      patch.contextWindowTokens = input.contextWindowTokens;
    }
    if (input.httpTimeoutMs !== undefined) {
      patch.httpTimeoutMs = input.httpTimeoutMs;
    }
    if (input.thinkingLevel !== undefined) {
      patch.thinkingLevel = input.thinkingLevel;
    }
    if (input.fallbackProviderId !== undefined) {
      if (input.fallbackProviderId) {
        const allRows = await this.db
          .select({
            id: providerAccounts.id,
            fallbackProviderId: providerAccounts.fallbackProviderId,
          })
          .from(providerAccounts);
        if (!allRows.some((r) => r.id === id)) {
          return null;
        }
        validateFallbackProviderId(id, input.fallbackProviderId, allRows);
      }
      patch.fallbackProviderId = input.fallbackProviderId;
    }
    if (input.strataRunnerId !== undefined) patch.strataRunnerId = input.strataRunnerId;
    if (input.strataInstanceId !== undefined) patch.strataInstanceId = input.strataInstanceId;
    if (input.companionId !== undefined) patch.companionId = input.companionId;
    if (input.scheduleJson !== undefined) patch.scheduleJson = input.scheduleJson;
    if (input.quotaConfigJson !== undefined) patch.quotaConfigJson = input.quotaConfigJson;
    if (input.healthState !== undefined) patch.healthState = input.healthState;
    if (input.cooldownUntil !== undefined) {
      patch.cooldownUntil = input.cooldownUntil ? new Date(input.cooldownUntil) : null;
    }
    if (input.lastError !== undefined) patch.lastError = input.lastError;
    if (input.enabled !== undefined) patch.enabled = input.enabled;
    if (input.credentials !== undefined) {
      if (input.credentials === null) {
        patch.encryptedCreds = null;
      } else {
        const existingCreds = await this.getDecryptedCredentials(id);
        const merged = mergeProviderCredentials(existingCreds, input.credentials);
        patch.encryptedCreds = merged ? encryptJson(merged, this.encryptionKey) : null;
      }
    }

    const updated = await this.db
      .update(providerAccounts)
      .set(patch)
      .where(eq(providerAccounts.id, id))
      .returning();

    const row = updated[0];
    return row ? rowToDto(row, this.encryptionKey) : null;
  }

  async updateHealth(id: string, patch: ProviderHealthPatch): Promise<ProviderAccountDto | null> {
    const updated = await this.db
      .update(providerAccounts)
      .set({
        healthState: patch.healthState,
        cooldownUntil: patch.cooldownUntil,
        lastError: patch.lastError,
        updatedAt: new Date(),
      })
      .where(eq(providerAccounts.id, id))
      .returning();
    const row = updated[0];
    return row ? rowToDto(row, this.encryptionKey) : null;
  }

  async resetHealth(id: string): Promise<ProviderAccountDto | null> {
    return this.updateHealth(id, {
      healthState: 'healthy',
      cooldownUntil: null,
      lastError: null,
    });
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(providerAccounts)
      .where(eq(providerAccounts.id, id))
      .returning({ id: providerAccounts.id });
    return deleted.length > 0;
  }

  async getDecryptedCredentials(id: string): Promise<ProviderCredentials | null> {
    const rows = await this.db
      .select({ encryptedCreds: providerAccounts.encryptedCreds })
      .from(providerAccounts)
      .where(eq(providerAccounts.id, id))
      .limit(1);
    const encrypted = rows[0]?.encryptedCreds;
    if (!encrypted) return null;
    return decryptJson<ProviderCredentials>(encrypted, this.encryptionKey);
  }
}

export class InMemoryProviderAccountStore implements ProviderAccountStore {
  private readonly rows = new Map<string, ProviderAccountRow>();

  constructor(private readonly encryptionKey: Buffer) {}

  async list(): Promise<ProviderAccountDto[]> {
    return Array.from(this.rows.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((row) => rowToDto(row, this.encryptionKey));
  }

  async getById(id: string): Promise<ProviderAccountDto | null> {
    const row = this.rows.get(id);
    return row ? rowToDto(row, this.encryptionKey) : null;
  }

  async create(input: CreateProviderBody): Promise<ProviderAccountDto> {
    const id = input.id ?? randomUUID();
    if (this.rows.has(id)) {
      throw new ProviderConflictError(id);
    }

    const now = new Date();
    const kind = resolveProviderKind(input);
    const resolvedBaseUrl =
      input.baseUrl ??
      (kind === 'openrouter' ? getDefaultOpenRouterBaseUrl(input.harnessType) : null);
    if (input.fallbackProviderId) {
      validateFallbackProviderId(id, input.fallbackProviderId, Array.from(this.rows.values()));
    }
    const row: ProviderAccountRow = {
      id,
      name: input.name,
      kind,
      costTier: inferDefaultCostTier({
        kind,
        costTier: input.costTier,
        baseUrl: resolvedBaseUrl,
        quotaConfigJson: input.quotaConfigJson,
      }),
      harnessType: input.harnessType,
      baseUrl: resolvedBaseUrl,
      modelId: input.modelId,
      commandPrefix: input.commandPrefix ?? [],
      maxAutopilotContinues: input.maxAutopilotContinues ?? null,
      maxConcurrentTurns: input.maxConcurrentTurns ?? null,
      contextWindowTokens: input.contextWindowTokens ?? null,
      httpTimeoutMs: input.httpTimeoutMs ?? null,
      thinkingLevel: input.thinkingLevel ?? null,
      fallbackProviderId: input.fallbackProviderId ?? null,
      strataRunnerId: input.strataRunnerId ?? null,
      strataInstanceId: input.strataInstanceId ?? null,
      companionId: input.companionId ?? null,
      encryptedCreds: input.credentials
        ? encryptJson(input.credentials, this.encryptionKey)
        : null,
      scheduleJson: input.scheduleJson ?? [],
      quotaConfigJson: input.quotaConfigJson ?? {},
      healthState: 'healthy',
      cooldownUntil: null,
      lastError: null,
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    };

    this.rows.set(id, row);
    return rowToDto(row, this.encryptionKey);
  }

  async update(id: string, input: UpdateProviderBody): Promise<ProviderAccountDto | null> {
    const existing = this.rows.get(id);
    if (!existing) return null;

    if (input.fallbackProviderId !== undefined && input.fallbackProviderId !== null) {
      validateFallbackProviderId(id, input.fallbackProviderId, Array.from(this.rows.values()));
    }

    let nextEncryptedCreds = existing.encryptedCreds;
    if (input.credentials !== undefined) {
      if (input.credentials === null) {
        nextEncryptedCreds = null;
      } else {
        const existingCreds = existing.encryptedCreds
          ? decryptJson<ProviderCredentials>(existing.encryptedCreds, this.encryptionKey)
          : null;
        const merged = mergeProviderCredentials(existingCreds, input.credentials);
        nextEncryptedCreds = merged ? encryptJson(merged, this.encryptionKey) : null;
      }
    }

    const updated: ProviderAccountRow = {
      ...existing,
      name: input.name ?? existing.name,
      kind: input.kind ?? existing.kind,
      costTier: input.costTier ?? existing.costTier,
      harnessType: input.harnessType ?? existing.harnessType,
      baseUrl: input.baseUrl !== undefined ? input.baseUrl : existing.baseUrl,
      modelId: input.modelId ?? existing.modelId,
      commandPrefix: input.commandPrefix ?? existing.commandPrefix,
      maxAutopilotContinues:
        input.maxAutopilotContinues !== undefined
          ? input.maxAutopilotContinues
          : existing.maxAutopilotContinues,
      maxConcurrentTurns:
        input.maxConcurrentTurns !== undefined
          ? input.maxConcurrentTurns
          : existing.maxConcurrentTurns,
      contextWindowTokens:
        input.contextWindowTokens !== undefined
          ? input.contextWindowTokens
          : existing.contextWindowTokens,
      httpTimeoutMs:
        input.httpTimeoutMs !== undefined ? input.httpTimeoutMs : existing.httpTimeoutMs,
      thinkingLevel:
        input.thinkingLevel !== undefined ? input.thinkingLevel : existing.thinkingLevel,
      fallbackProviderId:
        input.fallbackProviderId !== undefined
          ? input.fallbackProviderId
          : existing.fallbackProviderId,
      strataRunnerId:
        input.strataRunnerId !== undefined ? input.strataRunnerId : existing.strataRunnerId,
      strataInstanceId:
        input.strataInstanceId !== undefined
          ? input.strataInstanceId
          : existing.strataInstanceId,
      companionId: input.companionId !== undefined ? input.companionId : existing.companionId,
      scheduleJson: input.scheduleJson ?? existing.scheduleJson,
      quotaConfigJson: input.quotaConfigJson ?? existing.quotaConfigJson,
      healthState: input.healthState ?? existing.healthState,
      cooldownUntil:
        input.cooldownUntil !== undefined
          ? input.cooldownUntil
            ? new Date(input.cooldownUntil)
            : null
          : existing.cooldownUntil,
      lastError: input.lastError !== undefined ? input.lastError : existing.lastError,
      enabled: input.enabled ?? existing.enabled,
      encryptedCreds: nextEncryptedCreds,
      updatedAt: new Date(),
    };

    this.rows.set(id, updated);
    return rowToDto(updated, this.encryptionKey);
  }

  async updateHealth(id: string, patch: ProviderHealthPatch): Promise<ProviderAccountDto | null> {
    const existing = this.rows.get(id);
    if (!existing) return null;

    const updated: ProviderAccountRow = {
      ...existing,
      healthState: patch.healthState,
      cooldownUntil: patch.cooldownUntil,
      lastError: patch.lastError,
      updatedAt: new Date(),
    };
    this.rows.set(id, updated);
    return rowToDto(updated, this.encryptionKey);
  }

  async resetHealth(id: string): Promise<ProviderAccountDto | null> {
    return this.updateHealth(id, {
      healthState: 'healthy',
      cooldownUntil: null,
      lastError: null,
    });
  }

  async delete(id: string): Promise<boolean> {
    const deleted = this.rows.delete(id);
    if (deleted) {
      for (const [otherId, row] of this.rows.entries()) {
        if (row.fallbackProviderId === id) {
          this.rows.set(otherId, {
            ...row,
            fallbackProviderId: null,
            updatedAt: new Date(),
          });
        }
      }
    }
    return deleted;
  }

  async getDecryptedCredentials(id: string): Promise<ProviderCredentials | null> {
    const row = this.rows.get(id);
    if (!row?.encryptedCreds) return null;
    return decryptJson<ProviderCredentials>(row.encryptedCreds, this.encryptionKey);
  }
}
