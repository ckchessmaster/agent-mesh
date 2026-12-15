import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { RunnerToken } from '@agentmesh/shared';
import { asc, eq } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { runnerTokens, type RunnerTokenRow } from '../db/schema.js';
import { constantTimeEqual } from '../security/auth.js';

export type RunnerTokenDto = RunnerToken;

export interface CreateRunnerTokenResult {
  runnerToken: RunnerTokenDto;
  token: string;
}

export class RunnerTokenConflictError extends Error {
  readonly code = 'RUNNER_TOKEN_NAME_CONFLICT';
  readonly statusCode = 409;

  constructor(name: string) {
    super(`Runner token named "${name}" already exists`);
    this.name = 'RunnerTokenConflictError';
  }
}

/**
 * Per-token scheduling overrides. `undefined` leaves an override untouched
 * (on update) or unset (on create); `null` clears the override back to the
 * runner's `.env` / `runner_hello` default.
 */
export interface RunnerTokenOverridesInput {
  labels?: readonly string[] | null;
  priority?: number | null;
  dedicated?: boolean | null;
  agentExecution?: boolean | null;
  gpuInference?: boolean | null;
}

export interface RunnerTokenStore {
  list(): Promise<RunnerTokenDto[]>;
  getById(id: string): Promise<RunnerTokenDto | null>;
  create(
    name: string,
    overrides?: RunnerTokenOverridesInput,
  ): Promise<CreateRunnerTokenResult>;
  update(id: string, overrides: RunnerTokenOverridesInput): Promise<RunnerTokenDto | null>;
  delete(id: string): Promise<boolean>;
  verifyToken(rawToken: string): Promise<RunnerTokenDto | null>;
  recordUsage(id: string, runnerId: string): Promise<void>;
}

function normalizeTokenLabels(labels: readonly string[] | null | undefined): string[] | null {
  if (labels === undefined || labels === null) return null;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const label of labels) {
    const trimmed = label.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

function normalizeTokenPriority(priority: number | null | undefined): number | null | undefined {
  if (priority === undefined) return undefined;
  if (priority === null) return null;
  if (!Number.isFinite(priority)) return undefined;
  const clamped = Math.max(0, Math.min(1000, Math.trunc(priority)));
  return clamped;
}

function normalizeTokenDedicated(
  dedicated: boolean | null | undefined,
): boolean | null | undefined {
  if (dedicated === undefined) return undefined;
  if (dedicated === null) return null;
  return Boolean(dedicated);
}

function normalizeTokenAgentExecution(
  agentExecution: boolean | null | undefined,
): boolean | null | undefined {
  if (agentExecution === undefined) return undefined;
  if (agentExecution === null) return null;
  return Boolean(agentExecution);
}

function hashRunnerToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

function generateRunnerToken(): {
  token: string;
  tokenHash: string;
  tokenPrefix: string;
} {
  const token = `amr_${randomBytes(24).toString('base64url')}`;
  return {
    token,
    tokenHash: hashRunnerToken(token),
    tokenPrefix: `${token.slice(0, 12)}…`,
  };
}

function rowToDto(row: RunnerTokenRow): RunnerTokenDto {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    labels: row.labels ?? null,
    priority: row.priority ?? null,
    dedicated: row.dedicated ?? null,
    agentExecution: row.agentExecution ?? null,
    gpuInference: row.gpuInference ?? null,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    lastRunnerId: row.lastRunnerId ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: string; cause?: { code?: string } };
  return candidate.code === '23505' || candidate.cause?.code === '23505';
}

export class DrizzleRunnerTokenStore implements RunnerTokenStore {
  constructor(private readonly db: Database) {}

  async list(): Promise<RunnerTokenDto[]> {
    const rows = await this.db
      .select()
      .from(runnerTokens)
      .orderBy(asc(runnerTokens.name));
    return rows.map(rowToDto);
  }

  async getById(id: string): Promise<RunnerTokenDto | null> {
    const rows = await this.db
      .select()
      .from(runnerTokens)
      .where(eq(runnerTokens.id, id))
      .limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }

  async create(
    name: string,
    overrides: RunnerTokenOverridesInput = {},
  ): Promise<CreateRunnerTokenResult> {
    const trimmedName = name.trim();
    const id = `rtok_${randomUUID()}`;
    const now = new Date();
    const { token, tokenHash, tokenPrefix } = generateRunnerToken();
    const normalizedLabels = normalizeTokenLabels(overrides.labels);
    const normalizedPriority = normalizeTokenPriority(overrides.priority) ?? null;
    const normalizedDedicated = normalizeTokenDedicated(overrides.dedicated) ?? null;
    const normalizedAgentExecution = normalizeTokenAgentExecution(overrides.agentExecution) ?? null;
    const normalizedGpuInference = normalizeTokenAgentExecution(overrides.gpuInference) ?? null;

    try {
      const inserted = await this.db
        .insert(runnerTokens)
        .values({
          id,
          name: trimmedName,
          tokenHash,
          tokenPrefix,
          labels: normalizedLabels,
          priority: normalizedPriority,
          dedicated: normalizedDedicated,
          agentExecution: normalizedAgentExecution,
          gpuInference: normalizedGpuInference,
          lastUsedAt: null,
          lastRunnerId: null,
          createdAt: now,
        })
        .returning();

      const row = inserted[0];
      if (!row) {
        throw new Error('Failed to create runner token');
      }
      return {
        runnerToken: rowToDto(row),
        token,
      };
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new RunnerTokenConflictError(trimmedName);
      }
      throw err;
    }
  }

  async update(
    id: string,
    overrides: RunnerTokenOverridesInput,
  ): Promise<RunnerTokenDto | null> {
    const patch: Partial<typeof runnerTokens.$inferInsert> = {};
    if (overrides.labels !== undefined) {
      patch.labels = normalizeTokenLabels(overrides.labels);
    }
    if (overrides.priority !== undefined) {
      patch.priority = normalizeTokenPriority(overrides.priority) ?? null;
    }
    if (overrides.dedicated !== undefined) {
      patch.dedicated = normalizeTokenDedicated(overrides.dedicated) ?? null;
    }
    if (overrides.agentExecution !== undefined) {
      patch.agentExecution = normalizeTokenAgentExecution(overrides.agentExecution) ?? null;
    }
    if (overrides.gpuInference !== undefined) {
      patch.gpuInference = normalizeTokenAgentExecution(overrides.gpuInference) ?? null;
    }
    if (Object.keys(patch).length === 0) {
      return this.getById(id);
    }
    const updated = await this.db
      .update(runnerTokens)
      .set(patch)
      .where(eq(runnerTokens.id, id))
      .returning();
    return updated[0] ? rowToDto(updated[0]) : null;
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(runnerTokens)
      .where(eq(runnerTokens.id, id))
      .returning({ id: runnerTokens.id });
    return deleted.length > 0;
  }

  async verifyToken(rawToken: string): Promise<RunnerTokenDto | null> {
    const trimmed = rawToken.trim();
    if (!trimmed) return null;
    const candidateHash = hashRunnerToken(trimmed);
    const rows = await this.db
      .select()
      .from(runnerTokens)
      .where(eq(runnerTokens.tokenHash, candidateHash))
      .limit(1);
    const row = rows[0];
    if (!row || !constantTimeEqual(row.tokenHash, candidateHash)) {
      return null;
    }
    return rowToDto(row);
  }

  async recordUsage(id: string, runnerId: string): Promise<void> {
    await this.db
      .update(runnerTokens)
      .set({
        lastUsedAt: new Date(),
        lastRunnerId: runnerId,
      })
      .where(eq(runnerTokens.id, id));
  }
}

export class InMemoryRunnerTokenStore implements RunnerTokenStore {
  private readonly items = new Map<string, RunnerTokenRow>();

  async list(): Promise<RunnerTokenDto[]> {
    return Array.from(this.items.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(rowToDto);
  }

  async getById(id: string): Promise<RunnerTokenDto | null> {
    const row = this.items.get(id);
    return row ? rowToDto(row) : null;
  }

  async create(
    name: string,
    overrides: RunnerTokenOverridesInput = {},
  ): Promise<CreateRunnerTokenResult> {
    const trimmedName = name.trim();
    for (const existing of this.items.values()) {
      if (existing.name.toLowerCase() === trimmedName.toLowerCase()) {
        throw new RunnerTokenConflictError(trimmedName);
      }
    }

    const id = `rtok_${randomUUID()}`;
    const now = new Date();
    const { token, tokenHash, tokenPrefix } = generateRunnerToken();
    const row: RunnerTokenRow = {
      id,
      name: trimmedName,
      tokenHash,
      tokenPrefix,
      labels: normalizeTokenLabels(overrides.labels),
      priority: normalizeTokenPriority(overrides.priority) ?? null,
      dedicated: normalizeTokenDedicated(overrides.dedicated) ?? null,
      agentExecution: normalizeTokenAgentExecution(overrides.agentExecution) ?? null,
      gpuInference: normalizeTokenAgentExecution(overrides.gpuInference) ?? null,
      lastUsedAt: null,
      lastRunnerId: null,
      createdAt: now,
    };
    this.items.set(id, row);
    return {
      runnerToken: rowToDto(row),
      token,
    };
  }

  async update(
    id: string,
    overrides: RunnerTokenOverridesInput,
  ): Promise<RunnerTokenDto | null> {
    const existing = this.items.get(id);
    if (!existing) return null;
    if (overrides.labels !== undefined) {
      existing.labels = normalizeTokenLabels(overrides.labels);
    }
    if (overrides.priority !== undefined) {
      existing.priority = normalizeTokenPriority(overrides.priority) ?? null;
    }
    if (overrides.dedicated !== undefined) {
      existing.dedicated = normalizeTokenDedicated(overrides.dedicated) ?? null;
    }
    if (overrides.agentExecution !== undefined) {
      existing.agentExecution = normalizeTokenAgentExecution(overrides.agentExecution) ?? null;
    }
    if (overrides.gpuInference !== undefined) {
      existing.gpuInference = normalizeTokenAgentExecution(overrides.gpuInference) ?? null;
    }
    return rowToDto(existing);
  }

  async delete(id: string): Promise<boolean> {
    return this.items.delete(id);
  }

  async verifyToken(rawToken: string): Promise<RunnerTokenDto | null> {
    const trimmed = rawToken.trim();
    if (!trimmed) return null;
    const candidateHash = hashRunnerToken(trimmed);
    for (const row of this.items.values()) {
      if (constantTimeEqual(row.tokenHash, candidateHash)) {
        return rowToDto(row);
      }
    }
    return null;
  }

  async recordUsage(id: string, runnerId: string): Promise<void> {
    const existing = this.items.get(id);
    if (!existing) return;
    existing.lastUsedAt = new Date();
    existing.lastRunnerId = runnerId;
  }
}
