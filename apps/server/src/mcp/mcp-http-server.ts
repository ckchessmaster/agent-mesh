import { isIP } from 'node:net';
import type { MemoryDto } from '@agentmesh/shared';
import {
  CreateCustomSkillSchema,
  CreateMcpServerInputSchema,
  MemoryCategorySchema,
  MemoryScopeSchema,
  SessionModeSchema,
  UpdateCustomSkillSchema,
  UpdateMcpServerInputSchema,
  type McpKeyScope,
} from '@agentmesh/shared';
import { z, ZodError } from 'zod';
import type { MemoryStore } from '../memories/memory-store.js';
import {
  CustomSkillConflictError,
  type CustomSkillStore,
} from '../skills/custom-skill-store.js';
import type { ProjectStore } from '../projects/project-store.js';
import type { RepoStore } from '../repos/repo-service.js';
import type { SessionStore } from '../sessions/session-store.js';
import {
  ProjectNotFoundError,
  RepoNotFoundError,
  SessionNotFoundError,
} from '../sessions/session-orchestrator.js';
import type { SessionOrchestrator } from '../sessions/session-orchestrator.js';
import {
  McpServerError,
  McpServerConflictError,
  type McpServerStore,
} from './mcp-server-store.js';
import type { McpKeyDto } from '../security/mcp-key-store.js';

export const INBOUND_MCP_SERVER_NAME = 'agentmesh';
/** Version reported in `initialize.serverInfo` (matches the server package line). */
export const INBOUND_MCP_SERVER_VERSION = '3.0.0';
/** Default negotiated protocol version (matches the runner-side stdio servers). */
export const INBOUND_MCP_PROTOCOL_VERSION = '2024-11-05';
export const INBOUND_MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const;

export interface McpPolicyConfig {
  /** When true, hides and rejects all non-`:read` tools regardless of key scopes. */
  readOnly?: boolean;
  /** When false (default), blocks registering or updating `stdio` MCP servers over `/mcp`. */
  allowStdioRegistration?: boolean;
  /** When false (default), blocks remote MCP server URLs targeting loopback/private/internal hosts. */
  allowPrivateServerUrls?: boolean;
  /** When false, hides and rejects `sessions:write` tools over `/mcp`. */
  allowSessionWrites?: boolean;
  /** Maximum JSON-RPC messages permitted in a single batch array (default 20). */
  maxBatchSize?: number;
}

export const DEFAULT_MCP_POLICY: Required<McpPolicyConfig> = {
  readOnly: false,
  allowStdioRegistration: false,
  allowPrivateServerUrls: false,
  allowSessionWrites: true,
  maxBatchSize: 20,
};

function resolvePolicy(policy?: McpPolicyConfig): Required<McpPolicyConfig> {
  return {
    readOnly: policy?.readOnly ?? DEFAULT_MCP_POLICY.readOnly,
    allowStdioRegistration:
      policy?.allowStdioRegistration ?? DEFAULT_MCP_POLICY.allowStdioRegistration,
    allowPrivateServerUrls:
      policy?.allowPrivateServerUrls ?? DEFAULT_MCP_POLICY.allowPrivateServerUrls,
    allowSessionWrites: policy?.allowSessionWrites ?? DEFAULT_MCP_POLICY.allowSessionWrites,
    maxBatchSize: policy?.maxBatchSize ?? DEFAULT_MCP_POLICY.maxBatchSize,
  };
}

function isToolPermittedByPolicy(scope: McpKeyScope, policy: Required<McpPolicyConfig>): boolean {
  if (policy.readOnly && !scope.endsWith(':read')) {
    return false;
  }
  if (!policy.allowSessionWrites && scope === 'sessions:write') {
    return false;
  }
  return true;
}

export interface McpToolDeps {
  memoryStore: MemoryStore;
  customSkillStore: CustomSkillStore;
  projectStore: ProjectStore;
  repoStore: RepoStore;
  sessionStore: SessionStore;
  sessionOrchestrator: SessionOrchestrator;
  mcpServerStore: McpServerStore;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  /** Capability scope the calling key must carry. */
  scope: McpKeyScope;
  inputSchema: Record<string, unknown>;
}

export type McpToolErrorCode =
  | 'forbidden'
  | 'not_found'
  | 'validation_error'
  | 'conflict'
  | 'internal_error';

/** Tool-level failure surfaced as an `isError: true` tool result. */
export class McpToolError extends Error {
  constructor(
    readonly errorCode: McpToolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'McpToolError';
  }
}

export interface McpToolCallContext {
  key: McpKeyDto;
  deps: McpToolDeps;
  policy?: McpPolicyConfig;
  logger?: {
    error: (obj: unknown, msg?: string) => void;
    warn?: (obj: unknown, msg?: string) => void;
  };
}

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface McpJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
}

export interface McpJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpPayloadOutcome {
  /** 200 for request responses, 202 for notification-only payloads. */
  status: 200 | 202;
  /** `null` for 202 responses (empty body per Streamable HTTP). */
  body: McpJsonRpcResponse | McpJsonRpcResponse[] | null;
}

// ---------------------------------------------------------------------------
// Project allowlist helpers
// ---------------------------------------------------------------------------

/**
 * Global resources (projectId === null) are always readable. Project
 * resources are readable when the key is unrestricted (`null` allowlist) or
 * the project is explicitly allowlisted.
 */
export function isProjectResourceAllowed(key: McpKeyDto, projectId: string | null): boolean {
  if (projectId === null) return true;
  if (key.allowedProjectIds === null) return true;
  return key.allowedProjectIds.includes(projectId);
}

/**
 * Sessions are scoped strictly: a project-restricted key may ONLY access
 * sessions attached to one of its allowlisted projects (never unscoped global sessions).
 */
export function canAccessSession(key: McpKeyDto, projectId: string | null): boolean {
  if (key.allowedProjectIds === null) return true;
  if (projectId === null) return false;
  return key.allowedProjectIds.includes(projectId);
}

/**
 * Strict mutation guard: project-restricted keys may ONLY create, update, or
 * delete resources inside their allowlisted projects — never global resources.
 */
export function assertMutationAllowed(key: McpKeyDto, projectId: string | null): void {
  if (key.allowedProjectIds === null) return;
  if (projectId === null) {
    throw new McpToolError(
      'forbidden',
      'Project-scoped MCP keys cannot create, modify, or delete global resources.',
    );
  }
  if (!key.allowedProjectIds.includes(projectId)) {
    throw new McpToolError(
      'forbidden',
      `Project "${projectId}" is not in this MCP key's allowed project list.`,
    );
  }
}

function assertProjectAllowed(key: McpKeyDto, projectId: string | null): void {
  if (!isProjectResourceAllowed(key, projectId)) {
    throw new McpToolError(
      'forbidden',
      `Project "${projectId ?? 'null'}" is not in this MCP key's allowed project list.`,
    );
  }
}

function assertSessionAllowed(key: McpKeyDto, projectId: string | null): void {
  if (!canAccessSession(key, projectId)) {
    throw new McpToolError(
      'forbidden',
      projectId === null
        ? 'Project-scoped MCP keys cannot access unscoped global sessions.'
        : `Project "${projectId}" is not in this MCP key's allowed project list.`,
    );
  }
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase();
  if (ip === '::' || ip === '::1') return true;
  // IPv4-mapped IPv6 dotted form: ::ffff:127.0.0.1
  const dottedMatch = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (dottedMatch?.[1]) {
    return isPrivateIpv4(dottedMatch[1]);
  }
  // IPv4-mapped IPv6 hex form: ::ffff:7f00:1 or 0:0:0:0:0:ffff:7f00:1
  const hexMatch = /(?:^|:)ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (hexMatch?.[1] && hexMatch[2]) {
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  const firstHextet = ip.split(':')[0] ?? '';
  if (firstHextet) {
    const val = parseInt(firstHextet, 16);
    if (Number.isFinite(val)) {
      if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((val & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
  }
  return false;
}

/**
 * Returns true if a remote MCP server URL points to loopback, private RFC1918,
 * link-local/metadata, CGNAT/Tailscale, or internal cluster/local hostnames.
 */
export function isPrivateOrInternalMcpUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return true;
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!hostname) return true;

  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.svc') ||
    hostname.endsWith('.cluster.local')
  ) {
    return true;
  }

  const ipVersion = isIP(hostname);
  if (ipVersion === 4) {
    return isPrivateIpv4(hostname);
  }
  if (ipVersion === 6) {
    return isPrivateIpv6(hostname);
  }

  // Block single-label hostnames (e.g. `seaweedfs`, `postgres`, `metadata`)
  if (!hostname.includes('.')) {
    return true;
  }

  return false;
}

const SLASH_SHIP_RE = /^\/ship\b/i;

// ---------------------------------------------------------------------------
// Tool argument schemas
// ---------------------------------------------------------------------------

const IdArgSchema = z.object({ id: z.string().trim().min(1) });

const MemorySearchArgsSchema = z.object({
  query: z.string().trim().max(500).optional(),
  scope: z.enum(['all', 'global', 'project']).optional(),
  category: MemoryCategorySchema.optional(),
  tags: z
    .union([z.string().trim().max(500), z.array(z.string().trim().min(1).max(48)).max(16)])
    .optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

const MemorySaveArgsSchema = z.object({
  title: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(32_000),
  scope: MemoryScopeSchema.optional(),
  projectId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v === undefined ? null : v)),
  category: MemoryCategorySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
  pinned: z.boolean().optional(),
});

const MemoryUpdateArgsSchema = z.object({
  id: z.string().trim().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  content: z.string().trim().min(1).max(32_000).optional(),
  category: MemoryCategorySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
});

const SkillListArgsSchema = z.object({
  projectId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v === undefined ? null : v)),
});

const SkillIdArgsSchema = IdArgSchema;

const ProjectIdArgsSchema = z.object({
  id: z.string().trim().min(1),
});

const SessionListArgsSchema = z.object({
  projectId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v === undefined ? null : v)),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const SessionIdArgsSchema = z.object({ sessionId: z.string().trim().min(1) });

const SessionCreateArgsSchema = z.object({
  projectId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v === undefined ? null : v)),
  repoId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v === undefined ? null : v)),
  title: z.string().trim().min(1).max(200).optional(),
  mode: SessionModeSchema.optional(),
  memoryEnabled: z.boolean().optional(),
  initialMessage: z.string().trim().min(1).optional(),
});

const SessionSendMessageArgsSchema = z.object({
  sessionId: z.string().trim().min(1),
  content: z.string().trim().min(1),
});

const SessionCancelArgsSchema = z.object({
  sessionId: z.string().trim().min(1),
  reason: z.string().trim().max(500).optional(),
});

const McpServerIdArgsSchema = IdArgSchema;

function parseArgs<T>(schema: z.ZodType<T>, args: Record<string, unknown>): T {
  try {
    return schema.parse(args ?? {});
  } catch (err) {
    if (err instanceof ZodError) {
      throw new McpToolError(
        'validation_error',
        `Invalid arguments: ${err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`,
      );
    }
    throw err;
  }
}

function normalizeTags(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const tags = raw
      .filter((t): t is string => typeof t === 'string')
      .map((t) => t.trim())
      .filter(Boolean);
    return tags.length > 0 ? tags : undefined;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const tags = raw
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    return tags.length > 0 ? tags : undefined;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Tool definitions + implementations
// ---------------------------------------------------------------------------

interface ToolImplementation {
  definition: McpToolDefinition;
  execute(args: Record<string, unknown>, ctx: McpToolCallContext): Promise<unknown>;
}

/**
 * Loads a memory and enforces the calling key's project allowlist. Global
 * memories are always reachable; project memories only when allowlisted.
 */
async function loadAccessibleMemory(
  ctx: McpToolCallContext,
  id: string,
): Promise<MemoryDto> {
  const memory = await ctx.deps.memoryStore.getById(id);
  if (!memory) {
    throw new McpToolError('not_found', `Memory "${id}" not found.`);
  }
  assertProjectAllowed(ctx.key, memory.projectId ?? null);
  return memory;
}

async function loadAccessibleSession(ctx: McpToolCallContext, sessionId: string) {
  const session = await ctx.deps.sessionStore.getById(sessionId);
  if (!session) {
    throw new McpToolError('not_found', `Session "${sessionId}" not found.`);
  }
  assertSessionAllowed(ctx.key, session.projectId ?? null);
  return session;
}

async function loadAccessibleSkill(ctx: McpToolCallContext, id: string) {
  const skill = await ctx.deps.customSkillStore.getById(id);
  if (!skill) {
    throw new McpToolError('not_found', `Custom skill "${id}" not found.`);
  }
  assertProjectAllowed(ctx.key, skill.projectId ?? null);
  return skill;
}

async function loadAccessibleMcpServer(ctx: McpToolCallContext, id: string) {
  const server = await ctx.deps.mcpServerStore.getById(id);
  if (!server) {
    throw new McpToolError('not_found', `MCP server "${id}" not found.`);
  }
  if (server.scope === 'project') {
    assertProjectAllowed(ctx.key, server.projectId ?? null);
  }
  return server;
}

async function assertProjectExists(ctx: McpToolCallContext, projectId: string): Promise<void> {
  assertProjectAllowed(ctx.key, projectId);
  const project = await ctx.deps.projectStore.getById(projectId);
  if (!project) {
    throw new McpToolError('not_found', `Project "${projectId}" not found.`);
  }
}

const TOOL_IMPLEMENTATIONS: ToolImplementation[] = [
  // ---------------- memories ----------------
  {
    definition: {
      name: 'memory_search',
      description:
        'Search persistent AgentMesh memories (global + projects allowed for this key) via full-text search.',
      scope: 'memories:read',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search terms.' },
          scope: { type: 'string', enum: ['all', 'global', 'project'] },
          category: { type: 'string' },
          tags: { type: 'string', description: 'Comma-separated tags; a memory must contain all.' },
          limit: { type: 'integer', minimum: 1, maximum: 50, default: 10 },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(MemorySearchArgsSchema, rawArgs);
      const requestedLimit = args.limit ?? 10;
      const result = await ctx.deps.memoryStore.search({
        q: args.query,
        scope: args.scope ?? 'all',
        category: args.category,
        tags: normalizeTags(args.tags),
        limit: ctx.key.allowedProjectIds !== null ? 50 : requestedLimit,
      });
      const memories = result.memories
        .filter((m) => isProjectResourceAllowed(ctx.key, m.projectId ?? null))
        .slice(0, requestedLimit);
      return { memories, total: memories.length };
    },
  },
  {
    definition: {
      name: 'memory_get',
      description: 'Read a single persistent memory (full content) by id.',
      scope: 'memories:read',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(IdArgSchema, rawArgs);
      const memory = await loadAccessibleMemory(ctx, args.id);
      await ctx.deps.memoryStore.touchAccessed(memory.id);
      return { memory };
    },
  },
  {
    definition: {
      name: 'memory_save',
      description:
        'Save a new durable memory. Always attributed to the agent; never saves user attribution, secrets, or pinned state changes.',
      scope: 'memories:write',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          content: { type: 'string' },
          scope: { type: 'string', enum: ['global', 'project'] },
          projectId: { type: 'string', description: 'Required when scope is "project".' },
          category: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['title', 'content'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(MemorySaveArgsSchema, rawArgs);
      if (args.pinned === true || (rawArgs && rawArgs['pinned'] === true)) {
        throw new McpToolError(
          'forbidden',
          'MCP key callers cannot create pinned memories.',
        );
      }
      const scope = args.scope ?? (args.projectId ? 'project' : 'global');
      let projectId: string | null = null;

      if (scope === 'project') {
        if (!args.projectId) {
          throw new McpToolError(
            'validation_error',
            'Project-scoped memories require a projectId; pass scope "global" for a global memory.',
          );
        }
        await assertProjectExists(ctx, args.projectId);
        projectId = args.projectId;
      }

      assertMutationAllowed(ctx.key, projectId);

      const memory = await ctx.deps.memoryStore.create({
        scope,
        projectId,
        title: args.title,
        content: args.content,
        category: args.category,
        tags: args.tags,
        pinned: false,
        // Guardrails: MCP-key callers are agent writers, never user-attributed.
        source: 'agent',
        sourceSessionId: null,
      });
      return { memory, saved: true };
    },
  },
  {
    definition: {
      name: 'memory_update',
      description:
        'Update an existing memory (title, content, category, or tags). Scope, project, source, and pinned state cannot be changed.',
      scope: 'memories:write',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          category: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['id'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(MemoryUpdateArgsSchema, rawArgs);
      // Explicit guardrail mirror of the runner memory routes: these fields are
      // never mutable by agent/MCP callers even when supplied.
      for (const forbiddenField of ['source', 'scope', 'projectId', 'pinned']) {
        if (rawArgs && forbiddenField in rawArgs) {
          throw new McpToolError(
            'forbidden',
            `MCP key callers cannot change "${forbiddenField}" of a memory.`,
          );
        }
      }
      const existing = await loadAccessibleMemory(ctx, args.id);
      assertMutationAllowed(ctx.key, existing.projectId ?? null);
      if (existing.pinned) {
        throw new McpToolError(
          'forbidden',
          'Pinned memories are protected from MCP key updates. Ask a user to unpin or edit it.',
        );
      }
      if (existing.source === 'user') {
        throw new McpToolError(
          'forbidden',
          'User-created memories are protected from MCP key updates.',
        );
      }
      if (
        args.title === undefined &&
        args.content === undefined &&
        args.category === undefined &&
        args.tags === undefined
      ) {
        throw new McpToolError(
          'validation_error',
          'memory_update requires at least one of title, content, category, or tags.',
        );
      }
      const memory = await ctx.deps.memoryStore.update(existing.id, {
        title: args.title,
        content: args.content,
        category: args.category,
        tags: args.tags,
      });
      if (!memory) {
        throw new McpToolError('not_found', `Memory "${args.id}" not found.`);
      }
      return { memory };
    },
  },
  {
    definition: {
      name: 'memory_delete',
      description:
        'Delete an agent-created, non-pinned memory by id. Pinned and user-created memories are protected.',
      scope: 'memories:delete',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(IdArgSchema, rawArgs);
      const memory = await loadAccessibleMemory(ctx, args.id);
      assertMutationAllowed(ctx.key, memory.projectId ?? null);
      if (memory.pinned) {
        throw new McpToolError(
          'forbidden',
          'Pinned memories are protected from MCP key deletion. Ask a user to unpin or remove it.',
        );
      }
      if (memory.source === 'user') {
        throw new McpToolError('forbidden', 'User-created memories are protected from MCP key deletion.');
      }
      const deleted = await ctx.deps.memoryStore.delete(memory.id);
      if (!deleted) {
        throw new McpToolError('not_found', `Memory "${args.id}" not found.`);
      }
      return { deleted: true, id: memory.id };
    },
  },

  // ---------------- skills ----------------
  {
    definition: {
      name: 'skill_list',
      description: 'List custom AgentMesh skills (global + projects allowed for this key).',
      scope: 'skills:read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: 'Optional project filter.' },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(SkillListArgsSchema, rawArgs);
      if (args.projectId !== null && args.projectId !== undefined) {
        assertProjectAllowed(ctx.key, args.projectId);
      }
      const skills = await ctx.deps.customSkillStore.list({
        ...(args.projectId ? { projectId: args.projectId } : {}),
        includeGlobal: true,
      });
      const visible = skills.filter((s) => isProjectResourceAllowed(ctx.key, s.projectId ?? null));
      return { skills: visible, total: visible.length };
    },
  },
  {
    definition: {
      name: 'skill_get',
      description: 'Read a single custom skill (full markdown content) by id.',
      scope: 'skills:read',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(SkillIdArgsSchema, rawArgs);
      const skill = await loadAccessibleSkill(ctx, args.id);
      return { skill };
    },
  },
  {
    definition: {
      name: 'skill_create',
      description: 'Create a custom AgentMesh skill (global or project-scoped).',
      scope: 'skills:write',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          description: { type: 'string' },
          slashCommand: { type: 'string' },
          projectId: { type: 'string' },
          content: { type: 'string' },
          enabled: { type: 'boolean' },
        },
        required: ['name', 'content'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const input = parseArgs(CreateCustomSkillSchema, rawArgs);
      assertMutationAllowed(ctx.key, input.projectId ?? null);
      if (input.projectId) {
        await assertProjectExists(ctx, input.projectId);
      }
      if (input.triggerMode === 'always' || input.autoInject === true) {
        throw new McpToolError(
          'forbidden',
          'Always-inject skills (triggerMode="always" / autoInject=true) must be managed in the AgentMesh admin UI.',
        );
      }
      try {
        const skill = await ctx.deps.customSkillStore.create(input);
        return { skill, created: true };
      } catch (err) {
        if (err instanceof CustomSkillConflictError) {
          throw new McpToolError('conflict', err.message);
        }
        throw err;
      }
    },
  },
  {
    definition: {
      name: 'skill_update',
      description: 'Update an existing custom skill by id.',
      scope: 'skills:write',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: true,
      },
    },
    async execute(rawArgs, ctx) {
      const { id, ...rest } = parseArgs(
        z.looseObject({ id: z.string().trim().min(1) }),
        rawArgs,
      );
      const existing = await loadAccessibleSkill(ctx, id);
      assertMutationAllowed(ctx.key, existing.projectId ?? null);
      const input = parseArgs(UpdateCustomSkillSchema, rest);
      if (input.projectId !== undefined) {
        assertMutationAllowed(ctx.key, input.projectId);
        if (input.projectId !== null) {
          await assertProjectExists(ctx, input.projectId);
        }
      }
      if (input.triggerMode === 'always' || input.autoInject === true) {
        throw new McpToolError(
          'forbidden',
          'Always-inject skills (triggerMode="always" / autoInject=true) must be managed in the AgentMesh admin UI.',
        );
      }
      try {
        const skill = await ctx.deps.customSkillStore.update(existing.id, input);
        if (!skill) {
          throw new McpToolError('not_found', `Custom skill "${id}" not found.`);
        }
        return { skill };
      } catch (err) {
        if (err instanceof CustomSkillConflictError) {
          throw new McpToolError('conflict', err.message);
        }
        throw err;
      }
    },
  },
  {
    definition: {
      name: 'skill_delete',
      description: 'Delete a custom skill by id.',
      scope: 'skills:write',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(SkillIdArgsSchema, rawArgs);
      const existing = await loadAccessibleSkill(ctx, args.id);
      assertMutationAllowed(ctx.key, existing.projectId ?? null);
      const deleted = await ctx.deps.customSkillStore.delete(existing.id);
      if (!deleted) {
        throw new McpToolError('not_found', `Custom skill "${args.id}" not found.`);
      }
      return { deleted: true, id: existing.id };
    },
  },

  // ---------------- projects & repos ----------------
  {
    definition: {
      name: 'project_list',
      description: 'List AgentMesh projects (filtered to this key\'s allowed projects).',
      scope: 'projects:read',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    async execute(_rawArgs, ctx) {
      const projects = await ctx.deps.projectStore.list();
      const visible = projects.filter((p) => isProjectResourceAllowed(ctx.key, p.id));
      return { projects: visible, total: visible.length };
    },
  },
  {
    definition: {
      name: 'project_get',
      description: 'Read a single project by id.',
      scope: 'projects:read',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(ProjectIdArgsSchema, rawArgs);
      const project = await ctx.deps.projectStore.getById(args.id);
      if (!project) {
        throw new McpToolError('not_found', `Project "${args.id}" not found.`);
      }
      assertProjectAllowed(ctx.key, project.id);
      return { project };
    },
  },
  {
    definition: {
      name: 'repo_list',
      description: 'List AgentMesh repositories (filtered to projects allowed for this key).',
      scope: 'projects:read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: 'Optional project filter.' },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(SkillListArgsSchema, rawArgs);
      if (args.projectId) {
        await assertProjectExists(ctx, args.projectId);
        const repoIds = new Set(await ctx.deps.projectStore.listLinkedRepoIds(args.projectId));
        const repos = (await ctx.deps.repoStore.list()).filter((r) => repoIds.has(r.id));
        return { repos, total: repos.length };
      }
      if (ctx.key.allowedProjectIds === null) {
        const repos = await ctx.deps.repoStore.list();
        return { repos, total: repos.length };
      }
      const links = await ctx.deps.projectStore.listAllRepoLinks();
      const allowedRepoIds = new Set(
        links.filter((l) => ctx.key.allowedProjectIds!.includes(l.projectId)).map((l) => l.repoId),
      );
      const repos = (await ctx.deps.repoStore.list()).filter((r) => allowedRepoIds.has(r.id));
      return { repos, total: repos.length };
    },
  },

  // ---------------- sessions ----------------
  {
    definition: {
      name: 'session_list',
      description: 'List AgentMesh sessions (filtered to this key\'s allowed projects).',
      scope: 'sessions:read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          includeArchived: { type: 'boolean', default: false },
          limit: { type: 'integer', minimum: 1, maximum: 200 },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(SessionListArgsSchema, rawArgs);
      if (args.projectId) {
        assertProjectAllowed(ctx.key, args.projectId);
      }
      const sessions = await ctx.deps.sessionStore.list({
        ...(args.projectId ? { projectId: args.projectId } : {}),
        includeArchived: args.includeArchived ?? false,
      });
      const visible = sessions
        .filter((s) => canAccessSession(ctx.key, s.projectId ?? null))
        .slice(0, args.limit ?? 100);
      return { sessions: visible, total: visible.length };
    },
  },
  {
    definition: {
      name: 'session_get',
      description: 'Read a single session record by id.',
      scope: 'sessions:read',
      inputSchema: {
        type: 'object',
        properties: { sessionId: { type: 'string' } },
        required: ['sessionId'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(SessionIdArgsSchema, rawArgs);
      const session = await loadAccessibleSession(ctx, args.sessionId);
      return { session };
    },
  },
  {
    definition: {
      name: 'session_create',
      description:
        'Create an AgentMesh session, optionally dispatching an initial message (starts an agent turn).',
      scope: 'sessions:write',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          repoId: { type: 'string' },
          title: { type: 'string' },
          mode: { type: 'string' },
          memoryEnabled: { type: 'boolean' },
          initialMessage: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const policy = resolvePolicy(ctx.policy);
      if (!policy.allowSessionWrites || policy.readOnly) {
        throw new McpToolError('forbidden', 'Session write operations are disabled on /mcp.');
      }
      const args = parseArgs(SessionCreateArgsSchema, rawArgs);
      assertMutationAllowed(ctx.key, args.projectId ?? null);
      if (args.projectId) {
        await assertProjectExists(ctx, args.projectId);
      }
      if (args.initialMessage && SLASH_SHIP_RE.test(args.initialMessage.trim())) {
        throw new McpToolError(
          'forbidden',
          'Triggering /ship via MCP is disabled.',
        );
      }
      if (args.repoId) {
        if (args.projectId) {
          const linkedRepoIds = new Set(await ctx.deps.projectStore.listLinkedRepoIds(args.projectId));
          if (!linkedRepoIds.has(args.repoId)) {
            throw new McpToolError(
              'forbidden',
              `Repository "${args.repoId}" is not linked to project "${args.projectId}".`,
            );
          }
        } else if (ctx.key.allowedProjectIds !== null) {
          const links = await ctx.deps.projectStore.listAllRepoLinks();
          const allowedRepoIds = new Set(
            links
              .filter((l) => ctx.key.allowedProjectIds!.includes(l.projectId))
              .map((l) => l.repoId),
          );
          if (!allowedRepoIds.has(args.repoId)) {
            throw new McpToolError(
              'forbidden',
              `Repository "${args.repoId}" is not linked to any project allowed for this MCP key.`,
            );
          }
        }
      }
      try {
        const result = await ctx.deps.sessionOrchestrator.createSession({
          projectId: args.projectId ?? null,
          repoId: args.repoId ?? null,
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.mode !== undefined ? { mode: args.mode } : {}),
          ...(args.memoryEnabled !== undefined ? { memoryEnabled: args.memoryEnabled } : {}),
          ...(args.initialMessage !== undefined ? { initialMessage: args.initialMessage } : {}),
        });
        return { session: result.session, created: true };
      } catch (err) {
        if (err instanceof ProjectNotFoundError || err instanceof RepoNotFoundError) {
          throw new McpToolError('not_found', err.message);
        }
        throw err;
      }
    },
  },
  {
    definition: {
      name: 'session_send_message',
      description: 'Send a message to an existing session (dispatches an agent turn).',
      scope: 'sessions:write',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['sessionId', 'content'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const policy = resolvePolicy(ctx.policy);
      if (!policy.allowSessionWrites || policy.readOnly) {
        throw new McpToolError('forbidden', 'Session write operations are disabled on /mcp.');
      }
      const args = parseArgs(SessionSendMessageArgsSchema, rawArgs);
      if (SLASH_SHIP_RE.test(args.content.trim())) {
        throw new McpToolError(
          'forbidden',
          'Triggering /ship via MCP is disabled.',
        );
      }
      await loadAccessibleSession(ctx, args.sessionId);
      try {
        const result = await ctx.deps.sessionOrchestrator.sendMessage(args.sessionId, {
          content: args.content,
        });
        return {
          messageId: result.message.id,
          queued: result.queued,
          turnId: result.turnId,
          session: result.session,
        };
      } catch (err) {
        if (err instanceof SessionNotFoundError || err instanceof RepoNotFoundError) {
          throw new McpToolError('not_found', err.message);
        }
        throw err;
      }
    },
  },
  {
    definition: {
      name: 'session_cancel',
      description: 'Cancel the active turn of a session.',
      scope: 'sessions:write',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['sessionId'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const policy = resolvePolicy(ctx.policy);
      if (!policy.allowSessionWrites || policy.readOnly) {
        throw new McpToolError('forbidden', 'Session write operations are disabled on /mcp.');
      }
      const args = parseArgs(SessionCancelArgsSchema, rawArgs);
      await loadAccessibleSession(ctx, args.sessionId);
      try {
        const result = await ctx.deps.sessionOrchestrator.cancelActiveTurn(
          args.sessionId,
          args.reason ?? 'Cancelled via MCP key',
        );
        return result;
      } catch (err) {
        if (err instanceof SessionNotFoundError) {
          throw new McpToolError('not_found', err.message);
        }
        throw err;
      }
    },
  },

  // ---------------- MCP server registry ----------------
  {
    definition: {
      name: 'mcp_server_list',
      description:
        'List registered AgentMesh MCP servers (global + projects allowed for this key). Secret env/header values are always masked.',
      scope: 'mcp_servers:read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(SkillListArgsSchema, rawArgs);
      if (args.projectId) {
        assertProjectAllowed(ctx.key, args.projectId);
      }
      const servers = await ctx.deps.mcpServerStore.list({
        ...(args.projectId ? { projectId: args.projectId } : {}),
        includeGlobal: true,
      });
      const visible = servers.filter(
        (s) => s.scope === 'global' || isProjectResourceAllowed(ctx.key, s.projectId ?? null),
      );
      return { servers: visible, total: visible.length };
    },
  },
  {
    definition: {
      name: 'mcp_server_create',
      description: 'Register a new MCP server (global or project-scoped) for agent turns.',
      scope: 'mcp_servers:write',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          scope: { type: 'string', enum: ['global', 'project'] },
          projectId: { type: 'string' },
          description: { type: 'string' },
          transport: { type: 'string', enum: ['stdio', 'sse', 'http'] },
          command: { type: 'string' },
          args: { type: 'array', items: { type: 'string' } },
          url: { type: 'string' },
          enabled: { type: 'boolean' },
          allowInPlanMode: { type: 'boolean' },
          env: { type: 'array', items: { type: 'object' } },
          headers: { type: 'array', items: { type: 'object' } },
        },
        required: ['name', 'transport'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const policy = resolvePolicy(ctx.policy);
      const input = parseArgs(CreateMcpServerInputSchema, rawArgs);
      const targetProjectId =
        input.scope === 'project' ? (input.projectId ?? null) : (input.projectId ?? null);
      if (input.scope === 'project' || input.projectId) {
        if (!input.projectId) {
          throw new McpToolError(
            'validation_error',
            'Project-scoped MCP servers require a projectId.',
          );
        }
        await assertProjectExists(ctx, input.projectId);
      }
      assertMutationAllowed(ctx.key, targetProjectId);
      if (input.transport === 'stdio' && !policy.allowStdioRegistration) {
        throw new McpToolError(
          'forbidden',
          'Registering stdio MCP servers via /mcp is disabled (MCP_ALLOW_STDIO_REGISTRATION=false).',
        );
      }
      if (
        input.transport !== 'stdio' &&
        input.url &&
        !policy.allowPrivateServerUrls &&
        isPrivateOrInternalMcpUrl(input.url)
      ) {
        throw new McpToolError(
          'forbidden',
          'MCP server URLs targeting loopback, private, link-local, or internal hosts are blocked over /mcp.',
        );
      }
      try {
        const server = await ctx.deps.mcpServerStore.create(input);
        return { server, created: true };
      } catch (err) {
        if (err instanceof McpServerConflictError) {
          throw new McpToolError('conflict', err.message);
        }
        if (err instanceof McpServerError) {
          throw new McpToolError('validation_error', err.message);
        }
        throw err;
      }
    },
  },
  {
    definition: {
      name: 'mcp_server_update',
      description: 'Update an existing registered MCP server by id.',
      scope: 'mcp_servers:write',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: true,
      },
    },
    async execute(rawArgs, ctx) {
      const policy = resolvePolicy(ctx.policy);
      const { id, ...rest } = parseArgs(
        z.looseObject({ id: z.string().trim().min(1) }),
        rawArgs,
      );
      const existing = await loadAccessibleMcpServer(ctx, id);
      assertMutationAllowed(
        ctx.key,
        existing.scope === 'project' ? (existing.projectId ?? null) : null,
      );
      const input = parseArgs(UpdateMcpServerInputSchema, rest);
      const effectiveTransport = input.transport ?? existing.transport;
      if (effectiveTransport === 'stdio' && !policy.allowStdioRegistration) {
        throw new McpToolError(
          'forbidden',
          'Updating or switching to stdio MCP servers via /mcp is disabled (MCP_ALLOW_STDIO_REGISTRATION=false).',
        );
      }
      const effectiveUrl = input.url !== undefined ? input.url : existing.url;
      if (
        effectiveTransport !== 'stdio' &&
        effectiveUrl &&
        !policy.allowPrivateServerUrls &&
        isPrivateOrInternalMcpUrl(effectiveUrl)
      ) {
        throw new McpToolError(
          'forbidden',
          'MCP server URLs targeting loopback, private, link-local, or internal hosts are blocked over /mcp.',
        );
      }
      try {
        const server = await ctx.deps.mcpServerStore.update(existing.id, input);
        if (!server) {
          throw new McpToolError('not_found', `MCP server "${id}" not found.`);
        }
        return { server };
      } catch (err) {
        if (err instanceof McpServerConflictError) {
          throw new McpToolError('conflict', err.message);
        }
        if (err instanceof McpServerError) {
          throw new McpToolError('validation_error', err.message);
        }
        throw err;
      }
    },
  },
  {
    definition: {
      name: 'mcp_server_delete',
      description: 'Delete a registered MCP server by id.',
      scope: 'mcp_servers:write',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(McpServerIdArgsSchema, rawArgs);
      const existing = await loadAccessibleMcpServer(ctx, args.id);
      assertMutationAllowed(
        ctx.key,
        existing.scope === 'project' ? (existing.projectId ?? null) : null,
      );
      const deleted = await ctx.deps.mcpServerStore.delete(existing.id);
      if (!deleted) {
        throw new McpToolError('not_found', `MCP server "${args.id}" not found.`);
      }
      return { deleted: true, id: existing.id };
    },
  },
];

const TOOL_BY_NAME = new Map(TOOL_IMPLEMENTATIONS.map((t) => [t.definition.name, t]));

export const INBOUND_MCP_TOOLS: readonly McpToolDefinition[] = TOOL_IMPLEMENTATIONS.map(
  (t) => t.definition,
);

/** Tool definitions visible to a key: only those whose scope the key carries and policy allows. */
export function listToolsForScopes(
  scopes: readonly string[],
  policy?: McpPolicyConfig,
): McpToolDefinition[] {
  const allowed = new Set(scopes);
  const resolved = resolvePolicy(policy);
  return TOOL_IMPLEMENTATIONS.filter(
    (t) => allowed.has(t.definition.scope) && isToolPermittedByPolicy(t.definition.scope, resolved),
  ).map((t) => t.definition);
}

function toolResultError(err: unknown, ctx?: McpToolCallContext): McpToolResult {
  if (err instanceof McpToolError) {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ errorCode: err.errorCode, message: err.message }) }],
    };
  }
  ctx?.logger?.error({ err }, 'mcp_tool_internal_error');
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ errorCode: 'internal_error', message: 'Internal server error' }) }],
  };
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 protocol handling (stateless Streamable HTTP)
// ---------------------------------------------------------------------------

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
): McpJsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Handles a single JSON-RPC message. Returns `null` for notifications (no
 * response body per JSON-RPC 2.0).
 */
export async function handleMcpJsonRpcMessage(
  message: unknown,
  ctx: McpToolCallContext,
): Promise<McpJsonRpcResponse | null> {
  if (!isPlainObject(message) || message['jsonrpc'] !== '2.0' || typeof message['method'] !== 'string') {
    return jsonRpcError(null, -32600, 'Invalid Request');
  }
  const id =
    typeof message['id'] === 'string' || typeof message['id'] === 'number'
      ? message['id']
      : null;
  const method = message['method'];
  const isNotification = message['id'] === undefined;
  const params = isPlainObject(message['params']) ? message['params'] : {};

  // Notifications never get a response (e.g. notifications/initialized).
  if (isNotification) {
    return null;
  }

  if (method === 'initialize') {
    const requested = typeof params['protocolVersion'] === 'string' ? params['protocolVersion'] : null;
    const protocolVersion =
      requested &&
      (INBOUND_MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : INBOUND_MCP_PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: INBOUND_MCP_SERVER_NAME, version: INBOUND_MCP_SERVER_VERSION },
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: listToolsForScopes(ctx.key.scopes, ctx.policy) },
    };
  }

  if (method === 'tools/call') {
    const policy = resolvePolicy(ctx.policy);
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    const tool = TOOL_BY_NAME.get(name);
    if (!tool) {
      return jsonRpcError(id, -32602, `Unknown tool: ${name || '(missing name)'}`);
    }
    if (
      !ctx.key.scopes.includes(tool.definition.scope) ||
      !isToolPermittedByPolicy(tool.definition.scope, policy)
    ) {
      return {
        jsonrpc: '2.0',
        id,
        result: toolResultError(
          new McpToolError(
            'forbidden',
            !ctx.key.scopes.includes(tool.definition.scope)
              ? `This MCP key does not carry the "${tool.definition.scope}" scope required for ${name}.`
              : `Tool "${name}" is disabled by server MCP policy.`,
          ),
          ctx,
        ),
      };
    }
    const args = isPlainObject(params['arguments']) ? params['arguments'] : {};
    try {
      const result = await tool.execute(args, ctx);
      return {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] },
      };
    } catch (err) {
      return { jsonrpc: '2.0', id, result: toolResultError(err, ctx) };
    }
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

/**
 * Handles a full `POST /mcp` payload (single message or JSON-RPC batch).
 * Notification-only payloads resolve to `202 Accepted` with an empty body.
 */
export async function handleMcpPayload(
  payload: unknown,
  ctx: McpToolCallContext,
): Promise<McpPayloadOutcome> {
  const policy = resolvePolicy(ctx.policy);
  if (Array.isArray(payload)) {
    if (payload.length === 0) {
      return { status: 200, body: jsonRpcError(null, -32600, 'Invalid Request: batch must not be empty') };
    }
    if (payload.length > policy.maxBatchSize) {
      return {
        status: 200,
        body: jsonRpcError(
          null,
          -32600,
          `Invalid Request: batch exceeds maximum size of ${policy.maxBatchSize}`,
        ),
      };
    }
    const responses: McpJsonRpcResponse[] = [];
    for (const entry of payload) {
      const response = await handleMcpJsonRpcMessage(entry, ctx);
      if (response) responses.push(response);
    }
    if (responses.length === 0) {
      return { status: 202, body: null };
    }
    return { status: 200, body: responses };
  }
  const response = await handleMcpJsonRpcMessage(payload, ctx);
  if (!response) {
    return { status: 202, body: null };
  }
  return { status: 200, body: response };
}