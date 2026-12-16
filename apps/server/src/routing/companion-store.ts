import { randomUUID } from 'node:crypto';
import {
  ProviderQuotaUnitSchema,
  RunnerLabelSchema,
  type CompanionProbeSpec,
  type ProviderQuotaUnit,
} from '@agentmesh/shared';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { cliCompanions, type CliCompanionRow } from '../db/schema.js';

const SAFE_COMMAND_TOKEN_RE = /^[a-zA-Z0-9._/:=@+-]+$/;
const SAFE_STATE_DIR_RE = /^\.[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function parseSafeCommandTokens(raw: string | null | undefined): string[] | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens : undefined;
}

export function isValidCommandToken(token: string): boolean {
  if (!token || token.length > 128) return false;
  if (!SAFE_COMMAND_TOKEN_RE.test(token)) return false;
  if (token.split('/').includes('..') || token.split('\\').includes('..')) return false;
  return true;
}

function validateSafeCommandString(value: string, ctx: z.RefinementCtx, label: string): void {
  const tokens = parseSafeCommandTokens(value);
  if (!tokens || tokens.length === 0) return;
  if (tokens.length > 16) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${label} exceeds maximum of 16 tokens`,
    });
    return;
  }
  for (const token of tokens) {
    if (!isValidCommandToken(token)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid token "${token}" in ${label}`,
      });
      return;
    }
  }
}

const optionalTrimmedString = z.preprocess(
  (v) => {
    if (v === null) return null;
    if (typeof v === 'string') {
      const trimmed = v.trim();
      return trimmed.length === 0 ? null : trimmed;
    }
    return v;
  },
  z.string().max(1000).nullable().optional(),
);

const optionalSafeCommandSchema = z
  .preprocess(
    (v) => {
      if (v === null) return null;
      if (typeof v === 'string') {
        const trimmed = v.trim();
        return trimmed.length === 0 ? null : trimmed;
      }
      return v;
    },
    z.string().max(512).nullable().optional(),
  )
  .superRefine((val, ctx) => {
    if (typeof val === 'string') {
      validateSafeCommandString(val, ctx, 'command');
    }
  });

const optionalRegexSchema = z
  .preprocess(
    (v) => {
      if (v === null) return null;
      if (typeof v === 'string') {
        const trimmed = v.trim();
        return trimmed.length === 0 ? null : trimmed;
      }
      return v;
    },
    z.string().max(512).nullable().optional(),
  )
  .superRefine((val, ctx) => {
    if (typeof val === 'string') {
      try {
        new RegExp(val);
      } catch (err) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid quotaRegex: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  });

const StateDirTokenSchema = z
  .string()
  .trim()
  .regex(
    SAFE_STATE_DIR_RE,
    'State directory must be a single dotdir name (e.g. .aip, .mycli)',
  );

const BinarySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((val) => isValidCommandToken(val) && val !== '*', {
    message: 'Binary must be a valid executable name or path',
  });

export const CreateCliCompanionBodySchema = z.object({
  id: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/, 'Companion ID must be alphanumeric with ._-')
    .optional(),
  name: z.string().trim().min(1).max(120),
  binary: BinarySchema,
  installCommand: optionalTrimmedString,
  installCommandWindows: optionalTrimmedString,
  requiredRunnerLabels: z.array(RunnerLabelSchema).max(32).default([]),
  loginCommand: optionalSafeCommandSchema,
  authCheckCommand: optionalSafeCommandSchema,
  modelsCommand: optionalSafeCommandSchema,
  healthCheckCommand: optionalSafeCommandSchema,
  quotaCommand: optionalSafeCommandSchema,
  quotaRegex: optionalRegexSchema,
  quotaLabel: optionalTrimmedString,
  quotaUnit: z.preprocess(
    (v) => (v === '' ? null : v),
    ProviderQuotaUnitSchema.nullable().optional(),
  ),
  stateDirs: z.array(StateDirTokenSchema).max(16).default([]),
  enabled: z.boolean().default(true),
});
export type CreateCliCompanionBody = z.infer<typeof CreateCliCompanionBodySchema>;

export const UpdateCliCompanionBodySchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  binary: BinarySchema.optional(),
  installCommand: optionalTrimmedString,
  installCommandWindows: optionalTrimmedString,
  requiredRunnerLabels: z.array(RunnerLabelSchema).max(32).optional(),
  loginCommand: optionalSafeCommandSchema,
  authCheckCommand: optionalSafeCommandSchema,
  modelsCommand: optionalSafeCommandSchema,
  healthCheckCommand: optionalSafeCommandSchema,
  quotaCommand: optionalSafeCommandSchema,
  quotaRegex: optionalRegexSchema,
  quotaLabel: optionalTrimmedString,
  quotaUnit: z.preprocess(
    (v) => (v === '' ? null : v),
    ProviderQuotaUnitSchema.nullable().optional(),
  ),
  stateDirs: z.array(StateDirTokenSchema).max(16).optional(),
  enabled: z.boolean().optional(),
});
export type UpdateCliCompanionBody = z.infer<typeof UpdateCliCompanionBodySchema>;

export interface CliCompanionDto {
  id: string;
  name: string;
  binary: string;
  installCommand: string | null;
  installCommandWindows: string | null;
  requiredRunnerLabels: string[];
  loginCommand: string | null;
  authCheckCommand: string | null;
  modelsCommand: string | null;
  healthCheckCommand: string | null;
  quotaCommand: string | null;
  quotaRegex: string | null;
  quotaLabel: string | null;
  quotaUnit: ProviderQuotaUnit | null;
  stateDirs: string[];
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export class CompanionConflictError extends Error {
  readonly code = 'COMPANION_CONFLICT';
  constructor(message: string) {
    super(message);
    this.name = 'CompanionConflictError';
  }
}

export interface CliCompanionStore {
  list(): Promise<CliCompanionDto[]>;
  getById(id: string): Promise<CliCompanionDto | null>;
  create(input: CreateCliCompanionBody): Promise<CliCompanionDto>;
  update(id: string, input: UpdateCliCompanionBody): Promise<CliCompanionDto | null>;
  delete(id: string): Promise<boolean>;
}

export function companionDtoToProbeSpec(companion: CliCompanionDto): CompanionProbeSpec {
  const loginTokens = parseSafeCommandTokens(companion.loginCommand);
  const authCheckTokens = parseSafeCommandTokens(companion.authCheckCommand);
  const modelsTokens = parseSafeCommandTokens(companion.modelsCommand);
  const healthCheckTokens = parseSafeCommandTokens(companion.healthCheckCommand);
  return {
    id: companion.id,
    name: companion.name,
    binary: companion.binary,
    ...(companion.installCommand ? { installCommand: companion.installCommand } : {}),
    ...(companion.installCommandWindows
      ? { installCommandWindows: companion.installCommandWindows }
      : {}),
    requiredRunnerLabels: companion.requiredRunnerLabels ?? [],
    ...(loginTokens ? { loginCommand: loginTokens } : {}),
    ...(authCheckTokens ? { authCheckCommand: authCheckTokens } : {}),
    ...(modelsTokens ? { modelsCommand: modelsTokens } : {}),
    ...(healthCheckTokens ? { healthCheckCommand: healthCheckTokens } : {}),
    stateDirs: companion.stateDirs,
  };
}

export function resolveCompanionHealthCommand(
  companion:
    | Pick<CliCompanionDto, 'healthCheckCommand' | 'authCheckCommand' | 'modelsCommand'>
    | null
    | undefined,
): string[] | undefined {
  if (!companion) return undefined;
  return (
    parseSafeCommandTokens(companion.healthCheckCommand) ??
    parseSafeCommandTokens(companion.authCheckCommand) ??
    parseSafeCommandTokens(companion.modelsCommand)
  );
}

function toIsoStringSafe(value: Date | string | null | undefined, fallback: Date): string {
  if (!value) return fallback.toISOString();
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? fallback.toISOString() : d.toISOString();
}

function rowToDto(row: CliCompanionRow): CliCompanionDto {
  const now = new Date();
  return {
    id: row.id,
    name: row.name,
    binary: row.binary,
    installCommand: row.installCommand ?? null,
    installCommandWindows: row.installCommandWindows ?? null,
    requiredRunnerLabels: Array.isArray(row.requiredRunnerLabels)
      ? dedupeRunnerLabels(row.requiredRunnerLabels)
      : [],
    loginCommand: row.loginCommand ?? null,
    authCheckCommand: row.authCheckCommand ?? null,
    modelsCommand: row.modelsCommand ?? null,
    healthCheckCommand: row.healthCheckCommand ?? null,
    quotaCommand: row.quotaCommand ?? null,
    quotaRegex: row.quotaRegex ?? null,
    quotaLabel: row.quotaLabel ?? null,
    quotaUnit: row.quotaUnit ?? null,
    stateDirs: Array.isArray(row.stateDirs) ? row.stateDirs : [],
    enabled: Boolean(row.enabled),
    createdAt: toIsoStringSafe(row.createdAt, now),
    updatedAt: toIsoStringSafe(row.updatedAt, now),
  };
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: string; cause?: { code?: string } };
  return candidate.code === '23505' || candidate.cause?.code === '23505';
}

function dedupeStateDirs(dirs: string[]): string[] {
  return Array.from(new Set(dirs.map((d) => d.trim()).filter(Boolean)));
}

function dedupeRunnerLabels(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const label of labels) {
    const trimmed = label.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export class DrizzleCliCompanionStore implements CliCompanionStore {
  constructor(private readonly db: Database) {}

  async list(): Promise<CliCompanionDto[]> {
    const rows = await this.db
      .select()
      .from(cliCompanions)
      .orderBy(asc(cliCompanions.name));
    return rows.map(rowToDto);
  }

  async getById(id: string): Promise<CliCompanionDto | null> {
    const rows = await this.db
      .select()
      .from(cliCompanions)
      .where(eq(cliCompanions.id, id))
      .limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }

  async create(input: CreateCliCompanionBody): Promise<CliCompanionDto> {
    const id = input.id ?? randomUUID();
    const now = new Date();
    try {
      const inserted = await this.db
        .insert(cliCompanions)
        .values({
          id,
          name: input.name,
          binary: input.binary,
          installCommand: input.installCommand ?? null,
          installCommandWindows: input.installCommandWindows ?? null,
          requiredRunnerLabels: dedupeRunnerLabels(input.requiredRunnerLabels ?? []),
          loginCommand: input.loginCommand ?? null,
          authCheckCommand: input.authCheckCommand ?? null,
          modelsCommand: input.modelsCommand ?? null,
          healthCheckCommand: input.healthCheckCommand ?? null,
          quotaCommand: input.quotaCommand ?? null,
          quotaRegex: input.quotaRegex ?? null,
          quotaLabel: input.quotaLabel ?? null,
          quotaUnit: input.quotaUnit ?? null,
          stateDirs: dedupeStateDirs(input.stateDirs ?? []),
          enabled: input.enabled ?? true,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      const row = inserted[0];
      if (!row) {
        throw new Error('Failed to create CLI companion');
      }
      return rowToDto(row);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new CompanionConflictError(`CLI companion "${input.name}" already exists`);
      }
      throw err;
    }
  }

  async update(id: string, input: UpdateCliCompanionBody): Promise<CliCompanionDto | null> {
    const patch: Partial<typeof cliCompanions.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (input.name !== undefined) patch.name = input.name;
    if (input.binary !== undefined) patch.binary = input.binary;
    if (input.installCommand !== undefined) patch.installCommand = input.installCommand;
    if (input.installCommandWindows !== undefined) {
      patch.installCommandWindows = input.installCommandWindows;
    }
    if (input.requiredRunnerLabels !== undefined) {
      patch.requiredRunnerLabels = dedupeRunnerLabels(input.requiredRunnerLabels);
    }
    if (input.loginCommand !== undefined) patch.loginCommand = input.loginCommand;
    if (input.authCheckCommand !== undefined) patch.authCheckCommand = input.authCheckCommand;
    if (input.modelsCommand !== undefined) patch.modelsCommand = input.modelsCommand;
    if (input.healthCheckCommand !== undefined) {
      patch.healthCheckCommand = input.healthCheckCommand;
    }
    if (input.quotaCommand !== undefined) patch.quotaCommand = input.quotaCommand;
    if (input.quotaRegex !== undefined) patch.quotaRegex = input.quotaRegex;
    if (input.quotaLabel !== undefined) patch.quotaLabel = input.quotaLabel;
    if (input.quotaUnit !== undefined) patch.quotaUnit = input.quotaUnit;
    if (input.stateDirs !== undefined) patch.stateDirs = dedupeStateDirs(input.stateDirs);
    if (input.enabled !== undefined) patch.enabled = input.enabled;

    try {
      const updated = await this.db
        .update(cliCompanions)
        .set(patch)
        .where(eq(cliCompanions.id, id))
        .returning();
      return updated[0] ? rowToDto(updated[0]) : null;
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new CompanionConflictError(`CLI companion "${input.name}" already exists`);
      }
      throw err;
    }
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(cliCompanions)
      .where(eq(cliCompanions.id, id))
      .returning({ id: cliCompanions.id });
    return deleted.length > 0;
  }
}

export class InMemoryCliCompanionStore implements CliCompanionStore {
  private readonly rows = new Map<string, CliCompanionRow>();

  async list(): Promise<CliCompanionDto[]> {
    return Array.from(this.rows.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(rowToDto);
  }

  async getById(id: string): Promise<CliCompanionDto | null> {
    const row = this.rows.get(id);
    return row ? rowToDto(row) : null;
  }

  async create(input: CreateCliCompanionBody): Promise<CliCompanionDto> {
    const id = input.id ?? randomUUID();
    if (this.rows.has(id)) {
      throw new CompanionConflictError(`CLI companion with id "${id}" already exists`);
    }
    for (const existing of this.rows.values()) {
      if (existing.name === input.name) {
        throw new CompanionConflictError(`CLI companion "${input.name}" already exists`);
      }
    }
    const now = new Date();
    const row: CliCompanionRow = {
      id,
      name: input.name,
      binary: input.binary,
      installCommand: input.installCommand ?? null,
      installCommandWindows: input.installCommandWindows ?? null,
      requiredRunnerLabels: dedupeRunnerLabels(input.requiredRunnerLabels ?? []),
      loginCommand: input.loginCommand ?? null,
      authCheckCommand: input.authCheckCommand ?? null,
      modelsCommand: input.modelsCommand ?? null,
      healthCheckCommand: input.healthCheckCommand ?? null,
      quotaCommand: input.quotaCommand ?? null,
      quotaRegex: input.quotaRegex ?? null,
      quotaLabel: input.quotaLabel ?? null,
      quotaUnit: input.quotaUnit ?? null,
      stateDirs: dedupeStateDirs(input.stateDirs ?? []),
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(id, row);
    return rowToDto(row);
  }

  async update(id: string, input: UpdateCliCompanionBody): Promise<CliCompanionDto | null> {
    const existing = this.rows.get(id);
    if (!existing) return null;
    if (input.name !== undefined && input.name !== existing.name) {
      for (const other of this.rows.values()) {
        if (other.id !== id && other.name === input.name) {
          throw new CompanionConflictError(`CLI companion "${input.name}" already exists`);
        }
      }
    }
    const updated: CliCompanionRow = {
      ...existing,
      name: input.name ?? existing.name,
      binary: input.binary ?? existing.binary,
      installCommand:
        input.installCommand !== undefined ? input.installCommand : existing.installCommand,
      installCommandWindows:
        input.installCommandWindows !== undefined
          ? input.installCommandWindows
          : existing.installCommandWindows,
      requiredRunnerLabels:
        input.requiredRunnerLabels !== undefined
          ? dedupeRunnerLabels(input.requiredRunnerLabels)
          : existing.requiredRunnerLabels,
      loginCommand: input.loginCommand !== undefined ? input.loginCommand : existing.loginCommand,
      authCheckCommand:
        input.authCheckCommand !== undefined ? input.authCheckCommand : existing.authCheckCommand,
      modelsCommand:
        input.modelsCommand !== undefined ? input.modelsCommand : existing.modelsCommand,
      healthCheckCommand:
        input.healthCheckCommand !== undefined
          ? input.healthCheckCommand
          : existing.healthCheckCommand,
      quotaCommand: input.quotaCommand !== undefined ? input.quotaCommand : existing.quotaCommand,
      quotaRegex: input.quotaRegex !== undefined ? input.quotaRegex : existing.quotaRegex,
      quotaLabel: input.quotaLabel !== undefined ? input.quotaLabel : existing.quotaLabel,
      quotaUnit: input.quotaUnit !== undefined ? input.quotaUnit : existing.quotaUnit,
      stateDirs:
        input.stateDirs !== undefined ? dedupeStateDirs(input.stateDirs) : existing.stateDirs,
      enabled: input.enabled ?? existing.enabled,
      updatedAt: new Date(),
    };
    this.rows.set(id, updated);
    return rowToDto(updated);
  }

  async delete(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }
}
