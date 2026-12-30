import { randomUUID } from 'node:crypto';
import {
  isRemoteMcpTransport,
  RESERVED_MCP_SERVER_NAMES,
  validateMcpServerName,
  validateMcpServerUrl,
  type CreateMcpServerInput,
  type DelegatedAllowedTool,
  type McpApprovalMode,
  type McpServerDto,
  type McpServerEntryDto,
  type McpServerEntryKind,
  type McpToolPolicyEntry,
  type McpTransport,
  type TurnMcpServerSpec,
  type UpdateMcpServerInput,
} from '@agentmesh/shared';
import { and, asc, eq, inArray, or } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import {
  mcpServerEntries,
  mcpServers,
  type McpServerEntryRow,
  type McpServerRow,
  type NewMcpServerEntryRow,
} from '../db/schema.js';
import { decryptSecret, encryptSecret } from '../security/crypto.js';

export interface ListMcpServersOptions {
  /** When set, include this project's servers alongside (or instead of) global. */
  projectId?: string | null;
  /** Include global servers in the result (default true when projectId is set). */
  includeGlobal?: boolean;
  enabledOnly?: boolean;
}

export interface DelegatedMcpServerSpec {
  id: string;
  name: string;
  scope: McpServerRow['scope'];
  projectId: string | null;
  url: string;
  enabled: boolean;
  allowDelegation: boolean;
  delegatedAllowedTools: DelegatedAllowedTool[];
  delegatedToolPrefix: string | null;
  headers: Record<string, string>;
}

export interface ResolveDelegationOptions {
  /** When true (default), returns null unless enabled && allowDelegation. */
  requireEnabledAndAllowed?: boolean;
}

export interface McpServerStore {
  list(options?: ListMcpServersOptions): Promise<McpServerDto[]>;
  getById(id: string): Promise<McpServerDto | null>;
  create(input: CreateMcpServerInput): Promise<McpServerDto>;
  update(id: string, input: UpdateMcpServerInput): Promise<McpServerDto | null>;
  delete(id: string): Promise<boolean>;
  /**
   * Resolves the effective MCP servers for a turn: enabled global + project
   * servers (project overrides global by name), Plan Mode filtered, with env /
   * header entries decrypted into per-turn specs. Never includes reserved
   * built-in names.
   */
  resolveEffectiveMcpServers(
    projectId: string | null,
    opts: { planMode: boolean },
  ): Promise<TurnMcpServerSpec[]>;
  /**
   * Resolves a single server into a decrypted per-turn spec for the
   * on-demand "Test connection" probe (ignores `enabled` / Plan Mode filters).
   * Returns null when the server does not exist.
   */
  resolveSpecForTest(id: string): Promise<TurnMcpServerSpec | null>;
  /**
   * Resolves decrypted HTTP headers and delegation metadata for a single
   * Streamable HTTP (`transport === 'http'`) server. Returns null for missing
   * servers, non-`http` transports, or (by default) servers without
   * `enabled && allowDelegation`.
   */
  resolveSpecForDelegation(
    id: string,
    opts?: ResolveDelegationOptions,
  ): Promise<DelegatedMcpServerSpec | null>;
}

/** Thrown when a name collides with an existing server in the same scope. */
export class McpServerConflictError extends Error {
  readonly code = 'MCP_SERVER_CONFLICT';
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'McpServerConflictError';
  }
}

/** Thrown when validating a server payload fails outside Zod (e.g. rename collisions). */
export class McpServerError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'McpServerError';
  }
}

export class McpServerNotFoundError extends Error {
  readonly statusCode = 404;
  constructor(id: string) {
    super(`MCP server "${id}" not found`);
    this.name = 'McpServerNotFoundError';
  }
}

const RESERVED_NAME_SET = new Set<string>(RESERVED_MCP_SERVER_NAMES);

interface NormalizedEntryInput {
  kind: McpServerEntryKind;
  key: string;
  value: string;
  isSecret: boolean;
}

function normalizeName(raw: string): string {
  try {
    return validateMcpServerName(raw);
  } catch (err) {
    throw new McpServerError(err instanceof Error ? err.message : 'Invalid MCP server name');
  }
}

function entryRowToDto(row: McpServerEntryRow, masterKey: Buffer): McpServerEntryDto {
  if (row.isSecret) {
    // Secret values are write-only: never returned to the browser.
    return {
      id: row.id,
      kind: row.kind,
      key: row.key,
      value: null,
      hasValue: true,
      isSecret: true,
    };
  }
  let value = '';
  try {
    value = decryptSecret(row.encryptedValue, masterKey);
  } catch {
    value = '';
  }
  return {
    id: row.id,
    kind: row.kind,
    key: row.key,
    value,
    hasValue: value.length > 0,
    isSecret: false,
  };
}

function serverRowToDto(
  row: McpServerRow,
  entries: readonly McpServerEntryRow[],
  masterKey: Buffer,
): McpServerDto {
  return {
    id: row.id,
    scope: row.scope,
    projectId: row.projectId,
    name: row.name,
    description: row.description,
    transport: row.transport,
    command: row.command,
    args: row.argsJson ?? [],
    url: row.url,
    enabled: row.enabled,
    allowInPlanMode: row.allowInPlanMode,
    approvalMode: row.approvalMode ?? 'off',
    toolPolicies: row.toolPolicies ?? [],
    allowDelegation: row.allowDelegation ?? false,
    delegatedAllowedTools: row.delegatedAllowedTools ?? [],
    delegatedToolPrefix: row.delegatedToolPrefix ?? null,
    env: entries
      .filter((e) => e.kind === 'env')
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((e) => entryRowToDto(e, masterKey)),
    headers: entries
      .filter((e) => e.kind === 'header')
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((e) => entryRowToDto(e, masterKey)),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  // drizzle-orm >= 0.44 wraps driver errors in DrizzleQueryError, moving the
  // pg SQLSTATE onto `err.cause.code` — check both (matches repo-service.ts).
  const candidate = err as { code?: unknown; cause?: { code?: unknown } };
  return candidate.code === '23505' || candidate.cause?.code === '23505';
}

/** Drizzle transaction handle type inferred from the shared `Database` type. */
type McpServerDbTransaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Validates entry updates against the currently stored entries BEFORE any
 * mutation happens: an entry that does not exist yet must carry a value (an
 * omitted value means "preserve the stored ciphertext", which is meaningless
 * for a new entry). Shared by both stores so a rejected update can never
 * leave a server row or its encrypted entries half-updated.
 */
function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Prevents silent secret exfiltration when an MCP server's destination target
 * (`url` for remote servers, `command`/`args` for stdio servers) changes:
 * callers must re-supply or remove any existing `isSecret: true` entries of
 * the active kind so stored credentials are never redirected silently.
 */
export function assertTargetChangeSecretsHandled(
  existing: Pick<McpServerRow, 'transport' | 'url' | 'command' | 'argsJson'>,
  merged: Pick<MergedServerState, 'transport' | 'url' | 'command' | 'args'>,
  existingEntries: ReadonlyArray<{ kind: McpServerEntryKind; key: string; isSecret: boolean }>,
  envInput: UpdateMcpServerInput['env'],
  headersInput: UpdateMcpServerInput['headers'],
): void {
  const urlChanged = isRemoteMcpTransport(merged.transport) && existing.url !== merged.url;
  const commandChanged =
    merged.transport === 'stdio' &&
    (existing.command !== merged.command ||
      !arraysEqual(existing.argsJson ?? [], merged.args));
  if (!urlChanged && !commandChanged) return;

  const activeKind: McpServerEntryKind = isRemoteMcpTransport(merged.transport) ? 'header' : 'env';
  const secretKeys = existingEntries
    .filter((e) => e.kind === activeKind && e.isSecret)
    .map((e) => e.key);
  if (secretKeys.length === 0) return;

  const supplied = activeKind === 'header' ? headersInput : envInput;
  if (supplied === undefined) {
    throw new McpServerError(
      'Changing the MCP server target (url or command/args) requires re-entering or removing existing secret entries.',
    );
  }
  const secretKeySet = new Set(secretKeys);
  for (const entry of supplied) {
    const key = entry.key.trim();
    if (secretKeySet.has(key) && entry.value === undefined) {
      throw new McpServerError(
        `Changing the MCP server target (url or command/args) requires re-entering or removing secret entry "${key}".`,
      );
    }
  }
}

export function assertEntryUpdatesValid(
  existingEntries: ReadonlyArray<{ kind: McpServerEntryKind; key: string }>,
  envInput: UpdateMcpServerInput['env'],
  headersInput: UpdateMcpServerInput['headers'],
): void {
  const existing = new Set(existingEntries.map((e) => `${e.kind}:${e.key}`));
  const inputs: Array<[McpServerEntryKind, UpdateMcpServerInput['env'] | UpdateMcpServerInput['headers']]> = [
    ['env', envInput],
    ['header', headersInput],
  ];
  for (const [kind, input] of inputs) {
    for (const entry of input ?? []) {
      const key = entry.key.trim();
      if (!existing.has(`${kind}:${key}`) && entry.value === undefined) {
        throw new McpServerError(
          `Entry "${key}" (${kind}) is new; a value is required when adding it.`,
        );
      }
    }
  }
}

/** Builds encrypted entry rows for a new server (pure; throws before any write). */
function buildMcpEntryRows(
  serverId: string,
  entries: ReadonlyArray<{ kind: McpServerEntryKind; key: string; value: string; isSecret?: boolean }>,
  masterKey: Buffer,
  now: Date,
): NewMcpServerEntryRow[] {
  const rows: NewMcpServerEntryRow[] = [];
  for (const entry of entries) {
    const key = entry.key.trim();
    if (!key) {
      throw new McpServerError('MCP server entry key is required.');
    }
    rows.push({
      id: randomUUID(),
      serverId,
      kind: entry.kind,
      key,
      encryptedValue: encryptSecret(entry.value, masterKey),
      isSecret: entry.isSecret ?? true,
      createdAt: now,
      updatedAt: now,
    });
  }
  return rows;
}

function normalizeDelegatedAllowedTools(
  tools: ReadonlyArray<{ name: string; access?: 'read' | 'write' }> | undefined,
): DelegatedAllowedTool[] {
  if (!tools || tools.length === 0) return [];
  const seen = new Set<string>();
  const normalized: DelegatedAllowedTool[] = [];
  for (const tool of tools) {
    const name = tool.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    normalized.push({
      name,
      access: tool.access === 'read' ? 'read' : 'write',
    });
  }
  return normalized;
}

function normalizeDelegatedToolPrefix(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^[a-z0-9_-]{1,32}$/.test(trimmed)) {
    throw new McpServerError(
      'Delegated tool prefix must be 1-32 characters of lowercase letters, numbers, underscores, or hyphens.',
    );
  }
  return trimmed;
}

/**
 * Normalizes per-tool approval policies: trims names, drops blanks, and
 * dedupes by name (last occurrence wins). Keeps stored policy lists stable
 * regardless of input ordering.
 */
export function normalizeToolPolicies(
  policies: ReadonlyArray<{ name: string; policy: 'read' | 'write' | 'deny' }> | undefined,
): McpToolPolicyEntry[] {
  if (!policies || policies.length === 0) return [];
  const byName = new Map<string, McpToolPolicyEntry>();
  for (const entry of policies) {
    const name = entry.name.trim();
    if (!name) continue;
    byName.set(name, { name, policy: entry.policy });
  }
  return Array.from(byName.values());
}

function entriesToDelegationSpec(
  row: McpServerRow,
  entries: readonly McpServerEntryRow[],
  masterKey: Buffer,
  opts?: ResolveDelegationOptions,
): DelegatedMcpServerSpec | null {
  if (row.transport !== 'http' || !row.url) return null;
  const requireEnabledAndAllowed = opts?.requireEnabledAndAllowed ?? true;
  if (requireEnabledAndAllowed && (!row.enabled || !row.allowDelegation)) return null;
  const headers: Record<string, string> = {};
  for (const entry of entries) {
    if (entry.kind !== 'header') continue;
    try {
      headers[entry.key] = decryptSecret(entry.encryptedValue, masterKey);
    } catch {
      headers[entry.key] = '';
    }
  }
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    projectId: row.projectId,
    url: row.url,
    enabled: row.enabled,
    allowDelegation: row.allowDelegation ?? false,
    delegatedAllowedTools: row.delegatedAllowedTools ?? [],
    delegatedToolPrefix: row.delegatedToolPrefix ?? null,
    headers,
  };
}

/** Shared merge/validate logic used by both store implementations. */
interface MergedServerState {
  name: string;
  description: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  allowInPlanMode: boolean;
  approvalMode: McpApprovalMode;
  toolPolicies: McpToolPolicyEntry[];
  allowDelegation: boolean;
  delegatedAllowedTools: DelegatedAllowedTool[];
  delegatedToolPrefix: string | null;
}

function mergeServerState(
  existing: McpServerRow,
  input: UpdateMcpServerInput,
): MergedServerState {
  const merged: MergedServerState = {
    name: input.name !== undefined ? normalizeName(input.name) : existing.name,
    description: input.description !== undefined ? input.description.trim() : existing.description,
    transport: input.transport ?? existing.transport,
    command:
      input.command !== undefined ? input.command?.trim() || null : existing.command,
    args: input.args !== undefined ? input.args.map((a) => a.trim()).filter(Boolean) : existing.argsJson ?? [],
    url: input.url !== undefined ? input.url?.trim() || null : existing.url,
    enabled: input.enabled ?? existing.enabled,
    allowInPlanMode: input.allowInPlanMode ?? existing.allowInPlanMode,
    approvalMode: input.approvalMode ?? existing.approvalMode ?? 'off',
    toolPolicies:
      input.toolPolicies !== undefined
        ? normalizeToolPolicies(input.toolPolicies)
        : existing.toolPolicies ?? [],
    allowDelegation: input.allowDelegation ?? existing.allowDelegation ?? false,
    delegatedAllowedTools:
      input.delegatedAllowedTools !== undefined
        ? normalizeDelegatedAllowedTools(input.delegatedAllowedTools)
        : existing.delegatedAllowedTools ?? [],
    delegatedToolPrefix:
      input.delegatedToolPrefix !== undefined
        ? normalizeDelegatedToolPrefix(input.delegatedToolPrefix)
        : existing.delegatedToolPrefix ?? null,
  };

  if (RESERVED_NAME_SET.has(merged.name)) {
    throw new McpServerError(`MCP server name "${merged.name}" is reserved by AgentMesh.`);
  }
  if (merged.transport === 'stdio') {
    if (!merged.command) {
      throw new McpServerError('stdio MCP servers require a command.');
    }
    if (merged.url) {
      throw new McpServerError('stdio MCP servers must not set a url.');
    }
  } else {
    if (!merged.url) {
      throw new McpServerError('Remote MCP servers require a url.');
    }
    try {
      validateMcpServerUrl(merged.url);
    } catch (err) {
      throw new McpServerError(err instanceof Error ? err.message : 'Invalid MCP server URL');
    }
    if (merged.command) {
      throw new McpServerError('Remote MCP servers must not set a command.');
    }
  }
  return merged;
}

function entriesToSpec(
  row: McpServerRow,
  entries: readonly McpServerEntryRow[],
  masterKey: Buffer,
): TurnMcpServerSpec {
  const decrypt = (value: string): string => {
    try {
      return decryptSecret(value, masterKey);
    } catch {
      return '';
    }
  };
  const env: Record<string, string> = {};
  const headers: Record<string, string> = {};
  for (const entry of entries) {
    if (entry.kind === 'env') {
      env[entry.key] = decrypt(entry.encryptedValue);
    } else {
      headers[entry.key] = decrypt(entry.encryptedValue);
    }
  }
  const remote = isRemoteMcpTransport(row.transport);
  return {
    name: row.name,
    transport: row.transport,
    ...(remote
      ? {
          url: row.url ?? undefined,
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        }
      : {
          command: row.command ?? undefined,
          args: row.argsJson ?? [],
          ...(Object.keys(env).length > 0 ? { env } : {}),
        }),
    allowInPlanMode: row.allowInPlanMode,
    // Approval-gate metadata: the runner stages gated servers behind its
    // built-in approval proxy using these fields. `planMode` is stamped per
    // turn by `withPlanMode()` at dispatch resolution.
    serverId: row.id,
    approvalMode: row.approvalMode ?? 'off',
    toolPolicies: row.toolPolicies ?? [],
    planMode: false,
  };
}

/**
 * Stamps the turn's Plan Mode flag onto a resolved spec so the runner's
 * approval proxy can enforce read-only behavior for gated servers.
 */
function withPlanMode(spec: TurnMcpServerSpec, planMode: boolean): TurnMcpServerSpec {
  return { ...spec, planMode };
}

// ---------------------------------------------------------------------------
// Drizzle-backed store
// ---------------------------------------------------------------------------

export class DrizzleMcpServerStore implements McpServerStore {
  constructor(
    private readonly db: Database,
    private readonly masterKey: Buffer,
  ) {}

  async list(options: ListMcpServersOptions = {}): Promise<McpServerDto[]> {
    const conditions = [];
    if (options.projectId !== undefined) {
      if (options.projectId === null) {
        conditions.push(eq(mcpServers.scope, 'global'));
      } else if (options.includeGlobal !== false) {
        conditions.push(
          or(eq(mcpServers.scope, 'global'), eq(mcpServers.projectId, options.projectId))!,
        );
      } else {
        conditions.push(eq(mcpServers.projectId, options.projectId));
      }
    }
    if (options.enabledOnly) {
      conditions.push(eq(mcpServers.enabled, true));
    }

    const query =
      conditions.length === 0
        ? this.db.select().from(mcpServers)
        : conditions.length === 1
          ? this.db.select().from(mcpServers).where(conditions[0]!)
          : this.db.select().from(mcpServers).where(and(...conditions));

    const rows = await query.orderBy(asc(mcpServers.name));
    return this.hydrate(rows);
  }

  async getById(id: string): Promise<McpServerDto | null> {
    const [row] = await this.db.select().from(mcpServers).where(eq(mcpServers.id, id));
    if (!row) return null;
    const [dto] = await this.hydrate([row]);
    return dto ?? null;
  }

  async create(input: CreateMcpServerInput): Promise<McpServerDto> {
    const scope = input.scope ?? 'global';
    const projectId = scope === 'global' ? null : input.projectId ?? null;
    if (scope === 'project' && !projectId) {
      throw new McpServerError('Project MCP servers require a projectId.');
    }
    const name = normalizeName(input.name);
    if (RESERVED_NAME_SET.has(name)) {
      throw new McpServerError(`MCP server name "${name}" is reserved by AgentMesh.`);
    }

    const transport = input.transport;
    const command = transport === 'stdio' ? input.command?.trim() || null : null;
    const args =
      transport === 'stdio' ? (input.args ?? []).map((a) => a.trim()).filter(Boolean) : [];
    const url = transport === 'stdio' ? null : input.url?.trim() || null;
    if (transport === 'stdio' && !command) {
      throw new McpServerError('stdio MCP servers require a command.');
    }
    if (transport !== 'stdio') {
      if (!url) {
        throw new McpServerError('Remote MCP servers require a url.');
      }
      try {
        validateMcpServerUrl(url);
      } catch (err) {
        throw new McpServerError(err instanceof Error ? err.message : 'Invalid MCP server URL');
      }
    }

    const now = new Date();
    const id = randomUUID();
    // Build + validate all entry rows BEFORE touching mcp_servers so an
    // invalid entry can never leave an orphaned server row behind.
    const entryRows = buildMcpEntryRows(
      id,
      [...(input.env ?? []), ...(input.headers ?? [])],
      this.masterKey,
      now,
    );

    const allowDelegation = transport === 'http' ? input.allowDelegation ?? false : false;
    const delegatedAllowedTools =
      transport === 'http' ? normalizeDelegatedAllowedTools(input.delegatedAllowedTools) : [];
    const delegatedToolPrefix =
      transport === 'http' ? normalizeDelegatedToolPrefix(input.delegatedToolPrefix) : null;

    await this.db.transaction(async (tx) => {
      try {
        await tx.insert(mcpServers).values({
          id,
          scope,
          projectId,
          name,
          description: input.description?.trim() ?? '',
          transport,
          command,
          argsJson: args,
          url,
          enabled: input.enabled ?? true,
          allowInPlanMode: input.allowInPlanMode ?? false,
          approvalMode: input.approvalMode ?? 'off',
          toolPolicies: normalizeToolPolicies(input.toolPolicies),
          allowDelegation,
          delegatedAllowedTools,
          delegatedToolPrefix,
          createdAt: now,
          updatedAt: now,
        });
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new McpServerConflictError(
            delegatedToolPrefix
              ? `An MCP server named "${name}" or with delegated tool prefix "${delegatedToolPrefix}" already exists.`
              : scope === 'global'
                ? `A global MCP server named "${name}" already exists.`
                : `A project MCP server named "${name}" already exists for this project.`,
          );
        }
        throw err;
      }
      if (entryRows.length > 0) {
        await tx.insert(mcpServerEntries).values(entryRows);
      }
    });

    return (await this.getById(id))!;
  }

  async update(id: string, input: UpdateMcpServerInput): Promise<McpServerDto | null> {
    const [existing] = await this.db.select().from(mcpServers).where(eq(mcpServers.id, id));
    if (!existing) return null;

    const merged = mergeServerState(existing, input);
    const transportChangedFamily = isRemoteMcpTransport(merged.transport) !==
      isRemoteMcpTransport(existing.transport);

    // Validate target-change secret policy and entry updates BEFORE mutating
    // anything: a rejected update must not partially apply or redirect secrets.
    const urlChanged = isRemoteMcpTransport(merged.transport) && existing.url !== merged.url;
    const commandChanged =
      merged.transport === 'stdio' &&
      (existing.command !== merged.command ||
        !arraysEqual(existing.argsJson ?? [], merged.args));
    if (input.env !== undefined || input.headers !== undefined || urlChanged || commandChanged) {
      const existingEntries = await this.db
        .select()
        .from(mcpServerEntries)
        .where(eq(mcpServerEntries.serverId, id));
      assertTargetChangeSecretsHandled(existing, merged, existingEntries, input.env, input.headers);
      if (input.env !== undefined || input.headers !== undefined) {
        assertEntryUpdatesValid(existingEntries, input.env, input.headers);
      }
    }

    const now = new Date();
    await this.db.transaction(async (tx) => {
      try {
        await tx
          .update(mcpServers)
          .set({
            name: merged.name,
            description: merged.description,
            transport: merged.transport,
            command: merged.command,
            argsJson: merged.args,
            url: merged.url,
            enabled: merged.enabled,
            allowInPlanMode: merged.allowInPlanMode,
            approvalMode: merged.approvalMode,
            toolPolicies: merged.toolPolicies,
            allowDelegation: merged.transport === 'http' ? merged.allowDelegation : false,
            delegatedAllowedTools:
              merged.transport === 'http' ? merged.delegatedAllowedTools : [],
            delegatedToolPrefix:
              merged.transport === 'http' ? merged.delegatedToolPrefix : null,
            updatedAt: now,
          })
          .where(eq(mcpServers.id, id));
      } catch (err) {
        if (isUniqueViolation(err)) {
          throw new McpServerConflictError(
            merged.delegatedToolPrefix
              ? `An MCP server named "${merged.name}" or with delegated tool prefix "${merged.delegatedToolPrefix}" already exists.`
              : `An MCP server named "${merged.name}" already exists.`,
          );
        }
        throw err;
      }

      if (input.env !== undefined || input.headers !== undefined || transportChangedFamily) {
        // Provided arrays fully replace their kind; a transport-family switch
        // drops the obsolete kind's entries.
        await this.applyEntryUpdates(
          tx,
          id,
          merged.transport,
          input.env,
          input.headers,
          transportChangedFamily,
        );
      }
    });

    return this.getById(id);
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(mcpServers)
      .where(eq(mcpServers.id, id))
      .returning({ id: mcpServers.id });
    return deleted.length > 0;
  }

  async resolveEffectiveMcpServers(
    projectId: string | null,
    opts: { planMode: boolean },
  ): Promise<TurnMcpServerSpec[]> {
    const conditions = [eq(mcpServers.enabled, true)];
    if (projectId) {
      conditions.push(
        or(eq(mcpServers.scope, 'global'), eq(mcpServers.projectId, projectId))!,
      );
    } else {
      conditions.push(eq(mcpServers.scope, 'global'));
    }
    const rows = await this.db
      .select()
      .from(mcpServers)
      .where(and(...conditions))
      .orderBy(asc(mcpServers.name));

    const byName = new Map<string, McpServerRow>();
    // Global first, then project overrides by name.
    for (const row of rows) {
      if (row.scope === 'global') {
        byName.set(row.name, row);
      }
    }
    for (const row of rows) {
      if (row.scope === 'project') {
        byName.set(row.name, row);
      }
    }

    const resolved = Array.from(byName.values())
      .filter((row) => !RESERVED_NAME_SET.has(row.name))
      .filter((row) => (opts.planMode ? row.allowInPlanMode : true));
    if (resolved.length === 0) {
      return [];
    }

    const entries = await this.db
      .select()
      .from(mcpServerEntries)
      .where(inArray(mcpServerEntries.serverId, resolved.map((r) => r.id)))
      .orderBy(asc(mcpServerEntries.key));
    const entriesByServer = groupEntries(entries);

    return resolved
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((row) =>
        withPlanMode(
          entriesToSpec(row, entriesByServer.get(row.id) ?? [], this.masterKey),
          opts.planMode,
        ),
      );
  }

  async resolveSpecForTest(id: string): Promise<TurnMcpServerSpec | null> {
    const [row] = await this.db.select().from(mcpServers).where(eq(mcpServers.id, id));
    if (!row) return null;
    const entries = await this.db
      .select()
      .from(mcpServerEntries)
      .where(eq(mcpServerEntries.serverId, id))
      .orderBy(asc(mcpServerEntries.key));
    return entriesToSpec(row, entries, this.masterKey);
  }

  async resolveSpecForDelegation(
    id: string,
    opts?: ResolveDelegationOptions,
  ): Promise<DelegatedMcpServerSpec | null> {
    const [row] = await this.db.select().from(mcpServers).where(eq(mcpServers.id, id));
    if (!row) return null;
    const entries = await this.db
      .select()
      .from(mcpServerEntries)
      .where(eq(mcpServerEntries.serverId, id))
      .orderBy(asc(mcpServerEntries.key));
    return entriesToDelegationSpec(row, entries, this.masterKey, opts);
  }

  private async hydrate(rows: readonly McpServerRow[]): Promise<McpServerDto[]> {
    if (rows.length === 0) return [];
    const entries = await this.db
      .select()
      .from(mcpServerEntries)
      .where(inArray(mcpServerEntries.serverId, rows.map((r) => r.id)))
      .orderBy(asc(mcpServerEntries.key));
    const entriesByServer = groupEntries(entries);
    return rows.map((row) => serverRowToDto(row, entriesByServer.get(row.id) ?? [], this.masterKey));
  }

  private async applyEntryUpdates(
    db: McpServerDbTransaction,
    serverId: string,
    transport: McpTransport,
    envInput: UpdateMcpServerInput['env'],
    headersInput: UpdateMcpServerInput['headers'],
    transportChangedFamily: boolean,
  ): Promise<void> {
    const existingEntries = await db
      .select()
      .from(mcpServerEntries)
      .where(eq(mcpServerEntries.serverId, serverId));
    const byKey = new Map(existingEntries.map((e) => [`${e.kind}:${e.key}`, e] as const));
    const now = new Date();
    const toDelete: string[] = [];
    const toInsert: (typeof mcpServerEntries.$inferInsert)[] = [];

    const processKind = (
      kind: McpServerEntryKind,
      input: UpdateMcpServerInput['env'] | UpdateMcpServerInput['headers'],
    ): void => {
      if (input === undefined && !transportChangedFamily) return;
      const keepKeys = new Set<string>();
      for (const entry of input ?? []) {
        const key = entry.key.trim();
        keepKeys.add(`${kind}:${key}`);
        const existingEntry = byKey.get(`${kind}:${key}`);
        const isSecret = entry.isSecret ?? existingEntry?.isSecret ?? true;
        if (entry.value !== undefined) {
          // Rotate / replace (or create).
          if (existingEntry) {
            toDelete.push(existingEntry.id);
          }
          toInsert.push({
            id: randomUUID(),
            serverId,
            kind,
            key,
            encryptedValue: encryptSecret(entry.value, this.masterKey),
            isSecret,
            createdAt: now,
            updatedAt: now,
          });
        } else if (existingEntry) {
          if (existingEntry.isSecret !== isSecret) {
            // Toggling secrecy requires re-encrypting with the new flag.
            const plaintext = decryptSecret(existingEntry.encryptedValue, this.masterKey);
            toDelete.push(existingEntry.id);
            toInsert.push({
              id: randomUUID(),
              serverId,
              kind,
              key,
              encryptedValue: encryptSecret(plaintext, this.masterKey),
              isSecret,
              createdAt: existingEntry.createdAt,
              updatedAt: now,
            });
          }
          // Otherwise: preserve the existing ciphertext untouched.
        } else {
          throw new McpServerError(
            `Entry "${key}" (${kind}) is new; a value is required when adding it.`,
          );
        }
      }
      // Keys absent from the provided array are deleted.
      for (const [compositeKey, row] of byKey) {
        if (row.kind === kind && !keepKeys.has(compositeKey)) {
          toDelete.push(row.id);
        }
      }
    };

    processKind('env', envInput);
    processKind('header', headersInput);

    if (transportChangedFamily) {
      // Drop entries of the obsolete transport family.
      const obsoleteKind: McpServerEntryKind = isRemoteMcpTransport(transport) ? 'env' : 'header';
      for (const [compositeKey, row] of byKey) {
        if (row.kind === obsoleteKind) {
          toDelete.push(row.id);
        }
      }
    }

    if (toDelete.length > 0) {
      await db
        .delete(mcpServerEntries)
        .where(inArray(mcpServerEntries.id, Array.from(new Set(toDelete))));
    }
    if (toInsert.length > 0) {
      await db.insert(mcpServerEntries).values(toInsert);
    }
  }
}

function groupEntries(
  entries: readonly McpServerEntryRow[],
): Map<string, McpServerEntryRow[]> {
  const map = new Map<string, McpServerEntryRow[]>();
  for (const entry of entries) {
    const list = map.get(entry.serverId);
    if (list) {
      list.push(entry);
    } else {
      map.set(entry.serverId, [entry]);
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// In-memory store (tests / no-DB mode)
// ---------------------------------------------------------------------------

interface InMemoryServerRecord {
  row: McpServerRow;
  entries: McpServerEntryRow[];
}

export class InMemoryMcpServerStore implements McpServerStore {
  private readonly servers = new Map<string, InMemoryServerRecord>();

  constructor(private readonly masterKey: Buffer) {}

  seed(record: InMemoryServerRecord): void {
    this.servers.set(record.row.id, {
      row: { ...record.row },
      entries: record.entries.map((e) => ({ ...e })),
    });
  }

  async list(options: ListMcpServersOptions = {}): Promise<McpServerDto[]> {
    let rows = Array.from(this.servers.values()).map((s) => ({
      row: s.row,
      entries: s.entries,
    }));
    if (options.projectId !== undefined) {
      if (options.projectId === null) {
        rows = rows.filter((s) => s.row.scope === 'global');
      } else if (options.includeGlobal !== false) {
        rows = rows.filter(
          (s) => s.row.scope === 'global' || s.row.projectId === options.projectId,
        );
      } else {
        rows = rows.filter((s) => s.row.projectId === options.projectId);
      }
    }
    if (options.enabledOnly) {
      rows = rows.filter((s) => s.row.enabled);
    }
    rows.sort((a, b) => a.row.name.localeCompare(b.row.name));
    return rows.map((s) => this.toDto(s.row, s.entries));
  }

  async getById(id: string): Promise<McpServerDto | null> {
    const record = this.servers.get(id);
    if (!record) return null;
    return this.toDto(record.row, record.entries);
  }

  async create(input: CreateMcpServerInput): Promise<McpServerDto> {
    const scope = input.scope ?? 'global';
    const projectId = scope === 'global' ? null : input.projectId ?? null;
    if (scope === 'project' && !projectId) {
      throw new McpServerError('Project MCP servers require a projectId.');
    }
    const name = normalizeName(input.name);
    if (RESERVED_NAME_SET.has(name)) {
      throw new McpServerError(`MCP server name "${name}" is reserved by AgentMesh.`);
    }
    const duplicate = Array.from(this.servers.values()).some(
      (s) =>
        s.row.name === name &&
        (scope === 'global'
          ? s.row.scope === 'global'
          : s.row.scope === 'project' && s.row.projectId === projectId),
    );
    if (duplicate) {
      throw new McpServerConflictError(
        scope === 'global'
          ? `A global MCP server named "${name}" already exists.`
          : `A project MCP server named "${name}" already exists for this project.`,
      );
    }

    const transport = input.transport;
    const command = transport === 'stdio' ? input.command?.trim() || null : null;
    const args =
      transport === 'stdio' ? (input.args ?? []).map((a) => a.trim()).filter(Boolean) : [];
    const url = transport === 'stdio' ? null : input.url?.trim() || null;
    if (transport === 'stdio' && !command) {
      throw new McpServerError('stdio MCP servers require a command.');
    }
    if (transport !== 'stdio') {
      if (!url) {
        throw new McpServerError('Remote MCP servers require a url.');
      }
      try {
        validateMcpServerUrl(url);
      } catch (err) {
        throw new McpServerError(err instanceof Error ? err.message : 'Invalid MCP server URL');
      }
    }

    const allowDelegation = transport === 'http' ? input.allowDelegation ?? false : false;
    const delegatedAllowedTools =
      transport === 'http' ? normalizeDelegatedAllowedTools(input.delegatedAllowedTools) : [];
    const delegatedToolPrefix =
      transport === 'http' ? normalizeDelegatedToolPrefix(input.delegatedToolPrefix) : null;
    if (
      delegatedToolPrefix &&
      Array.from(this.servers.values()).some(
        (s) => s.row.delegatedToolPrefix === delegatedToolPrefix,
      )
    ) {
      throw new McpServerConflictError(
        `Delegated tool prefix "${delegatedToolPrefix}" is already used by another MCP server.`,
      );
    }

    const now = new Date();
    const id = randomUUID();
    const row: McpServerRow = {
      id,
      scope,
      projectId,
      name,
      description: input.description?.trim() ?? '',
      transport,
      command,
      argsJson: args,
      url,
      enabled: input.enabled ?? true,
      allowInPlanMode: input.allowInPlanMode ?? false,
      approvalMode: input.approvalMode ?? 'off',
      toolPolicies: normalizeToolPolicies(input.toolPolicies),
      allowDelegation,
      delegatedAllowedTools,
      delegatedToolPrefix,
      createdAt: now,
      updatedAt: now,
    };
    const entries: McpServerEntryRow[] = [];
    for (const entry of [...(input.env ?? []), ...(input.headers ?? [])]) {
      entries.push({
        id: randomUUID(),
        serverId: id,
        kind: entry.kind,
        key: entry.key.trim(),
        encryptedValue: encryptSecret(entry.value, this.masterKey),
        isSecret: entry.isSecret ?? true,
        createdAt: now,
        updatedAt: now,
      });
    }
    this.servers.set(id, { row, entries });
    return this.toDto(row, entries);
  }

  async update(id: string, input: UpdateMcpServerInput): Promise<McpServerDto | null> {
    const record = this.servers.get(id);
    if (!record) return null;
    const existing = record.row;
    const merged = mergeServerState(existing, input);
    const transportChangedFamily =
      isRemoteMcpTransport(merged.transport) !== isRemoteMcpTransport(existing.transport);

    if (
      merged.name !== existing.name &&
      Array.from(this.servers.values()).some(
        (s) =>
          s.row.id !== id &&
          s.row.name === merged.name &&
          ((existing.scope === 'global' && s.row.scope === 'global') ||
            (existing.scope === 'project' &&
              s.row.scope === 'project' &&
              s.row.projectId === existing.projectId)),
      )
    ) {
      throw new McpServerConflictError(`An MCP server named "${merged.name}" already exists.`);
    }

    // Validate target-change secret policy and entry updates BEFORE mutating
    // the row/entries so a rejected update leaves stored state untouched.
    assertTargetChangeSecretsHandled(existing, merged, record.entries, input.env, input.headers);
    if (input.env !== undefined || input.headers !== undefined) {
      assertEntryUpdatesValid(record.entries, input.env, input.headers);
    }

    const nextPrefix = merged.transport === 'http' ? merged.delegatedToolPrefix : null;
    if (
      nextPrefix &&
      nextPrefix !== existing.delegatedToolPrefix &&
      Array.from(this.servers.values()).some(
        (s) => s.row.id !== id && s.row.delegatedToolPrefix === nextPrefix,
      )
    ) {
      throw new McpServerConflictError(
        `Delegated tool prefix "${nextPrefix}" is already used by another MCP server.`,
      );
    }

    const now = new Date();
    record.row = {
      ...record.row,
      name: merged.name,
      description: merged.description,
      transport: merged.transport,
      command: merged.command,
      argsJson: merged.args,
      url: merged.url,
      enabled: merged.enabled,
      allowInPlanMode: merged.allowInPlanMode,
      approvalMode: merged.approvalMode,
      toolPolicies: merged.toolPolicies,
      allowDelegation: merged.transport === 'http' ? merged.allowDelegation : false,
      delegatedAllowedTools:
        merged.transport === 'http' ? merged.delegatedAllowedTools : [],
      delegatedToolPrefix: nextPrefix,
      updatedAt: now,
    };

    if (input.env !== undefined || input.headers !== undefined || transportChangedFamily) {
      this.applyEntryUpdates(record, input, transportChangedFamily, now);
    }
    return this.toDto(record.row, record.entries);
  }

  async delete(id: string): Promise<boolean> {
    return this.servers.delete(id);
  }

  async resolveEffectiveMcpServers(
    projectId: string | null,
    opts: { planMode: boolean },
  ): Promise<TurnMcpServerSpec[]> {
    const rows = Array.from(this.servers.values()).filter((s) => {
      if (!s.row.enabled) return false;
      if (RESERVED_NAME_SET.has(s.row.name)) return false;
      if (s.row.scope === 'global') return true;
      return projectId !== null && s.row.projectId === projectId;
    });
    const byName = new Map<string, InMemoryServerRecord>();
    for (const s of rows) {
      if (s.row.scope === 'global') byName.set(s.row.name, s);
    }
    for (const s of rows) {
      if (s.row.scope === 'project') byName.set(s.row.name, s);
    }
    return Array.from(byName.values())
      .filter((s) => (opts.planMode ? s.row.allowInPlanMode : true))
      .sort((a, b) => a.row.name.localeCompare(b.row.name))
      .map((s) => withPlanMode(entriesToSpec(s.row, s.entries, this.masterKey), opts.planMode));
  }

  async resolveSpecForTest(id: string): Promise<TurnMcpServerSpec | null> {
    const record = this.servers.get(id);
    if (!record) return null;
    return entriesToSpec(record.row, record.entries, this.masterKey);
  }

  async resolveSpecForDelegation(
    id: string,
    opts?: ResolveDelegationOptions,
  ): Promise<DelegatedMcpServerSpec | null> {
    const record = this.servers.get(id);
    if (!record) return null;
    return entriesToDelegationSpec(record.row, record.entries, this.masterKey, opts);
  }

  private applyEntryUpdates(
    record: InMemoryServerRecord,
    input: UpdateMcpServerInput,
    transportChangedFamily: boolean,
    now: Date,
  ): void {
    const processKind = (
      kind: McpServerEntryKind,
      entriesInput: UpdateMcpServerInput['env'] | UpdateMcpServerInput['headers'],
    ): void => {
      if (entriesInput === undefined && !transportChangedFamily) return;
      const next: McpServerEntryRow[] = [];
      for (const entry of entriesInput ?? []) {
        const key = entry.key.trim();
        const existingEntry = record.entries.find((e) => e.kind === kind && e.key === key);
        const isSecret = entry.isSecret ?? existingEntry?.isSecret ?? true;
        if (entry.value !== undefined) {
          next.push({
            id: existingEntry?.id ?? randomUUID(),
            serverId: record.row.id,
            kind,
            key,
            encryptedValue: encryptSecret(entry.value, this.masterKey),
            isSecret,
            createdAt: existingEntry?.createdAt ?? now,
            updatedAt: now,
          });
        } else if (existingEntry) {
          if (existingEntry.isSecret !== isSecret) {
            const plaintext = decryptSecret(existingEntry.encryptedValue, this.masterKey);
            next.push({
              ...existingEntry,
              encryptedValue: encryptSecret(plaintext, this.masterKey),
              isSecret,
              updatedAt: now,
            });
          } else {
            // Preserve the existing ciphertext untouched.
            next.push({ ...existingEntry });
          }
        } else {
          throw new McpServerError(
            `Entry "${key}" (${kind}) is new; a value is required when adding it.`,
          );
        }
      }
      // Replace this kind wholesale: keys absent from the input are deleted.
      record.entries = [...record.entries.filter((e) => e.kind !== kind), ...next];
    };

    processKind('env', input.env);
    processKind('header', input.headers);
    if (transportChangedFamily) {
      const obsoleteKind: McpServerEntryKind = isRemoteMcpTransport(record.row.transport)
        ? 'env'
        : 'header';
      record.entries = record.entries.filter((e) => e.kind !== obsoleteKind);
    }
  }

  private toDto(row: McpServerRow, entries: readonly McpServerEntryRow[]): McpServerDto {
    return {
      id: row.id,
      scope: row.scope,
      projectId: row.projectId,
      name: row.name,
      description: row.description,
      transport: row.transport,
      command: row.command,
      args: row.argsJson ?? [],
      url: row.url,
      enabled: row.enabled,
      allowInPlanMode: row.allowInPlanMode,
      approvalMode: row.approvalMode ?? 'off',
      toolPolicies: row.toolPolicies ?? [],
      allowDelegation: row.allowDelegation ?? false,
      delegatedAllowedTools: row.delegatedAllowedTools ?? [],
      delegatedToolPrefix: row.delegatedToolPrefix ?? null,
      env: entries
        .filter((e) => e.kind === 'env')
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((e) => entryRowToDto(e, this.masterKey)),
      headers: entries
        .filter((e) => e.kind === 'header')
        .sort((a, b) => a.key.localeCompare(b.key))
        .map((e) => entryRowToDto(e, this.masterKey)),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }
}