import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { API_KEY_PREFIX, type ApiKey } from '@agentmesh/shared';
import { asc, eq } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { apiKeys, type ApiKeyRow } from '../db/schema.js';
import { constantTimeEqual } from './auth.js';

export type ApiKeyDto = ApiKey;

export interface CreateApiKeyResult {
  apiKey: ApiKeyDto;
  /** Raw key — shown exactly once at creation; only the SHA-256 hash is persisted. */
  key: string;
}

export class ApiKeyConflictError extends Error {
  readonly code = 'API_KEY_NAME_CONFLICT';
  readonly statusCode = 409;

  constructor(name: string) {
    super(`API key named "${name}" already exists`);
    this.name = 'ApiKeyConflictError';
  }
}

/**
 * Optional scoping allowlists. `undefined` leaves a scope untouched (update)
 * or unset (create); `null` clears it back to unrestricted. An empty array is
 * normalized to `null` so an accidental empty scope never locks a key out.
 */
export interface ApiKeyScopeInput {
  allowedProviderIds?: readonly string[] | null;
  allowedModels?: readonly string[] | null;
}

export interface CreateApiKeyOptions extends ApiKeyScopeInput {
  /** Defaults to true. */
  enabled?: boolean;
}

export interface UpdateApiKeyOptions extends ApiKeyScopeInput {
  name?: string;
  enabled?: boolean;
  /** One-way revoke: sets `revokedAt`. Revoked keys never authenticate again. */
  revoked?: boolean;
}

export interface ApiKeyStore {
  list(): Promise<ApiKeyDto[]>;
  getById(id: string): Promise<ApiKeyDto | null>;
  create(name: string, options?: CreateApiKeyOptions): Promise<CreateApiKeyResult>;
  update(id: string, options: UpdateApiKeyOptions): Promise<ApiKeyDto | null>;
  delete(id: string): Promise<boolean>;
  /**
   * Resolves a raw `am_...` key to its DTO. Returns `null` for unknown,
   * disabled, or revoked keys.
   */
  verifyKey(rawKey: string): Promise<ApiKeyDto | null>;
  recordUsage(id: string): Promise<void>;
}

function normalizeScopeList(values: readonly string[] | null | undefined): string[] | null {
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

function hashApiKey(rawKey: string): string {
  return createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

function generateApiKey(): {
  key: string;
  keyHash: string;
  keyPrefix: string;
} {
  const key = `${API_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
  return {
    key,
    keyHash: hashApiKey(key),
    keyPrefix: `${key.slice(0, 12)}…`,
  };
}

function rowToDto(row: ApiKeyRow): ApiKeyDto {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    enabled: row.enabled,
    allowedProviderIds: row.allowedProviderIds ?? null,
    allowedModels: row.allowedModels ?? null,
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

function isAuthenticatable(row: ApiKeyRow): boolean {
  return row.enabled && !row.revokedAt;
}

export class DrizzleApiKeyStore implements ApiKeyStore {
  constructor(private readonly db: Database) {}

  async list(): Promise<ApiKeyDto[]> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .orderBy(asc(apiKeys.name));
    return rows.map(rowToDto);
  }

  async getById(id: string): Promise<ApiKeyDto | null> {
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.id, id))
      .limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }

  async create(name: string, options: CreateApiKeyOptions = {}): Promise<CreateApiKeyResult> {
    const trimmedName = name.trim();
    const id = `akey_${randomUUID()}`;
    const now = new Date();
    const { key, keyHash, keyPrefix } = generateApiKey();

    try {
      const inserted = await this.db
        .insert(apiKeys)
        .values({
          id,
          name: trimmedName,
          keyHash,
          keyPrefix,
          enabled: options.enabled ?? true,
          allowedProviderIds:
            options.allowedProviderIds === undefined
              ? null
              : normalizeScopeList(options.allowedProviderIds),
          allowedModels:
            options.allowedModels === undefined ? null : normalizeScopeList(options.allowedModels),
          lastUsedAt: null,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const row = inserted[0];
      if (!row) {
        throw new Error('Failed to create API key');
      }
      return { apiKey: rowToDto(row), key };
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new ApiKeyConflictError(trimmedName);
      }
      throw err;
    }
  }

  async update(id: string, options: UpdateApiKeyOptions): Promise<ApiKeyDto | null> {
    const patch: Partial<typeof apiKeys.$inferInsert> = { updatedAt: new Date() };
    if (options.name !== undefined) {
      patch.name = options.name.trim();
    }
    if (options.enabled !== undefined) {
      patch.enabled = Boolean(options.enabled);
    }
    if (options.allowedProviderIds !== undefined) {
      patch.allowedProviderIds = normalizeScopeList(options.allowedProviderIds);
    }
    if (options.allowedModels !== undefined) {
      patch.allowedModels = normalizeScopeList(options.allowedModels);
    }
    if (options.revoked === true) {
      patch.revokedAt = new Date();
      patch.enabled = false;
    }

    try {
      const updated = await this.db
        .update(apiKeys)
        .set(patch)
        .where(eq(apiKeys.id, id))
        .returning();
      return updated[0] ? rowToDto(updated[0]) : null;
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new ApiKeyConflictError(typeof patch.name === 'string' ? patch.name : id);
      }
      throw err;
    }
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(apiKeys)
      .where(eq(apiKeys.id, id))
      .returning({ id: apiKeys.id });
    return deleted.length > 0;
  }

  async verifyKey(rawKey: string): Promise<ApiKeyDto | null> {
    const trimmed = rawKey.trim();
    if (!trimmed) return null;
    const candidateHash = hashApiKey(trimmed);
    const rows = await this.db
      .select()
      .from(apiKeys)
      .where(eq(apiKeys.keyHash, candidateHash))
      .limit(1);
    const row = rows[0];
    if (!row || !constantTimeEqual(row.keyHash, candidateHash)) {
      return null;
    }
    if (!isAuthenticatable(row)) {
      return null;
    }
    return rowToDto(row);
  }

  async recordUsage(id: string): Promise<void> {
    await this.db
      .update(apiKeys)
      .set({ lastUsedAt: new Date() })
      .where(eq(apiKeys.id, id));
  }
}

export class InMemoryApiKeyStore implements ApiKeyStore {
  private readonly items = new Map<string, ApiKeyRow>();

  async list(): Promise<ApiKeyDto[]> {
    return Array.from(this.items.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(rowToDto);
  }

  async getById(id: string): Promise<ApiKeyDto | null> {
    const row = this.items.get(id);
    return row ? rowToDto(row) : null;
  }

  async create(name: string, options: CreateApiKeyOptions = {}): Promise<CreateApiKeyResult> {
    const trimmedName = name.trim();
    for (const existing of this.items.values()) {
      if (existing.name.toLowerCase() === trimmedName.toLowerCase()) {
        throw new ApiKeyConflictError(trimmedName);
      }
    }

    const id = `akey_${randomUUID()}`;
    const now = new Date();
    const { key, keyHash, keyPrefix } = generateApiKey();
    const row: ApiKeyRow = {
      id,
      name: trimmedName,
      keyHash,
      keyPrefix,
      enabled: options.enabled ?? true,
      allowedProviderIds:
        options.allowedProviderIds === undefined
          ? null
          : normalizeScopeList(options.allowedProviderIds),
      allowedModels:
        options.allowedModels === undefined ? null : normalizeScopeList(options.allowedModels),
      lastUsedAt: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.items.set(id, row);
    return { apiKey: rowToDto(row), key };
  }

  async update(id: string, options: UpdateApiKeyOptions): Promise<ApiKeyDto | null> {
    const existing = this.items.get(id);
    if (!existing) return null;
    if (options.name !== undefined) {
      const trimmedName = options.name.trim();
      for (const other of this.items.values()) {
        if (other.id !== id && other.name.toLowerCase() === trimmedName.toLowerCase()) {
          throw new ApiKeyConflictError(trimmedName);
        }
      }
      existing.name = trimmedName;
    }
    if (options.enabled !== undefined) {
      existing.enabled = Boolean(options.enabled);
    }
    if (options.allowedProviderIds !== undefined) {
      existing.allowedProviderIds = normalizeScopeList(options.allowedProviderIds);
    }
    if (options.allowedModels !== undefined) {
      existing.allowedModels = normalizeScopeList(options.allowedModels);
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

  async verifyKey(rawKey: string): Promise<ApiKeyDto | null> {
    const trimmed = rawKey.trim();
    if (!trimmed) return null;
    const candidateHash = hashApiKey(trimmed);
    for (const row of this.items.values()) {
      if (constantTimeEqual(row.keyHash, candidateHash)) {
        if (!isAuthenticatable(row)) {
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