import { isIP } from 'node:net';
import type { MemoryDto } from '@agentmesh/shared';
import {
  AnalyticsRangeSchema,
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
import type { DashboardService } from '../dashboard/dashboard-service.js';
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
import { DelegatedMcpError, type DelegatedMcpClient } from './delegated-mcp-client.js';
import type { McpKeyDto } from '../security/mcp-key-store.js';
import type { ProviderAccountStore } from '../routing/provider-store.js';
import type { ShipRunStore } from '../ship/ship-store.js';
import type { SecurityAuditStore } from '../security/security-audit-store.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import {
  EphemeralDbError,
  type EphemeralDbService,
} from '../ephemeral-db/ephemeral-db-service.js';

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
  delegatedMcpClient?: DelegatedMcpClient;
  providerStore?: ProviderAccountStore;
  shipStore?: ShipRunStore;
  securityStore?: SecurityAuditStore;
  runnerDispatcher?: RunnerDispatcher;
  dashboardService?: DashboardService;
  ephemeralDbService?: EphemeralDbService;
  publicAppUrl?: string;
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
    info?: (obj: unknown, msg?: string) => void;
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
  status: z.string().trim().min(1).optional(),
  phase: z.string().trim().min(1).optional(),
  mode: z.string().trim().min(1).optional(),
  sortBy: z.enum(['updatedAt', 'createdAt']).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const SessionCreateGrillArgsSchema = z.object({
  projectId: z.string().trim().min(1),
  repoId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v === undefined ? null : v)),
  title: z.string().trim().min(1).max(300),
  prompt: z.string().trim().min(1),
  artifactIds: z.array(z.string().trim().min(1)).max(32).optional(),
  homelabContextEnabled: z.boolean().optional(),
  memoryEnabled: z.boolean().optional(),
  routingOverride: z.string().trim().min(1).max(64).optional(),
});

const ArtifactCreateArgsSchema = z.object({
  projectId: z.string().trim().min(1),
  title: z.string().trim().min(1).max(200),
  content: z.string().min(1),
  contentType: z.string().trim().min(1).max(64).optional(),
});

const ArtifactListArgsSchema = z.object({
  projectId: z.string().trim().min(1),
  includeContent: z.boolean().optional(),
});

const ArtifactGetArgsSchema = z.object({
  projectId: z.string().trim().min(1),
  artifactId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).optional(),
});

const RepoListFilesArgsSchema = z.object({
  repoId: z.string().trim().min(1),
  path: z.string().optional(),
  ref: z.string().trim().min(1).max(200).optional(),
  maxDepth: z.number().int().min(1).max(10).optional(),
  maxEntries: z.number().int().min(1).max(2000).optional(),
});

const RepoReadFileArgsSchema = z.object({
  repoId: z.string().trim().min(1),
  path: z.string().min(1),
  ref: z.string().trim().min(1).max(200).optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});

const MemoryUpsertArgsSchema = z.object({
  id: z.string().trim().min(1).optional(),
  title: z.string().trim().min(1).max(200).optional(),
  content: z.string().trim().min(1).max(32_000).optional(),
  scope: MemoryScopeSchema.optional(),
  projectId: z.string().trim().min(1).nullable().optional(),
  category: MemoryCategorySchema.optional(),
  tags: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
});

const SecurityFindingListArgsSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  repoId: z.string().trim().min(1).optional(),
  severity: z.enum(['critical', 'high', 'medium', 'low', 'unknown']).optional(),
  category: z.enum(['vuln', 'secret', 'misconfig']).optional(),
  status: z.enum(['open', 'in_progress', 'resolved', 'ignored']).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

function buildSessionUrl(publicAppUrl: string | undefined, sessionId: string): string | null {
  if (!publicAppUrl) return null;
  const base = publicAppUrl.replace(/\/+$/, '');
  return `${base}/?session=${encodeURIComponent(sessionId)}`;
}

function buildArtifactUrl(publicAppUrl: string | undefined, projectId: string): string | null {
  if (!publicAppUrl) return null;
  const base = publicAppUrl.replace(/\/+$/, '');
  return `${base}/?project=${encodeURIComponent(projectId)}&view=project`;
}

const SERVER_SECRET_EXACT = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'secrets.yaml',
  'secrets.yml',
  'secrets.json',
  'credentials.json',
]);
const SERVER_SECRET_PATTERNS = [
  /^\.env(\.|$)/i,
  /^id_rsa(\.|$)/i,
  /^id_ed25519(\.|$)/i,
  /^id_ecdsa(\.|$)/i,
  /^id_dsa(\.|$)/i,
  /^service-account.*\.json$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /\.kdbx$/i,
  /\.tfstate(\.|$)/i,
];

function isServerSecretRepoPath(repoPath: string): boolean {
  for (const seg of repoPath.replace(/\\/g, '/').split('/').filter(Boolean)) {
    if (SERVER_SECRET_EXACT.has(seg.toLowerCase())) return true;
    if (SERVER_SECRET_PATTERNS.some((re) => re.test(seg))) return true;
  }
  return false;
}

function validateServerRepoPath(input: string | undefined, allowEmpty: boolean): string {
  if (!input) {
    if (allowEmpty) return '';
    throw new McpToolError('validation_error', 'path is required.');
  }
  if (input.includes('\0') || input.startsWith('/') || input.startsWith('\\') || input.includes('\\') || /^[a-zA-Z]:/.test(input)) {
    throw new McpToolError('validation_error', 'Invalid repository-relative path.');
  }
  const trimmed = input.replace(/\/+$/, '');
  if (!trimmed && allowEmpty) return '';
  for (const seg of trimmed.split('/')) {
    if (!seg || seg === '.' || seg === '..') {
      throw new McpToolError('validation_error', 'Path traversal segments are not allowed.');
    }
  }
  if (isServerSecretRepoPath(trimmed)) {
    throw new McpToolError('forbidden', 'Access to secret files is denied.');
  }
  return trimmed;
}

async function assertRepoAllowed(
  ctx: McpToolCallContext,
  repoId: string,
): Promise<{ id: string; name: string; slug: string; cloneUrl: string; defaultBranch: string }> {
  const repo = await ctx.deps.repoStore.getById(repoId);
  if (!repo) {
    throw new McpToolError('not_found', `Repo "${repoId}" not found.`);
  }
  if (ctx.key.allowedProjectIds !== null) {
    const links = await ctx.deps.projectStore.listAllRepoLinks();
    const linkedProjectIds = links.filter((l) => l.repoId === repoId).map((l) => l.projectId);
    const allowed = linkedProjectIds.some((pid) => ctx.key.allowedProjectIds?.includes(pid));
    if (!allowed) {
      throw new McpToolError('forbidden', `Repo "${repoId}" is outside this key's allowed projects.`);
    }
  }
  return {
    id: repo.id,
    name: repo.name,
    slug: repo.slug,
    cloneUrl: repo.cloneUrl,
    defaultBranch: repo.defaultBranch,
  };
}

interface NameLookupMaps {
  projectNames: Map<string, string>;
  repoNames: Map<string, string>;
  providerNames: Map<string, string>;
}

async function loadNameLookupMaps(ctx: McpToolCallContext): Promise<NameLookupMaps> {
  const [projects, repos, providers] = await Promise.all([
    ctx.deps.projectStore.list().catch(() => []),
    ctx.deps.repoStore.list().catch(() => []),
    ctx.deps.providerStore ? ctx.deps.providerStore.list().catch(() => []) : Promise.resolve([]),
  ]);
  return {
    projectNames: new Map(projects.map((p) => [p.id, p.name])),
    repoNames: new Map(repos.map((r) => [r.id, r.name])),
    providerNames: new Map(providers.map((p) => [p.id, p.name])),
  };
}

function enrichSessionFields(
  ctx: McpToolCallContext,
  session: {
    id: string;
    projectId?: string | null;
    repoId?: string | null;
    activeProviderId?: string | null;
  },
  maps: NameLookupMaps,
) {
  return {
    projectName: session.projectId ? (maps.projectNames.get(session.projectId) ?? null) : null,
    repoName: session.repoId ? (maps.repoNames.get(session.repoId) ?? null) : null,
    activeProviderName: session.activeProviderId
      ? (maps.providerNames.get(session.activeProviderId) ?? null)
      : null,
    sessionUrl: buildSessionUrl(ctx.deps.publicAppUrl, session.id),
  };
}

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

// ---------------------------------------------------------------------------
// Dashboard analytics / overview MCP tools
// ---------------------------------------------------------------------------

/** Selectable analytics response sections (payload trimming for MCP callers). */
const ANALYTICS_SECTIONS = [
  'kpis',
  'costTierByPhase',
  'reliability',
  'speedBottlenecks',
  'shipQuality',
  'modelMatrix',
] as const;

const DashboardAnalyticsArgsSchema = z.object({
  range: AnalyticsRangeSchema.optional(),
  projectId: z
    .union([z.string().trim().min(1), z.literal(''), z.null()])
    .optional()
    .transform((v) => (v === '' || v === undefined || v === null ? undefined : v)),
  sections: z
    .array(z.enum(ANALYTICS_SECTIONS))
    .min(1)
    .max(ANALYTICS_SECTIONS.length)
    .optional(),
});

const DashboardOverviewArgsSchema = z.object({
  attentionLimit: z.number().int().min(1).max(50).optional(),
  recentShipsLimit: z.number().int().min(1).max(50).optional(),
});

const EphemeralDbCreateArgsSchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  projectId: z.string().trim().min(1).optional(),
  runnerId: z.string().trim().min(1).optional(),
  ttlMinutes: z.number().int().min(1).max(10080).optional(),
});

const EphemeralDbRefArgsSchema = z
  .object({
    leaseId: z.string().trim().min(1).optional(),
    dbName: z.string().trim().min(1).optional(),
  })
  .refine((v) => Boolean(v.leaseId || v.dbName), {
    message: 'Either leaseId or dbName is required.',
  });

const EphemeralDbExtendArgsSchema = z
  .object({
    leaseId: z.string().trim().min(1).optional(),
    dbName: z.string().trim().min(1).optional(),
    extendMinutes: z.number().int().min(1).max(1440),
  })
  .refine((v) => Boolean(v.leaseId || v.dbName), {
    message: 'Either leaseId or dbName is required.',
  });

const EphemeralDbListArgsSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
  sessionId: z.string().trim().min(1).optional(),
  status: z.enum(['active', 'dropping', 'dropped', 'drop_failed', 'all']).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const EphemeralDbStatusArgsSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
});

function mapEphemeralDbError(err: unknown): never {
  if (err instanceof EphemeralDbError) {
    if (err.code === 'unsafe_target') throw new McpToolError('forbidden', err.message);
    if (err.code === 'not_found') throw new McpToolError('not_found', err.message);
    if (err.code === 'capacity_exceeded') throw new McpToolError('conflict', err.message);
    if (err.code === 'invalid_identifier' || err.code === 'validation_error') {
      throw new McpToolError('validation_error', err.message);
    }
    throw new McpToolError('internal_error', err.message);
  }
  throw err;
}

function serializeLeasePublic(lease: {
  id: string;
  dbName: string;
  roleName: string;
  sessionId: string | null;
  projectId: string | null;
  runnerId: string | null;
  endpointType: string;
  status: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  droppedAt: string | null;
  dropAttempts: number;
  lastError: string | null;
}) {
  return {
    leaseId: lease.id,
    dbName: lease.dbName,
    roleName: lease.roleName,
    sessionId: lease.sessionId,
    projectId: lease.projectId,
    runnerId: lease.runnerId,
    endpointType: lease.endpointType,
    status: lease.status,
    createdAt: lease.createdAt,
    lastUsedAt: lease.lastUsedAt,
    expiresAt: lease.expiresAt,
    droppedAt: lease.droppedAt,
    dropAttempts: lease.dropAttempts,
    lastError: lease.lastError,
  };
}

const DASHBOARD_ANALYTICS_CAVEATS = [
  'retryShipRun resets ciFixAttempts and reviewFixAttempts to 0 on manual retry, so retried runs appear first-pass.',
  "pr_review_fixing turns dispatch with phase 'ship', which maps to no analytics bucket and is excluded from modelMatrix.phases.",
  "Post-merge ship idempotency errors ('No commits between main and ...') are tracked as a separate follow-up and can inflate shipQuality.failedCount and lower mergeRate.",
  'No per-runner latency/throughput breakdown exists in v1; sessions.last_runner_id was added in 0040_runner_targeting.sql without backfill and usage_ledger.runner_id is null when turns execute without a runnerLease.',
] as const;

const DASHBOARD_OVERVIEW_CAVEATS = [
  "Post-merge ship idempotency errors ('No commits between main and ...') are tracked as a separate follow-up and may appear in attentionQueue failed_ship items.",
  'sessions.last_runner_id is null on pre-0040 sessions without backfill; overview runner metrics reflect currently connected runners only.',
] as const;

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
          status: { type: 'string' },
          phase: { type: 'string' },
          mode: { type: 'string' },
          sortBy: { type: 'string', enum: ['updatedAt', 'createdAt'], default: 'updatedAt' },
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
      const sortKey = args.sortBy ?? 'updatedAt';
      const visible = sessions
        .filter((s) => canAccessSession(ctx.key, s.projectId ?? null))
        .filter((s) => (!args.status ? true : s.status === args.status))
        .filter((s) => (!args.phase ? true : s.phase === args.phase))
        .filter((s) => (!args.mode ? true : s.mode === args.mode))
        .sort((a, b) => {
          const av = sortKey === 'createdAt' ? a.createdAt : a.updatedAt;
          const bv = sortKey === 'createdAt' ? b.createdAt : b.updatedAt;
          return bv.localeCompare(av);
        })
        .slice(0, args.limit ?? 100);
      const maps = await loadNameLookupMaps(ctx);
      const enriched = visible.map((s) => ({
        ...s,
        ...enrichSessionFields(ctx, s, maps),
      }));
      return { sessions: enriched, total: enriched.length };
    },
  },
  {
    definition: {
      name: 'session_get',
      description: 'Read a single session record by id with enriched names, deep link, and PR/error summary.',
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
      const [maps, messages, shipRuns] = await Promise.all([
        loadNameLookupMaps(ctx),
        ctx.deps.sessionStore.listMessages(session.id).catch(() => []),
        ctx.deps.shipStore ? ctx.deps.shipStore.listBySession(session.id).catch(() => []) : Promise.resolve([]),
      ]);
      const firstUser = messages.find((m) => m.role === 'user');
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
      const latestShip = shipRuns[0] ?? null;
      return {
        session: {
          ...session,
          ...enrichSessionFields(ctx, session, maps),
          modelName: lastAssistant?.modelId ?? null,
          prUrl: latestShip?.prUrl ?? null,
          shipStatus: latestShip?.status ?? null,
          initialPrompt: firstUser?.content ?? null,
          lastError: latestShip?.lastError ?? null,
        },
      };
    },
  },
  {
    definition: {
      name: 'session_summary',
      description: 'Return a concise planning/status summary for a session including full initial prompt, latest assistant preview, PR link, and error status.',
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
      const [maps, messages, shipRuns] = await Promise.all([
        loadNameLookupMaps(ctx),
        ctx.deps.sessionStore.listMessages(session.id).catch(() => []),
        ctx.deps.shipStore ? ctx.deps.shipStore.listBySession(session.id).catch(() => []) : Promise.resolve([]),
      ]);
      const firstUser = messages.find((m) => m.role === 'user');
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
      const latestShip = shipRuns[0] ?? null;
      return {
        sessionId: session.id,
        title: session.title,
        mode: session.mode,
        phase: session.phase,
        status: session.status,
        updatedAt: session.updatedAt,
        createdAt: session.createdAt,
        ...enrichSessionFields(ctx, session, maps),
        modelName: lastAssistant?.modelId ?? null,
        initialPrompt: firstUser?.content ?? null,
        latestAssistantPreview: lastAssistant?.content ? lastAssistant.content.slice(0, 1200) : null,
        prUrl: latestShip?.prUrl ?? null,
        shipStatus: latestShip?.status ?? null,
        consecutiveFailures: session.consecutiveFailures ?? 0,
        lastError: latestShip?.lastError ?? null,
      };
    },
  },
  {
    definition: {
      name: 'session_create_grill',
      description:
        'Create a new AgentMesh session locked in grill_me planning mode (pr_only ship policy) and immediately dispatch the initial planning brief.',
      scope: 'sessions:plan',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          repoId: { type: 'string' },
          title: { type: 'string', maxLength: 300 },
          prompt: { type: 'string' },
          artifactIds: { type: 'array', items: { type: 'string' } },
          homelabContextEnabled: { type: 'boolean' },
          memoryEnabled: { type: 'boolean', default: true },
          routingOverride: { type: 'string' },
        },
        required: ['projectId', 'title', 'prompt'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const policy = resolvePolicy(ctx.policy);
      if (!policy.allowSessionWrites || policy.readOnly) {
        throw new McpToolError('forbidden', 'Session write operations are disabled on /mcp.');
      }
      const args = parseArgs(SessionCreateGrillArgsSchema, rawArgs);
      assertProjectAllowed(ctx.key, args.projectId);
      // Any leading-slash prompt is resolved as a slash command by the
      // orchestrator (/ship, /patch, /grill-me, custom skills). /patch flips
      // the session out of grill_me into autopilot/implement, so the planning
      // handoff must reject slash-command prompts outright.
      if (args.prompt.trim().startsWith('/')) {
        throw new McpToolError(
          'validation_error',
          'Slash commands are not allowed in session_create_grill prompts; the session is created in grill_me mode.',
        );
      }

      const project = await ctx.deps.projectStore.getById(args.projectId);
      if (!project) {
        throw new McpToolError('not_found', `Project "${args.projectId}" not found.`);
      }

      let resolvedRepoId = args.repoId;
      if (resolvedRepoId) {
        // A caller-supplied repo must be linked to the target project; the
        // project itself is already key-allowed, so linkage keeps the repo
        // inside the key's allowed-project scope (no cross-project attach).
        const linkedRepoIds = new Set(
          await ctx.deps.projectStore.listLinkedRepoIds(args.projectId),
        );
        if (!linkedRepoIds.has(resolvedRepoId)) {
          throw new McpToolError(
            'forbidden',
            `Repository "${resolvedRepoId}" is not linked to project "${args.projectId}".`,
          );
        }
      }
      if (!resolvedRepoId) {
        const links = await ctx.deps.projectStore.listRepoLinks(args.projectId);
        const primary = links.find((l) => l.isPrimary) ?? links[0];
        resolvedRepoId = primary?.repoId ?? null;
      }

      const attachedArtifactIds: string[] = [];
      if (args.artifactIds && args.artifactIds.length > 0) {
        const projectArtifacts = await ctx.deps.projectStore.listArtifacts(args.projectId);
        const byId = new Set(projectArtifacts.map((a) => a.id));
        for (const aid of args.artifactIds) {
          if (!byId.has(aid)) {
            throw new McpToolError(
              'validation_error',
              `Artifact "${aid}" does not exist in project "${args.projectId}".`,
            );
          }
          attachedArtifactIds.push(aid);
        }
      }

      try {
        const created = await ctx.deps.sessionOrchestrator.createSession({
          projectId: args.projectId,
          repoId: resolvedRepoId,
          title: args.title,
          mode: 'grill_me',
          memoryEnabled: args.memoryEnabled ?? true,
          homelabContextEnabled: args.homelabContextEnabled ?? false,
          shipPolicy: { mode: 'pr_only' },
          ...(args.routingOverride ? { routingOverride: args.routingOverride } : {}),
          ...(attachedArtifactIds.length > 0
            ? { projectContextSelection: { artifactIds: attachedArtifactIds } }
            : {}),
        });

        let initialDispatch: 'dispatched' | 'failed' = 'dispatched';
        let dispatchError: string | null = null;
        try {
          await ctx.deps.sessionOrchestrator.sendMessage(created.session.id, {
            content: args.prompt,
          });
        } catch (err) {
          initialDispatch = 'failed';
          dispatchError = err instanceof Error ? err.message : String(err);
        }

        const maps = await loadNameLookupMaps(ctx);
        return {
          session: created.session,
          ...enrichSessionFields(ctx, created.session, maps),
          attachedArtifactIds,
          initialDispatch,
          ...(dispatchError ? { dispatchError } : {}),
        };
      } catch (err) {
        if (err instanceof ProjectNotFoundError || err instanceof RepoNotFoundError) {
          throw new McpToolError('not_found', err.message);
        }
        throw err;
      }
    },
  },
  // ---------------- artifacts ----------------
  {
    definition: {
      name: 'artifact_create',
      description: 'Save or update a Markdown spec artifact inside a project.',
      scope: 'sessions:plan',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          title: { type: 'string', maxLength: 200 },
          content: { type: 'string' },
          contentType: { type: 'string', default: 'text/markdown' },
        },
        required: ['projectId', 'title', 'content'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(ArtifactCreateArgsSchema, rawArgs);
      assertMutationAllowed(ctx.key, args.projectId);
      await assertProjectExists(ctx, args.projectId);
      const contentType = args.contentType ?? 'text/markdown';
      if (!contentType.startsWith('text/') && contentType !== 'application/json') {
        throw new McpToolError('validation_error', 'Only text/* or application/json artifact content types are allowed.');
      }
      const artifact = await ctx.deps.projectStore.upsertArtifact(args.projectId, args.title, {
        kind: 'spec',
        content: args.content,
      });
      return {
        artifactId: artifact.id,
        title: artifact.name,
        name: artifact.name,
        projectId: artifact.projectId,
        version: artifact.version,
        createdAt: artifact.createdAt,
        updatedAt: artifact.updatedAt,
        artifactUrl: buildArtifactUrl(ctx.deps.publicAppUrl, artifact.projectId),
      };
    },
  },
  {
    definition: {
      name: 'artifact_list',
      description: 'List project artifacts (specs/plans) for an allowed project.',
      scope: 'projects:read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          includeContent: { type: 'boolean', default: false },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(ArtifactListArgsSchema, rawArgs);
      assertProjectAllowed(ctx.key, args.projectId);
      const artifacts = await ctx.deps.projectStore.listArtifacts(args.projectId);
      const artifactUrl = buildArtifactUrl(ctx.deps.publicAppUrl, args.projectId);
      return {
        artifacts: artifacts.map((a) => ({
          id: a.id,
          projectId: a.projectId,
          name: a.name,
          kind: a.kind,
          version: a.version,
          createdAt: a.createdAt,
          updatedAt: a.updatedAt,
          artifactUrl,
          ...(args.includeContent ? { content: a.content } : {}),
        })),
        total: artifacts.length,
      };
    },
  },
  {
    definition: {
      name: 'artifact_get',
      description: 'Read a single project artifact by artifactId or name.',
      scope: 'projects:read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          artifactId: { type: 'string' },
          name: { type: 'string' },
        },
        required: ['projectId'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(ArtifactGetArgsSchema, rawArgs);
      assertProjectAllowed(ctx.key, args.projectId);
      if (!args.artifactId && !args.name) {
        throw new McpToolError('validation_error', 'Either artifactId or name is required.');
      }
      const artifacts = await ctx.deps.projectStore.listArtifacts(args.projectId);
      const found = artifacts.find((a) =>
        args.artifactId ? a.id === args.artifactId : a.name === args.name,
      );
      if (!found) {
        throw new McpToolError('not_found', 'Artifact not found.');
      }
      return {
        artifact: {
          ...found,
          artifactUrl: buildArtifactUrl(ctx.deps.publicAppUrl, found.projectId),
        },
      };
    },
  },
  // ---------------- repo browsing (read-only bare mirror RPC) ----------------
  {
    definition: {
      name: 'repo_list_files',
      description: 'List committed files and directories inside a repository bare mirror (secret files excluded).',
      scope: 'projects:read',
      inputSchema: {
        type: 'object',
        properties: {
          repoId: { type: 'string' },
          path: { type: 'string' },
          ref: { type: 'string' },
          maxDepth: { type: 'integer', minimum: 1, maximum: 10, default: 3 },
          maxEntries: { type: 'integer', minimum: 1, maximum: 2000, default: 500 },
        },
        required: ['repoId'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(RepoListFilesArgsSchema, rawArgs);
      const repo = await assertRepoAllowed(ctx, args.repoId);
      const safePath = validateServerRepoPath(args.path, true);
      if (!ctx.deps.runnerDispatcher?.listRepoFiles) {
        throw new McpToolError('internal_error', 'Runner repo browsing is not configured on this server.');
      }
      const pat = await ctx.deps.repoStore.getDecryptedGithubPat(repo.id).catch(() => null);
      const result = await ctx.deps.runnerDispatcher.listRepoFiles({
        repoSlug: repo.slug,
        cloneUrl: repo.cloneUrl,
        defaultBranch: repo.defaultBranch,
        githubPat: pat,
        path: safePath || undefined,
        ref: args.ref,
        maxDepth: args.maxDepth,
        maxEntries: args.maxEntries,
      });
      if (!result.ok) {
        throw new McpToolError('validation_error', result.error ?? 'Failed to list repository files.');
      }
      return result;
    },
  },
  {
    definition: {
      name: 'repo_read_file',
      description: 'Read a committed file from a repository bare mirror (secret files and symlinks blocked).',
      scope: 'projects:read',
      inputSchema: {
        type: 'object',
        properties: {
          repoId: { type: 'string' },
          path: { type: 'string' },
          ref: { type: 'string' },
          startLine: { type: 'integer', minimum: 1 },
          endLine: { type: 'integer', minimum: 1 },
        },
        required: ['repoId', 'path'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(RepoReadFileArgsSchema, rawArgs);
      const repo = await assertRepoAllowed(ctx, args.repoId);
      const safePath = validateServerRepoPath(args.path, false);
      if (!ctx.deps.runnerDispatcher?.readRepoFile) {
        throw new McpToolError('internal_error', 'Runner repo browsing is not configured on this server.');
      }
      const pat = await ctx.deps.repoStore.getDecryptedGithubPat(repo.id).catch(() => null);
      const result = await ctx.deps.runnerDispatcher.readRepoFile({
        repoSlug: repo.slug,
        cloneUrl: repo.cloneUrl,
        defaultBranch: repo.defaultBranch,
        githubPat: pat,
        path: safePath,
        ref: args.ref,
        startLine: args.startLine,
        endLine: args.endLine,
      });
      if (!result.ok) {
        throw new McpToolError('validation_error', result.error ?? 'Failed to read repository file.');
      }
      return result;
    },
  },
  // ---------------- memory upsert ----------------
  {
    definition: {
      name: 'memory_upsert',
      description: 'Create a new agent memory (when id is omitted) or update an existing non-protected agent memory (when id is provided).',
      scope: 'memories:write',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
          scope: { type: 'string', enum: ['global', 'project'] },
          projectId: { type: 'string' },
          category: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(MemoryUpsertArgsSchema, rawArgs);
      // Guardrails: MCP-key callers never set provenance or pin state, on
      // either the create or the update path (silent ignore is not ok).
      if (rawArgs && (rawArgs['pinned'] !== undefined || rawArgs['source'] !== undefined)) {
        throw new McpToolError(
          'forbidden',
          'MCP key callers cannot set pinned or source on memories.',
        );
      }
      if (args.id) {
        if (args.scope !== undefined || args.projectId !== undefined) {
          throw new McpToolError(
            'validation_error',
            'scope and projectId cannot be changed via memory_upsert; delete and recreate the memory instead.',
          );
        }
        const existing = await ctx.deps.memoryStore.getById(args.id);
        if (!existing) {
          throw new McpToolError('not_found', `Memory "${args.id}" not found.`);
        }
        assertMutationAllowed(ctx.key, existing.scope === 'project' ? existing.projectId : null);
        if (existing.pinned || existing.source === 'user') {
          throw new McpToolError('forbidden', 'Pinned or user-created memories cannot be modified.');
        }
        const updated = await ctx.deps.memoryStore.update(existing.id, {
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.content !== undefined ? { content: args.content } : {}),
          ...(args.category !== undefined ? { category: args.category } : {}),
          ...(args.tags !== undefined ? { tags: args.tags } : {}),
        });
        ctx.logger?.info?.(
          {
            event: 'mcp_memory_upsert',
            action: 'updated',
            keyId: ctx.key.id,
            memoryId: existing.id,
            scope: existing.scope,
            projectId: existing.projectId,
          },
          'mcp_memory_upsert',
        );
        return { action: 'updated', memory: updated };
      }

      if (!args.title || !args.content) {
        throw new McpToolError('validation_error', 'title and content are required when creating a memory.');
      }
      const scope = args.scope ?? (args.projectId ? 'project' : 'global');
      if (scope === 'project') {
        if (!args.projectId) {
          throw new McpToolError(
            'validation_error',
            'Project-scoped memories require a projectId; pass scope "global" for a global memory.',
          );
        }
        await assertProjectExists(ctx, args.projectId);
      }
      const projectId = scope === 'project' ? args.projectId! : null;
      assertMutationAllowed(ctx.key, projectId);
      const created = await ctx.deps.memoryStore.create({
        title: args.title,
        content: args.content,
        scope,
        projectId,
        category: args.category ?? 'fact',
        tags: args.tags ?? [],
        source: 'agent',
        pinned: false,
      });
      ctx.logger?.info?.(
        {
          event: 'mcp_memory_upsert',
          action: 'created',
          keyId: ctx.key.id,
          memoryId: created.id,
          scope: created.scope,
          projectId: created.projectId,
        },
        'mcp_memory_upsert',
      );
      return { action: 'created', memory: created };
    },
  },
  // ---------------- security findings ----------------
  {
    definition: {
      name: 'security_finding_list',
      description: 'List security scan findings filtered to this key\'s allowed projects.',
      scope: 'projects:read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          repoId: { type: 'string' },
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'unknown'] },
          category: { type: 'string', enum: ['vuln', 'secret', 'misconfig'] },
          status: { type: 'string', enum: ['open', 'in_progress', 'resolved', 'ignored'], default: 'open' },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(SecurityFindingListArgsSchema, rawArgs);
      if (!ctx.deps.securityStore) {
        return { findings: [], total: 0 };
      }
      if (args.projectId) {
        assertProjectAllowed(ctx.key, args.projectId);
      }
      // The audit store is per-project, so resolve the target projects from
      // the key's allowlist and fan out (bounded by the requested limit).
      const targetProjectIds = args.projectId
        ? [args.projectId]
        : ctx.key.allowedProjectIds === null
          ? (await ctx.deps.projectStore.list()).map((p) => p.id)
          : ctx.key.allowedProjectIds;
      const findingsByProject = await Promise.all(
        targetProjectIds.map((projectId) =>
          ctx.deps.securityStore!.listFindingsByProject(projectId, {
            ...(args.repoId ? { repoId: args.repoId } : {}),
            ...(args.severity ? { severity: args.severity } : {}),
            ...(args.category ? { category: args.category } : {}),
            status: args.status ?? 'open',
          }),
        ),
      );
      const findings = findingsByProject.flat();
      const visible = findings
        .filter((f) => isProjectResourceAllowed(ctx.key, f.projectId))
        .slice(0, args.limit ?? 50);
      const maps = await loadNameLookupMaps(ctx);
      return {
        findings: visible.map((f) => ({
          ...f,
          projectName: maps.projectNames.get(f.projectId) ?? null,
          repoName: f.repoId ? (maps.repoNames.get(f.repoId) ?? null) : null,
        })),
        total: visible.length,
      };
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
      const rawRecord = isPlainObject(rawArgs) ? rawArgs : {};
      if (
        Object.prototype.hasOwnProperty.call(rawRecord, 'allowDelegation') ||
        Object.prototype.hasOwnProperty.call(rawRecord, 'delegatedAllowedTools') ||
        Object.prototype.hasOwnProperty.call(rawRecord, 'delegatedToolPrefix')
      ) {
        throw new McpToolError(
          'forbidden',
          'Delegation settings (allowDelegation, delegatedAllowedTools, delegatedToolPrefix) can only be managed via the admin UI or REST API.',
        );
      }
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
      if (
        Object.prototype.hasOwnProperty.call(rest, 'allowDelegation') ||
        Object.prototype.hasOwnProperty.call(rest, 'delegatedAllowedTools') ||
        Object.prototype.hasOwnProperty.call(rest, 'delegatedToolPrefix')
      ) {
        throw new McpToolError(
          'forbidden',
          'Delegation settings (allowDelegation, delegatedAllowedTools, delegatedToolPrefix) can only be managed via the admin UI or REST API.',
        );
      }
      const existing = await loadAccessibleMcpServer(ctx, id);
      assertMutationAllowed(
        ctx.key,
        existing.scope === 'project' ? (existing.projectId ?? null) : null,
      );
      // Anti-retargeting guard: an already-delegated server keeps pointing at an
      // admin-approved upstream endpoint, so /mcp keys must not be able to change
      // where (or how) delegated traffic is sent. url/transport/headers changes
      // would silently redirect admin-approved delegation to a new upstream.
      if (existing.allowDelegation) {
        const retargetFields = ['url', 'transport', 'headers'].filter((field) =>
          Object.prototype.hasOwnProperty.call(rest, field),
        );
        if (retargetFields.length > 0) {
          throw new McpToolError(
            'forbidden',
            `Cannot change ${retargetFields.join(', ')} on a delegated MCP server over /mcp — upstream endpoint changes must be made via the admin UI or REST API so delegation stays pointed at the admin-approved endpoint.`,
          );
        }
      }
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
        // Drop any cached delegated tool routes / sessions for this server so a
        // replica never serves stale delegation state after a /mcp mutation.
        ctx.deps.delegatedMcpClient?.invalidate(existing.id);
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
      // Evict cached delegated routes/sessions so a deleted server can never be
      // invoked through a warm replica cache.
      ctx.deps.delegatedMcpClient?.invalidate(existing.id);
      return { deleted: true, id: existing.id };
    },
  },
  // ---------------- dashboard analytics / overview ----------------
  {
    definition: {
      name: 'dashboard_analytics',
      description:
        'Read-only server-side analytics snapshot (KPIs, cost-tier breakdown, provider reliability, model latency percentiles, ship quality) computed over the full usage ledger — use this instead of aggregating raw session_list results (capped at 200 sessions). Optional `sections` trims the payload; `dataQuality.runnerAttributionCoverage` reports how many turns carry runner attribution. Caveats: retryShipRun resets fix attempts (retried runs look first-pass); pr_review_fixing turns dispatch with phase "ship" and are excluded from modelMatrix phases; post-merge ship idempotency errors can inflate shipQuality.failedCount; no per-runner latency/throughput breakdown in v1.',
      scope: 'sessions:read',
      inputSchema: {
        type: 'object',
        properties: {
          range: {
            type: 'string',
            enum: ['7d', '14d', '30d', '90d'],
            default: '7d',
          },
          projectId: {
            type: 'string',
            description:
              'Restrict analytics to one project. Project-scoped MCP keys must pass an allowlisted projectId.',
          },
          sections: {
            type: 'array',
            items: { type: 'string', enum: [...ANALYTICS_SECTIONS] },
            minItems: 1,
            description: 'Optional payload filter; defaults to all sections.',
          },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(DashboardAnalyticsArgsSchema, rawArgs);
      if (!ctx.deps.dashboardService) {
        throw new McpToolError('internal_error', 'Dashboard service is not configured.');
      }
      // Fail closed for project-restricted keys: unscoped analytics would leak
      // cross-project aggregates, and an off-allowlist projectId is rejected.
      if (args.projectId) {
        assertProjectAllowed(ctx.key, args.projectId);
      } else if (ctx.key.allowedProjectIds !== null) {
        throw new McpToolError(
          'forbidden',
          'Project-scoped MCP keys must specify an allowlisted projectId for dashboard_analytics.',
        );
      }
      const { analytics, runnerAttributionCoverage } =
        await ctx.deps.dashboardService.getAnalyticsSnapshot({
          range: args.range ?? '7d',
          projectId: args.projectId,
        });
      const requestedSections = args.sections
        ? Array.from(new Set(args.sections))
        : [...ANALYTICS_SECTIONS];
      const sectionData: Record<string, unknown> = {};
      if (requestedSections.includes('kpis')) sectionData['kpis'] = analytics.kpis;
      if (requestedSections.includes('costTierByPhase')) {
        sectionData['costTierByPhase'] = analytics.costTierByPhase;
      }
      if (requestedSections.includes('reliability')) {
        sectionData['reliability'] = analytics.reliability;
      }
      if (requestedSections.includes('speedBottlenecks')) {
        sectionData['speedBottlenecks'] = analytics.speedBottlenecks;
      }
      if (requestedSections.includes('shipQuality')) {
        sectionData['shipQuality'] = analytics.shipQuality;
      }
      if (requestedSections.includes('modelMatrix')) {
        sectionData['modelMatrix'] = analytics.modelMatrix;
      }
      return {
        range: analytics.range,
        projectId: analytics.projectId,
        since: analytics.since,
        until: analytics.until,
        generatedAt: analytics.generatedAt,
        ...sectionData,
        dataQuality: { runnerAttributionCoverage },
        caveats: [...DASHBOARD_ANALYTICS_CAVEATS],
      };
    },
  },
  {
    definition: {
      name: 'dashboard_overview',
      description:
        'Read-only live operational snapshot: KPIs, 7d pulse, attention queue, active sessions, ready-to-ship sessions, runners & providers, per-project security summaries, and recent merged ships. Fail-closed for project-scoped MCP keys (the overview is global data). Security findings are included only when the calling key also carries projects:read; otherwise finding KPIs are null (not zero) and securityByProject is empty. Caveats: post-merge ship idempotency errors may appear as failed_ship attention items; sessions.last_runner_id is null on pre-0040 sessions without backfill and overview runner metrics reflect currently connected runners only.',
      scope: 'sessions:read',
      inputSchema: {
        type: 'object',
        properties: {
          attentionLimit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            default: 25,
            description: 'Max security_finding rows in the attention queue.',
          },
          recentShipsLimit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            default: 10,
            description: 'Max recent merged ships returned.',
          },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(DashboardOverviewArgsSchema, rawArgs);
      if (!ctx.deps.dashboardService) {
        throw new McpToolError('internal_error', 'Dashboard service is not configured.');
      }
      if (ctx.key.allowedProjectIds !== null) {
        throw new McpToolError(
          'forbidden',
          'Project-scoped MCP keys cannot access global dashboard_overview data.',
        );
      }
      const overview = await ctx.deps.dashboardService.getOverview(undefined, {
        maxAttentionFindings: args.attentionLimit ?? 25,
        maxRecentShips: args.recentShipsLimit ?? 10,
      });
      const securityIncluded = ctx.key.scopes.includes('projects:read');
      if (securityIncluded) {
        return {
          ...overview,
          securityIncluded: true,
          caveats: [...DASHBOARD_OVERVIEW_CAVEATS],
        };
      }
      // Redact security data for sessions:read-only keys: null (not zero) KPI
      // counts so callers never mistake redaction for "no vulnerabilities".
      const attentionQueue = overview.attentionQueue.filter(
        (item) => item.kind !== 'security_finding',
      );
      return {
        ...overview,
        kpis: {
          ...overview.kpis,
          openFindings: null,
          openFindingsTotal: null,
          criticalFindings: null,
          highFindings: null,
        },
        attentionQueue,
        attentionQueueTotal: attentionQueue.length,
        attentionQueueTruncated: false,
        securityByProject: [],
        securityIncluded: false,
        caveats: [...DASHBOARD_OVERVIEW_CAVEATS],
      };
    },
  },
  // ---------------- ephemeral test postgres dbs ----------------
  {
    definition: {
      name: 'ephemeral_db_create',
      description:
        'Create an isolated ephemeral logical PostgreSQL database (agentmesh_test_*) with a scoped non-admin role on the dedicated non-prod CNPG cluster. Zero superuser credentials are ever exposed. Endpoint host (in_cluster vs lan) is automatically derived from the runner role (pooled -> in_cluster, local -> lan; fallback lan when unknown/offline).',
      scope: 'ephemeral_db:write',
      inputSchema: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: 'Optional AgentMesh session id to bind this lease to (uses sliding idle TTL and cleans up on complete/archive/delete).' },
          projectId: { type: 'string', description: 'Optional project id for scoping and quotas. Required for project-scoped MCP keys.' },
          runnerId: { type: 'string', description: 'Optional runner id used to select in_cluster vs lan endpoint automatically.' },
          ttlMinutes: { type: 'integer', minimum: 1, maximum: 10080, description: 'TTL in minutes for unbound leases (bounded by server default/max).' },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(EphemeralDbCreateArgsSchema, rawArgs);
      if (!ctx.deps.ephemeralDbService) {
        throw new McpToolError('internal_error', 'Ephemeral DB service is not configured.');
      }

      let resolvedProjectId: string | null = args.projectId ?? null;
      let resolvedRunnerId: string | null = args.runnerId ?? null;

      if (args.sessionId) {
        const session = await loadAccessibleSession(ctx, args.sessionId);
        if (resolvedProjectId && session.projectId !== resolvedProjectId) {
          throw new McpToolError(
            'validation_error',
            `Session "${args.sessionId}" does not belong to project "${resolvedProjectId}".`,
          );
        }
        resolvedProjectId = session.projectId ?? null;
        if (!resolvedRunnerId) {
          resolvedRunnerId = session.lastRunnerId ?? null;
        }
      }

      // Strict fail-closed guard: project-scoped keys can never create unscoped (null) DBs.
      assertMutationAllowed(ctx.key, resolvedProjectId);
      if (resolvedProjectId) {
        await assertProjectExists(ctx, resolvedProjectId);
      }

      try {
        return await ctx.deps.ephemeralDbService.create({
          sessionId: args.sessionId ?? null,
          projectId: resolvedProjectId,
          runnerId: resolvedRunnerId,
          ttlMinutes: args.ttlMinutes,
        });
      } catch (err) {
        mapEphemeralDbError(err);
      }
    },
  },
  {
    definition: {
      name: 'ephemeral_db_drop',
      description:
        'Terminate lingering connections and drop an ephemeral test database and its scoped role by leaseId or dbName.',
      scope: 'ephemeral_db:write',
      inputSchema: {
        type: 'object',
        properties: {
          leaseId: { type: 'string' },
          dbName: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(EphemeralDbRefArgsSchema, rawArgs);
      if (!ctx.deps.ephemeralDbService) {
        throw new McpToolError('internal_error', 'Ephemeral DB service is not configured.');
      }
      const lease = args.leaseId
        ? await ctx.deps.ephemeralDbService.store.getById(args.leaseId)
        : await ctx.deps.ephemeralDbService.store.getByDbName(args.dbName!);
      if (!lease) {
        throw new McpToolError(
          'not_found',
          `Ephemeral database lease "${args.leaseId ?? args.dbName}" not found.`,
        );
      }
      assertMutationAllowed(ctx.key, lease.projectId ?? null);
      try {
        return await ctx.deps.ephemeralDbService.dropLease(lease);
      } catch (err) {
        mapEphemeralDbError(err);
      }
    },
  },
  {
    definition: {
      name: 'ephemeral_db_extend',
      description:
        'Extend the TTL of an active ephemeral test database lease (bounded by max TTL for unbound leases or sliding idle TTL for session-bound leases).',
      scope: 'ephemeral_db:write',
      inputSchema: {
        type: 'object',
        properties: {
          leaseId: { type: 'string' },
          dbName: { type: 'string' },
          extendMinutes: { type: 'integer', minimum: 1, maximum: 1440 },
        },
        required: ['extendMinutes'],
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(EphemeralDbExtendArgsSchema, rawArgs);
      if (!ctx.deps.ephemeralDbService) {
        throw new McpToolError('internal_error', 'Ephemeral DB service is not configured.');
      }
      const lease = args.leaseId
        ? await ctx.deps.ephemeralDbService.store.getById(args.leaseId)
        : await ctx.deps.ephemeralDbService.store.getByDbName(args.dbName!);
      if (!lease) {
        throw new McpToolError(
          'not_found',
          `Ephemeral database lease "${args.leaseId ?? args.dbName}" not found.`,
        );
      }
      assertMutationAllowed(ctx.key, lease.projectId ?? null);
      try {
        const updated = await ctx.deps.ephemeralDbService.extendLease(lease, args.extendMinutes);
        return {
          leaseId: updated.id,
          dbName: updated.dbName,
          expiresAt: updated.expiresAt,
        };
      } catch (err) {
        mapEphemeralDbError(err);
      }
    },
  },
  {
    definition: {
      name: 'ephemeral_db_list',
      description:
        'List active or recent ephemeral test database leases without exposing passwords or connection strings.',
      scope: 'ephemeral_db:read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          sessionId: { type: 'string' },
          status: {
            type: 'string',
            enum: ['active', 'dropping', 'dropped', 'drop_failed', 'all'],
            default: 'active',
          },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(EphemeralDbListArgsSchema, rawArgs);
      if (!ctx.deps.ephemeralDbService) {
        throw new McpToolError('internal_error', 'Ephemeral DB service is not configured.');
      }
      if (args.projectId) {
        assertSessionAllowed(ctx.key, args.projectId);
      }
      if (args.sessionId) {
        await loadAccessibleSession(ctx, args.sessionId);
      }
      const leases = await ctx.deps.ephemeralDbService.store.list({
        projectId: args.projectId,
        projectIds:
          !args.projectId && ctx.key.allowedProjectIds !== null
            ? ctx.key.allowedProjectIds
            : undefined,
        sessionId: args.sessionId,
        status: args.status ?? 'active',
        limit: args.limit ?? 50,
      });
      return {
        leases: leases.map(serializeLeasePublic),
        total: leases.length,
      };
    },
  },
  {
    definition: {
      name: 'ephemeral_db_status',
      description:
        'Inspect ephemeral test Postgres pool configuration, reachability, active lease counts, drop failures, and endpoint metadata (no credentials). Project-scoped keys receive counts restricted to their allowlisted projects.',
      scope: 'ephemeral_db:read',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
    async execute(rawArgs, ctx) {
      const args = parseArgs(EphemeralDbStatusArgsSchema, rawArgs);
      if (!ctx.deps.ephemeralDbService) {
        throw new McpToolError('internal_error', 'Ephemeral DB service is not configured.');
      }
      if (args.projectId) {
        assertSessionAllowed(ctx.key, args.projectId);
      }
      const allowedProjectIds = args.projectId
        ? [args.projectId]
        : ctx.key.allowedProjectIds;
      return await ctx.deps.ephemeralDbService.getStatus({ allowedProjectIds });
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
    const builtIn = listToolsForScopes(ctx.key.scopes, ctx.policy);
    const delegated = ctx.deps.delegatedMcpClient
      ? await ctx.deps.delegatedMcpClient.listDelegatedToolsForKey(
          ctx.key,
          resolvePolicy(ctx.policy),
          ctx.logger,
        )
      : [];
    return {
      jsonrpc: '2.0',
      id,
      result: { tools: [...builtIn, ...delegated] },
    };
  }

  if (method === 'tools/call') {
    const policy = resolvePolicy(ctx.policy);
    const name = typeof params['name'] === 'string' ? params['name'] : '';
    const tool = TOOL_BY_NAME.get(name);
    if (!tool) {
      if (ctx.deps.delegatedMcpClient && name) {
        const canHandle = await ctx.deps.delegatedMcpClient.canHandleTool(name, {
          key: ctx.key,
          policy,
          logger: ctx.logger,
        });
        if (canHandle) {
          const args = isPlainObject(params['arguments']) ? params['arguments'] : {};
          try {
            const delegatedResult = await ctx.deps.delegatedMcpClient.callDelegatedTool(name, args, {
              key: ctx.key,
              policy,
              logger: ctx.logger,
            });
            return {
              jsonrpc: '2.0',
              id,
              result: delegatedResult,
            };
          } catch (err) {
            if (err instanceof DelegatedMcpError) {
              const code =
                err.errorCode === 'forbidden'
                  ? 'forbidden'
                  : err.errorCode === 'not_found'
                    ? 'not_found'
                    : err.errorCode === 'validation_error'
                      ? 'validation_error'
                      : 'internal_error';
              return {
                jsonrpc: '2.0',
                id,
                result: toolResultError(new McpToolError(code, err.message), ctx),
              };
            }
            return { jsonrpc: '2.0', id, result: toolResultError(err, ctx) };
          }
        }
      }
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