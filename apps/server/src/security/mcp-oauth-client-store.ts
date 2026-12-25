import { randomUUID } from 'node:crypto';
import {
  McpKeyScopeSchema,
  type DelegatedToolAllowlist,
  type McpKeyScope,
  type McpOAuthClient,
} from '@agentmesh/shared';
import { asc, eq } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { mcpOAuthClients } from '../db/schema.js';

export type McpOAuthClientDto = McpOAuthClient;
export type McpOAuthClientRow = typeof mcpOAuthClients.$inferSelect;

export class McpOAuthClientConflictError extends Error {
  readonly statusCode = 409;

  constructor(message: string) {
    super(message);
    this.name = 'McpOAuthClientConflictError';
  }
}

export class McpOAuthClientValidationError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'McpOAuthClientValidationError';
  }
}

export interface CreateMcpOAuthClientRecord {
  name: string;
  slug: string;
  clientId: string;
  issuer: string;
  authentikProviderId: number | null;
  authentikAppPk: string | null;
  redirectUris: readonly string[];
  scopes: readonly string[];
  enabled?: boolean;
  allowedProjectIds?: readonly string[] | null;
  allowedDelegatedServerIds?: readonly string[];
  delegatedToolAllowlist?: DelegatedToolAllowlist | null;
  allowedGroups?: readonly string[] | null;
  groupScopeOverrides?: Record<string, readonly string[]> | null;
  expiresAt?: Date | null;
}

export interface UpdateMcpOAuthClientRecord {
  name?: string;
  redirectUris?: readonly string[];
  scopes?: readonly string[];
  enabled?: boolean;
  allowedProjectIds?: readonly string[] | null;
  allowedDelegatedServerIds?: readonly string[];
  delegatedToolAllowlist?: DelegatedToolAllowlist | null;
  allowedGroups?: readonly string[] | null;
  groupScopeOverrides?: Record<string, readonly string[]> | null;
  expiresAt?: Date | null;
  revoked?: boolean;
}

export interface McpOAuthClientStore {
  list(): Promise<McpOAuthClientDto[]>;
  getById(id: string): Promise<McpOAuthClientDto | null>;
  getByClientId(clientId: string): Promise<McpOAuthClientDto | null>;
  findActiveByIssuerAndAudience(
    issuer: string,
    audience: string,
    now?: Date,
  ): Promise<McpOAuthClientDto | null>;
  listActive(now?: Date): Promise<McpOAuthClientDto[]>;
  create(input: CreateMcpOAuthClientRecord): Promise<McpOAuthClientDto>;
  update(id: string, input: UpdateMcpOAuthClientRecord): Promise<McpOAuthClientDto | null>;
  delete(id: string): Promise<boolean>;
  recordUsage(id: string): Promise<void>;
}

function normalizeIssuer(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function normalizeScopes(values: readonly string[] | undefined): McpKeyScope[] {
  if (!values || values.length === 0) {
    throw new McpOAuthClientValidationError('At least one scope is required.');
  }
  const seen = new Set<string>();
  const normalized: McpKeyScope[] = [];
  for (const value of values) {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    const parsed = McpKeyScopeSchema.safeParse(trimmed);
    if (!parsed.success) {
      throw new McpOAuthClientValidationError(`Unknown MCP key scope "${trimmed}".`);
    }
    if (!seen.has(parsed.data)) {
      seen.add(parsed.data);
      normalized.push(parsed.data);
    }
  }
  return normalized;
}

function normalizeStringList(values: readonly string[] | null | undefined): string[] | null {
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

function normalizeGroupScopeOverrides(
  overrides: Record<string, readonly string[]> | null | undefined,
): Record<string, McpKeyScope[]> | null {
  if (overrides === undefined || overrides === null) return null;
  const result: Record<string, McpKeyScope[]> = {};
  for (const [group, scopes] of Object.entries(overrides)) {
    const trimmedGroup = group.trim();
    if (!trimmedGroup) continue;
    result[trimmedGroup] = normalizeScopes(scopes);
  }
  return Object.keys(result).length > 0 ? result : null;
}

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

function rowToDto(row: McpOAuthClientRow): McpOAuthClientDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    clientId: row.clientId,
    issuer: row.issuer,
    authentikProviderId: row.authentikProviderId ?? null,
    authentikAppPk: row.authentikAppPk ?? null,
    redirectUris: row.redirectUris ?? [],
    enabled: row.enabled,
    scopes: row.scopes ?? [],
    allowedProjectIds: row.allowedProjectIds ?? null,
    allowedDelegatedServerIds: row.allowedDelegatedServerIds ?? [],
    delegatedToolAllowlist: row.delegatedToolAllowlist ?? null,
    allowedGroups: row.allowedGroups ?? null,
    groupScopeOverrides: row.groupScopeOverrides ?? null,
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

export function isMcpOAuthClientActive(client: McpOAuthClientDto, now: Date = new Date()): boolean {
  if (!client.enabled || client.revokedAt) return false;
  if (client.expiresAt && new Date(client.expiresAt).getTime() <= now.getTime()) return false;
  return true;
}

export interface WebUiOidcGuard {
  issuer?: string;
  audience?: string;
}

function assertNotWebUiProvider(
  issuer: string,
  clientId: string,
  guard?: WebUiOidcGuard,
): void {
  if (!guard?.issuer) return;
  if (normalizeIssuer(issuer) === normalizeIssuer(guard.issuer)) {
    if (!guard.audience || guard.audience === clientId) {
      throw new McpOAuthClientValidationError(
        'MCP OAuth client issuer/client_id must differ from the Web UI OIDC provider.',
      );
    }
  }
}

export class DrizzleMcpOAuthClientStore implements McpOAuthClientStore {
  constructor(
    private readonly db: Database,
    private readonly webUiGuard?: WebUiOidcGuard,
  ) {}

  async list(): Promise<McpOAuthClientDto[]> {
    const rows = await this.db
      .select()
      .from(mcpOAuthClients)
      .orderBy(asc(mcpOAuthClients.name));
    return rows.map(rowToDto);
  }

  async getById(id: string): Promise<McpOAuthClientDto | null> {
    const rows = await this.db
      .select()
      .from(mcpOAuthClients)
      .where(eq(mcpOAuthClients.id, id))
      .limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }

  async getByClientId(clientId: string): Promise<McpOAuthClientDto | null> {
    const rows = await this.db
      .select()
      .from(mcpOAuthClients)
      .where(eq(mcpOAuthClients.clientId, clientId))
      .limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }

  async findActiveByIssuerAndAudience(
    issuer: string,
    audience: string,
    now: Date = new Date(),
  ): Promise<McpOAuthClientDto | null> {
    const client = await this.getByClientId(audience);
    if (!client) return null;
    if (normalizeIssuer(client.issuer) !== normalizeIssuer(issuer)) return null;
    return isMcpOAuthClientActive(client, now) ? client : null;
  }

  async listActive(now: Date = new Date()): Promise<McpOAuthClientDto[]> {
    const all = await this.list();
    return all.filter((c) => isMcpOAuthClientActive(c, now));
  }

  async create(input: CreateMcpOAuthClientRecord): Promise<McpOAuthClientDto> {
    assertNotWebUiProvider(input.issuer, input.clientId, this.webUiGuard);
    const id = `moauth_${randomUUID()}`;
    const now = new Date();
    const redirectUris = Array.from(new Set(input.redirectUris.map((u) => u.trim()).filter(Boolean)));
    if (redirectUris.length === 0) {
      throw new McpOAuthClientValidationError('At least one redirect URI is required.');
    }

    try {
      const inserted = await this.db
        .insert(mcpOAuthClients)
        .values({
          id,
          name: input.name.trim(),
          slug: input.slug.trim(),
          clientId: input.clientId.trim(),
          issuer: input.issuer.trim(),
          authentikProviderId: input.authentikProviderId,
          authentikAppPk: input.authentikAppPk,
          redirectUris,
          enabled: input.enabled ?? true,
          scopes: normalizeScopes(input.scopes),
          allowedProjectIds: normalizeStringList(input.allowedProjectIds),
          allowedDelegatedServerIds: normalizeDelegatedServerIds(input.allowedDelegatedServerIds),
          delegatedToolAllowlist: normalizeDelegatedToolAllowlist(input.delegatedToolAllowlist),
          allowedGroups: normalizeStringList(input.allowedGroups),
          groupScopeOverrides: normalizeGroupScopeOverrides(input.groupScopeOverrides),
          expiresAt: input.expiresAt ?? null,
          lastUsedAt: null,
          revokedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return rowToDto(inserted[0]!);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new McpOAuthClientConflictError(
          `OAuth client "${input.name}" or slug "${input.slug}" already exists.`,
        );
      }
      throw err;
    }
  }

  async update(id: string, input: UpdateMcpOAuthClientRecord): Promise<McpOAuthClientDto | null> {
    const existing = await this.db
      .select()
      .from(mcpOAuthClients)
      .where(eq(mcpOAuthClients.id, id))
      .limit(1);
    if (!existing[0]) return null;

    const patch: Partial<typeof mcpOAuthClients.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.redirectUris !== undefined) {
      const uris = Array.from(new Set(input.redirectUris.map((u) => u.trim()).filter(Boolean)));
      if (uris.length === 0) {
        throw new McpOAuthClientValidationError('At least one redirect URI is required.');
      }
      patch.redirectUris = uris;
    }
    if (input.scopes !== undefined) patch.scopes = normalizeScopes(input.scopes);
    if (input.enabled !== undefined) patch.enabled = input.enabled;
    if (input.allowedProjectIds !== undefined) {
      patch.allowedProjectIds = normalizeStringList(input.allowedProjectIds);
    }
    if (input.allowedDelegatedServerIds !== undefined) {
      patch.allowedDelegatedServerIds = normalizeDelegatedServerIds(
        input.allowedDelegatedServerIds,
      );
    }
    if (input.delegatedToolAllowlist !== undefined) {
      patch.delegatedToolAllowlist = normalizeDelegatedToolAllowlist(
        input.delegatedToolAllowlist,
      );
    }
    if (input.allowedGroups !== undefined) {
      patch.allowedGroups = normalizeStringList(input.allowedGroups);
    }
    if (input.groupScopeOverrides !== undefined) {
      patch.groupScopeOverrides = normalizeGroupScopeOverrides(input.groupScopeOverrides);
    }
    if (input.expiresAt !== undefined) patch.expiresAt = input.expiresAt;
    if (input.revoked === true && !existing[0].revokedAt) {
      patch.revokedAt = new Date();
      patch.enabled = false;
    }

    try {
      const updated = await this.db
        .update(mcpOAuthClients)
        .set(patch)
        .where(eq(mcpOAuthClients.id, id))
        .returning();
      return updated[0] ? rowToDto(updated[0]) : null;
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new McpOAuthClientConflictError(`OAuth client name "${input.name}" already exists.`);
      }
      throw err;
    }
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(mcpOAuthClients)
      .where(eq(mcpOAuthClients.id, id))
      .returning({ id: mcpOAuthClients.id });
    return deleted.length > 0;
  }

  async recordUsage(id: string): Promise<void> {
    await this.db
      .update(mcpOAuthClients)
      .set({ lastUsedAt: new Date() })
      .where(eq(mcpOAuthClients.id, id));
  }
}

export class InMemoryMcpOAuthClientStore implements McpOAuthClientStore {
  private readonly rows = new Map<string, McpOAuthClientRow>();

  constructor(private readonly webUiGuard?: WebUiOidcGuard) {}

  async list(): Promise<McpOAuthClientDto[]> {
    return Array.from(this.rows.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(rowToDto);
  }

  async getById(id: string): Promise<McpOAuthClientDto | null> {
    const row = this.rows.get(id);
    return row ? rowToDto(row) : null;
  }

  async getByClientId(clientId: string): Promise<McpOAuthClientDto | null> {
    for (const row of this.rows.values()) {
      if (row.clientId === clientId) return rowToDto(row);
    }
    return null;
  }

  async findActiveByIssuerAndAudience(
    issuer: string,
    audience: string,
    now: Date = new Date(),
  ): Promise<McpOAuthClientDto | null> {
    const client = await this.getByClientId(audience);
    if (!client) return null;
    if (normalizeIssuer(client.issuer) !== normalizeIssuer(issuer)) return null;
    return isMcpOAuthClientActive(client, now) ? client : null;
  }

  async listActive(now: Date = new Date()): Promise<McpOAuthClientDto[]> {
    const all = await this.list();
    return all.filter((c) => isMcpOAuthClientActive(c, now));
  }

  async create(input: CreateMcpOAuthClientRecord): Promise<McpOAuthClientDto> {
    assertNotWebUiProvider(input.issuer, input.clientId, this.webUiGuard);
    const name = input.name.trim();
    const slug = input.slug.trim();
    const clientId = input.clientId.trim();
    for (const existing of this.rows.values()) {
      if (existing.name === name || existing.slug === slug || existing.clientId === clientId) {
        throw new McpOAuthClientConflictError(
          `OAuth client "${name}" or slug "${slug}" already exists.`,
        );
      }
    }
    const redirectUris = Array.from(new Set(input.redirectUris.map((u) => u.trim()).filter(Boolean)));
    if (redirectUris.length === 0) {
      throw new McpOAuthClientValidationError('At least one redirect URI is required.');
    }
    const now = new Date();
    const row: McpOAuthClientRow = {
      id: `moauth_${randomUUID()}`,
      name,
      slug,
      clientId,
      issuer: input.issuer.trim(),
      authentikProviderId: input.authentikProviderId,
      authentikAppPk: input.authentikAppPk,
      redirectUris,
      enabled: input.enabled ?? true,
      scopes: normalizeScopes(input.scopes),
      allowedProjectIds: normalizeStringList(input.allowedProjectIds),
      allowedDelegatedServerIds: normalizeDelegatedServerIds(input.allowedDelegatedServerIds),
      delegatedToolAllowlist: normalizeDelegatedToolAllowlist(input.delegatedToolAllowlist),
      allowedGroups: normalizeStringList(input.allowedGroups),
      groupScopeOverrides: normalizeGroupScopeOverrides(input.groupScopeOverrides),
      expiresAt: input.expiresAt ?? null,
      lastUsedAt: null,
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(row.id, row);
    return rowToDto(row);
  }

  async update(id: string, input: UpdateMcpOAuthClientRecord): Promise<McpOAuthClientDto | null> {
    const existing = this.rows.get(id);
    if (!existing) return null;
    if (input.name !== undefined) {
      const nextName = input.name.trim();
      for (const other of this.rows.values()) {
        if (other.id !== id && other.name === nextName) {
          throw new McpOAuthClientConflictError(`OAuth client name "${nextName}" already exists.`);
        }
      }
      existing.name = nextName;
    }
    if (input.redirectUris !== undefined) {
      const uris = Array.from(new Set(input.redirectUris.map((u) => u.trim()).filter(Boolean)));
      if (uris.length === 0) {
        throw new McpOAuthClientValidationError('At least one redirect URI is required.');
      }
      existing.redirectUris = uris;
    }
    if (input.scopes !== undefined) existing.scopes = normalizeScopes(input.scopes);
    if (input.enabled !== undefined) existing.enabled = input.enabled;
    if (input.allowedProjectIds !== undefined) {
      existing.allowedProjectIds = normalizeStringList(input.allowedProjectIds);
    }
    if (input.allowedDelegatedServerIds !== undefined) {
      existing.allowedDelegatedServerIds = normalizeDelegatedServerIds(
        input.allowedDelegatedServerIds,
      );
    }
    if (input.delegatedToolAllowlist !== undefined) {
      existing.delegatedToolAllowlist = normalizeDelegatedToolAllowlist(
        input.delegatedToolAllowlist,
      );
    }
    if (input.allowedGroups !== undefined) {
      existing.allowedGroups = normalizeStringList(input.allowedGroups);
    }
    if (input.groupScopeOverrides !== undefined) {
      existing.groupScopeOverrides = normalizeGroupScopeOverrides(input.groupScopeOverrides);
    }
    if (input.expiresAt !== undefined) existing.expiresAt = input.expiresAt;
    if (input.revoked === true && !existing.revokedAt) {
      existing.revokedAt = new Date();
      existing.enabled = false;
    }
    existing.updatedAt = new Date();
    return rowToDto(existing);
  }

  async delete(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }

  async recordUsage(id: string): Promise<void> {
    const existing = this.rows.get(id);
    if (existing) {
      existing.lastUsedAt = new Date();
    }
  }
}
