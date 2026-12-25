import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  MCP_KEY_PREFIX,
  McpKeyScopeSchema,
  type DelegatedToolAllowlist,
  type McpKey,
  type McpKeyScope,
} from '@agentmesh/shared';
import { asc, eq } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { mcpKeys, type McpKeyRow } from '../db/schema.js';
import { constantTimeEqual } from './auth.js';

export type McpKeyDto = McpKey;

export interface CreateMcpKeyResult {
  mcpKey: McpKeyDto;
  /** Raw key — shown exactly once at creation; only the SHA-256 hash is persisted. */
  key: string;
}

export class McpKeyConflictError extends Error {
  readonly code = 'MCP_KEY_NAME_CONFLICT';
  readonly statusCode = 409;

  constructor(name: string) {
    super(`MCP key named "${name}" already exists`);
    this.name = 'McpKeyConflictError';
  }
}

/** Thrown when a scope list is empty or contains unknown scopes. */
export class McpKeyValidationError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'McpKeyValidationError';
  }
}

export interface CreateMcpKeyOptions {
  /** Non-empty subset of {@link MCP_KEY_SCOPES}. */
  scopes: readonly string[];
  /** Defaults to true. */
  enabled?: boolean;
  /** `null` / `[]` = all projects; otherwise a project allowlist. */
  allowedProjectIds?: readonly string[] | null;
  /** Fail-closed list of delegated MCP server IDs (defaults to `[]`). */
  allowedDelegatedServerIds?: readonly string[];
  /** Optional per-server tool allowlist; omitted key = all server tools, `[]` = none. */
  delegatedToolAllowlist?: DelegatedToolAllowlist | null;
  expiresAt?: Date | null;
}

export interface UpdateMcpKeyOptions {
  name?: string;
  enabled?: boolean;
  /** Non-empty subset of scopes; replaces the stored set wholesale. */
  scopes?: readonly string[];
  allowedProjectIds?: readonly string[] | null;
  allowedDelegatedServerIds?: readonly string[];
  delegatedToolAllowlist?: DelegatedToolAllowlist | null;
  expiresAt?: Date | null;
  /** One-way revoke: sets `revokedAt`. Revoked keys never authenticate again. */
  revoked?: boolean;
}

export interface McpKeyStore {
  list(): Promise<McpKeyDto[]>;
  getById(id: string): Promise<McpKeyDto | null>;
  create(name: string, options: CreateMcpKeyOptions): Promise<CreateMcpKeyResult>;
  update(id: string, options: UpdateMcpKeyOptions): Promise<McpKeyDto | null>;
  delete(id: string): Promise<boolean>;
  /**
   * Resolves a raw `amm_...` key to its DTO. Returns `null` for unknown keys,
   * keys without the `amm_` prefix, disabled keys, revoked keys, and expired
   * keys (`expiresAt <= now`).
   */
  verifyKey(rawKey: string, now?: Date): Promise<McpKeyDto | null>;
  recordUsage(id: string): Promise<void>;
}

/** Trims, de-duplicates, and validates a scope list; throws on empty/unknown. */
function normalizeScopes(values: readonly string[] | undefined): McpKeyScope[] {
  if (!values || values.length === 0) {
    throw new McpKeyValidationError('At least one scope is required.');
  }
  const seen = new Set<string>();
  const normalized: McpKeyScope[] = [];
  for (const value of values) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    const parsed = McpKeyScopeSchema.safeParse(trimmed);
    if (!parsed.success) {
      throw new McpKeyValidationError(`Unknown MCP key scope "${trimmed}".`);
    }
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data);
      normalized.push(parsed.data);
    }
  }
  return normalized;
}

/**
 * Optional project allowlist normalization: `undefined` leaves untouched
 * (create) / preserves (update); an empty array normalizes to `null` so an
 * accidental empty allowlist never silently locks a key out of every project.
 */
function normalizeProjectList(values: readonly string[] | null | undefined): string[] | null {
  if (values === undefined || values === null) return null;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized.length > 0 ? normalized : null;
}

/** Fail-closed list of delegated server IDs (`undefined` / empty -> `[]`). */
function normalizeDelegatedServerIds(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      normalized.push(trimmed);
    }
  }
  return normalized;
}

/**
 * Normalizes a per-server tool allowlist map. Preserves explicit empty arrays
 * (`[]` means zero tools allowed for that server) while omitting `null`/`undefined`.
 */
function normalizeDelegatedToolAllowlist(
  allowlist: DelegatedToolAllowlist | null | undefined,
): DelegatedToolAllowlist | null {
  if (allowlist === undefined || allowlist === null) return null;
  const result: DelegatedToolAllowlist = {};
  for (const [serverId, tools] of Object.entries(allowlist)) {
    const trimmedId = serverId.trim();
    if (!trimmedId) continue;
    const seen = new Set<string>();
    const normalized: string[] = [];
    for (const tool of tools) {
      const trimmedTool = tool.trim();
      if (trimmedTool && !seen.has(trimmedTool)) {
        seen.add(trimmedTool);
        normalized.push(trimmedTool);
      }
    }
    result[trimmedId] = normalized;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function hashMcpKey(rawKey: string): string {
  return createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

function generateMcpKey(): {
  key: string;
  keyHash: string;
  keyPrefix: string;
} {
  const key = `${MCP_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
  return {
    key,
    keyHash: hashMcpKey(key),
    keyPrefix: `${key.slice(0, 12)}…`,
  };
}

function rowToDto(row: McpKeyRow): McpKeyDto {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    enabled: row.enabled,
    scopes: row.scopes ?? [],
    allowedProjectIds: row.allowedProjectIds ?? null,
    allowedDelegatedServerIds: row.allowedDelegatedServerIds ?? [],
    delegatedToolAllowlist: row.delegatedToolAllowlist ?? null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: string; cause?: { code?: string } };
  return candidate.code === '23505' || candidate.cause?.code === '23505';
}

function isAuthenticatable(row: McpKeyRow, now: Date): boolean {
  if (!row.enabled || row.revokedAt) return false;
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return false;
  return true;
}

export class DrizzleMcpKeyStore implements McpKeyStore {
  constructor(private readonly db: Database) {}

  async list(): Promise<McpKeyDto[]> {
    const rows = await this.db
      .select()
      .from(mcpKeys)
      .orderBy(asc(mcpKeys.name));
    return rows.map(rowToDto);
  }

  async getById(id: string): Promise<McpKeyDto | null> {
    const rows = await this.db
      .select()
      .from(mcpKeys)
      .where(eq(mcpKeys.id, id))
      .limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }

  async create(name: string, options: CreateMcpKeyOptions): Promise<CreateMcpKeyResult> {
    const trimmedName = name.trim();
    const scopes = normalizeScopes(options.scopes);
    const id = `mkey_${randomUUID()}`;
    const now = new Date();
    const { key, keyHash, keyPrefix } = generateMcpKey();

    try {
      const inserted = await this.db
        .insert(mcpKeys)
        .values({
          id,
          name: trimmedName,
          keyHash,
          keyPrefix,
          enabled: options.enabled ?? true,
          scopes,
          allowedProjectIds: normalizeProjectList(options.allowedProjectIds),
          allowedDelegatedServerIds: normalizeDelegatedServerIds(options.allowedDelegatedServerIds),
          delegatedToolAllowlist: normalizeDelegatedToolAllowlist(options.delegatedToolAllowlist),
          expiresAt: options.expiresAt ?? null,
          lastUsedAt: null,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const row = inserted[0];
      if (!row) {
        throw new Error('Failed to create MCP key');
      }
      return { mcpKey: rowToDto(row), key };
    } catch (err) {
      if (err instanceof McpKeyValidationError) throw err;
      if (isPgUniqueViolation(err)) {
        throw new McpKeyConflictError(trimmedName);
      }
      throw err;
    }
  }

  async update(id: string, options: UpdateMcpKeyOptions): Promise<McpKeyDto | null> {
    const patch: Partial<typeof mcpKeys.$inferInsert> = { updatedAt: new Date() };
    if (options.name !== undefined) {
      patch.name = options.name.trim();
    }
    if (options.enabled !== undefined) {
      patch.enabled = Boolean(options.enabled);
    }
    if (options.scopes !== undefined) {
      patch.scopes = normalizeScopes(options.scopes);
    }
    if (options.allowedProjectIds !== undefined) {
      patch.allowedProjectIds = normalizeProjectList(options.allowedProjectIds);
    }
    if (options.allowedDelegatedServerIds !== undefined) {
      patch.allowedDelegatedServerIds = normalizeDelegatedServerIds(
        options.allowedDelegatedServerIds,
      );
    }
    if (options.delegatedToolAllowlist !== undefined) {
      patch.delegatedToolAllowlist = normalizeDelegatedToolAllowlist(
        options.delegatedToolAllowlist,
      );
    }
    if (options.expiresAt !== undefined) {
      patch.expiresAt = options.expiresAt;
    }
    if (options.revoked === true) {
      patch.revokedAt = new Date();
      patch.enabled = false;
    }

    try {
      const updated = await this.db
        .update(mcpKeys)
        .set(patch)
        .where(eq(mcpKeys.id, id))
        .returning();
      return updated[0] ? rowToDto(updated[0]) : null;
    } catch (err) {
      if (err instanceof McpKeyValidationError) throw err;
      if (isPgUniqueViolation(err)) {
        throw new McpKeyConflictError(typeof patch.name === 'string' ? patch.name : id);
      }
      throw err;
    }
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(mcpKeys)
      .where(eq(mcpKeys.id, id))
      .returning({ id: mcpKeys.id });
    return deleted.length > 0;
  }

  async verifyKey(rawKey: string, now: Date = new Date()): Promise<McpKeyDto | null> {
    const trimmed = rawKey.trim();
    if (!trimmed.startsWith(MCP_KEY_PREFIX)) return null;
    const candidateHash = hashMcpKey(trimmed);
    const rows = await this.db
      .select()
      .from(mcpKeys)
      .where(eq(mcpKeys.keyHash, candidateHash))
      .limit(1);
    const row = rows[0];
    if (!row || !constantTimeEqual(row.keyHash, candidateHash)) {
      return null;
    }
    if (!isAuthenticatable(row, now)) {
      return null;
    }
    return rowToDto(row);
  }

  async recordUsage(id: string): Promise<void> {
    await this.db
      .update(mcpKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(mcpKeys.id, id));
  }
}

export class InMemoryMcpKeyStore implements McpKeyStore {
  private readonly items = new Map<string, McpKeyRow>();

  async list(): Promise<McpKeyDto[]> {
    return Array.from(this.items.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(rowToDto);
  }

  async getById(id: string): Promise<McpKeyDto | null> {
    const row = this.items.get(id);
    return row ? rowToDto(row) : null;
  }

  async create(name: string, options: CreateMcpKeyOptions): Promise<CreateMcpKeyResult> {
    const trimmedName = name.trim();
    const scopes = normalizeScopes(options.scopes);
    for (const existing of this.items.values()) {
      if (existing.name.toLowerCase() === trimmedName.toLowerCase()) {
        throw new McpKeyConflictError(trimmedName);
      }
    }

    const id = `mkey_${randomUUID()}`;
    const now = new Date();
    const { key, keyHash, keyPrefix } = generateMcpKey();
    const row: McpKeyRow = {
      id,
      name: trimmedName,
      keyHash,
      keyPrefix,
      enabled: options.enabled ?? true,
      scopes,
      allowedProjectIds: normalizeProjectList(options.allowedProjectIds),
      allowedDelegatedServerIds: normalizeDelegatedServerIds(options.allowedDelegatedServerIds),
      delegatedToolAllowlist: normalizeDelegatedToolAllowlist(options.delegatedToolAllowlist),
      expiresAt: options.expiresAt ?? null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.items.set(id, row);
    return { mcpKey: rowToDto(row), key };
  }

  async update(id: string, options: UpdateMcpKeyOptions): Promise<McpKeyDto | null> {
    const existing = this.items.get(id);
    if (!existing) return null;
    if (options.name !== undefined) {
      const trimmedName = options.name.trim();
      for (const other of this.items.values()) {
        if (other.id !== id && other.name.toLowerCase() === trimmedName.toLowerCase()) {
          throw new McpKeyConflictError(trimmedName);
        }
      }
      existing.name = trimmedName;
    }
    if (options.enabled !== undefined) {
      existing.enabled = Boolean(options.enabled);
    }
    if (options.scopes !== undefined) {
      existing.scopes = normalizeScopes(options.scopes);
    }
    if (options.allowedProjectIds !== undefined) {
      existing.allowedProjectIds = normalizeProjectList(options.allowedProjectIds);
    }
    if (options.allowedDelegatedServerIds !== undefined) {
      existing.allowedDelegatedServerIds = normalizeDelegatedServerIds(
        options.allowedDelegatedServerIds,
      );
    }
    if (options.delegatedToolAllowlist !== undefined) {
      existing.delegatedToolAllowlist = normalizeDelegatedToolAllowlist(
        options.delegatedToolAllowlist,
      );
    }
    if (options.expiresAt !== undefined) {
      existing.expiresAt = options.expiresAt;
    }
    if (options.revoked === true) {
      existing.revokedAt = new Date();
      existing.enabled = false;
    }
    existing.updatedAt = new Date();
    return rowToDto(existing);
  }

  async delete(id: string): Promise<boolean> {
    return this.items.delete(id);
  }

  async verifyKey(rawKey: string, now: Date = new Date()): Promise<McpKeyDto | null> {
    const trimmed = rawKey.trim();
    if (!trimmed.startsWith(MCP_KEY_PREFIX)) return null;
    const candidateHash = hashMcpKey(trimmed);
    for (const row of this.items.values()) {
      if (constantTimeEqual(row.keyHash, candidateHash)) {
        if (!isAuthenticatable(row, now)) {
          return null;
        }
        return rowToDto(row);
      }
    }
    return null;
  }

  async recordUsage(id: string): Promise<void> {
    const existing = this.items.get(id);
    if (!existing) return;
    existing.lastUsedAt = new Date();
  }
}