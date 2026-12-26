import { createHash } from 'node:crypto';
import type {
  DelegatedAllowedTool,
  DelegatedToolAccess,
  DiscoveredMcpServerTool,
  DiscoverMcpServerToolsResponse,
  McpServerDto,
} from '@agentmesh/shared';
import type { DelegatedMcpServerSpec, McpServerStore } from './mcp-server-store.js';
import type { McpKeyDto } from '../security/mcp-key-store.js';

export const DEFAULT_DELEGATED_DISCOVERY_TIMEOUT_MS = 10_000;
export const DEFAULT_DELEGATED_CALL_TIMEOUT_MS = 30_000;
export const DEFAULT_DELEGATED_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_DELEGATED_CACHE_TTL_MS = 5 * 60 * 1000;

const MCP_PROTOCOL_VERSION = '2025-03-26';
const MAX_TOOL_NAME_LENGTH = 64;
const MAX_PREFIX_LENGTH = 32;

export interface DelegatedMcpLogger {
  error: (obj: unknown, msg?: string) => void;
  warn?: (obj: unknown, msg?: string) => void;
  info?: (obj: unknown, msg?: string) => void;
}

export interface DelegatedMcpPolicy {
  readOnly?: boolean;
}

export interface DelegatedMcpClientOptions {
  mcpServerStore: McpServerStore;
  discoveryTimeoutMs?: number;
  callTimeoutMs?: number;
  maxResponseBytes?: number;
  cacheTtlMs?: number;
  fetchImpl?: typeof fetch;
}

export interface DelegatedToolDescriptor {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface DelegatedToolCallResult {
  content: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

export interface DelegatedToolCallContext {
  key: McpKeyDto;
  policy?: DelegatedMcpPolicy;
  logger?: DelegatedMcpLogger;
}

export class DelegatedMcpError extends Error {
  constructor(
    readonly errorCode: 'forbidden' | 'not_found' | 'validation_error' | 'upstream_error',
    message: string,
  ) {
    super(message);
    this.name = 'DelegatedMcpError';
  }
}

interface CachedServerTools {
  tools: DiscoveredMcpServerTool[];
  fetchedAt: number;
}

interface ToolRouteEntry {
  serverId: string;
  upstreamToolName: string;
  access: DelegatedToolAccess;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

function shortHash(value: string, len = 6): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, len);
}

function sanitizeIdentifier(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
}

function sanitizeToolSegment(raw: string): string {
  return raw
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '');
}

function deriveBasePrefix(server: Pick<McpServerDto, 'name' | 'delegatedToolPrefix'>): string {
  if (server.delegatedToolPrefix && server.delegatedToolPrefix.trim().length > 0) {
    return server.delegatedToolPrefix.trim().slice(0, MAX_PREFIX_LENGTH);
  }
  const slug = sanitizeIdentifier(server.name).slice(0, MAX_PREFIX_LENGTH);
  return slug || 'mcp';
}

export function buildServerPrefixMap(
  servers: ReadonlyArray<Pick<McpServerDto, 'id' | 'name' | 'delegatedToolPrefix'>>,
): Map<string, string> {
  const baseById = new Map<string, string>();
  const countByBase = new Map<string, number>();

  for (const server of servers) {
    const base = deriveBasePrefix(server);
    baseById.set(server.id, base);
    countByBase.set(base, (countByBase.get(base) ?? 0) + 1);
  }

  const resolved = new Map<string, string>();
  for (const server of servers) {
    const base = baseById.get(server.id)!;
    const hasCollision = (countByBase.get(base) ?? 0) > 1 && !server.delegatedToolPrefix;
    if (hasCollision) {
      const suffix = `_${shortHash(server.id, 6)}`;
      const maxBase = Math.max(1, MAX_PREFIX_LENGTH - suffix.length);
      resolved.set(server.id, `${base.slice(0, maxBase)}${suffix}`);
    } else {
      resolved.set(server.id, base);
    }
  }
  return resolved;
}

export function buildDelegatedToolName(
  prefix: string,
  serverId: string,
  upstreamToolName: string,
): string {
  const cleanPrefix = sanitizeIdentifier(prefix) || 'mcp';
  const cleanTool = sanitizeToolSegment(upstreamToolName) || 'tool';
  const combined = `${cleanPrefix}__${cleanTool}`;
  if (combined.length <= MAX_TOOL_NAME_LENGTH) {
    return combined;
  }
  const suffix = `_${shortHash(`${serverId}:${upstreamToolName}`, 8)}`;
  const truncated = combined.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length).replace(/[_-]+$/, '');
  return `${truncated}${suffix}`;
}

function scrubSecrets(message: string, spec: Pick<DelegatedMcpServerSpec, 'url' | 'headers'>): string {
  let out = message;
  // Strip credentials from URLs (e.g. https://user:pass@host/path)
  try {
    const parsed = new URL(spec.url);
    if (parsed.username || parsed.password) {
      out = out.split(spec.url).join(`${parsed.protocol}//${parsed.host}${parsed.pathname}`);
    }
    if (parsed.search) {
      out = out.split(parsed.search).join('');
    }
  } catch {
    // ignore malformed URL
  }
  // Redact any non-trivial header values & header names associated with auth
  for (const [k, v] of Object.entries(spec.headers)) {
    const trimmed = v.trim();
    if (trimmed.length >= 4) {
      out = out.split(trimmed).join('[REDACTED]');
    }
    const lowerKey = k.toLowerCase();
    if (lowerKey === 'authorization' || lowerKey === 'x-api-key' || lowerKey.includes('token')) {
      const strippedBearer = trimmed.replace(/^Bearer\s+/i, '').trim();
      if (strippedBearer.length >= 4) {
        out = out.split(strippedBearer).join('[REDACTED]');
      }
    }
  }
  // Generic Bearer token scrub
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
  return out;
}

function isProjectAllowed(key: McpKeyDto, projectId: string | null): boolean {
  if (projectId === null) return true;
  if (key.allowedProjectIds === null) return true;
  return key.allowedProjectIds.includes(projectId);
}

function resolveAllowedToolsForKey(
  serverId: string,
  serverTools: readonly DelegatedAllowedTool[],
  key: McpKeyDto,
  readOnly: boolean,
): DelegatedAllowedTool[] {
  const allowlistMap = key.delegatedToolAllowlist;
  const hasServerOverride =
    allowlistMap !== null &&
    allowlistMap !== undefined &&
    Object.prototype.hasOwnProperty.call(allowlistMap, serverId);
  const keyAllowedSet = hasServerOverride ? new Set(allowlistMap[serverId] ?? []) : null;

  return serverTools.filter((entry) => {
    if (readOnly && entry.access !== 'read') return false;
    if (keyAllowedSet !== null && !keyAllowedSet.has(entry.name)) return false;
    return true;
  });
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length');
  if (contentLength) {
    const parsedLength = Number(contentLength);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      throw new Error(`Upstream MCP response exceeded ${maxBytes} bytes limit.`);
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Upstream MCP response exceeded ${maxBytes} bytes limit.`);
    }
    return text;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Upstream MCP response exceeded ${maxBytes} bytes limit.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function parseJsonRpcFromSse(sseText: string, expectedId: string | number): JsonRpcResponse {
  const events = sseText.split(/\r?\n\r?\n/);
  let lastValid: JsonRpcResponse | null = null;
  for (const event of events) {
    const dataLines = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart());
    if (dataLines.length === 0) continue;
    const raw = dataLines.join('\n').trim();
    if (!raw || raw === '[DONE]') continue;
    try {
      const parsed = JSON.parse(raw) as JsonRpcResponse;
      lastValid = parsed;
      if (parsed.id === expectedId) {
        return parsed;
      }
    } catch {
      // ignore non-JSON SSE comments/data
    }
  }
  if (lastValid) return lastValid;
  throw new Error('Upstream MCP SSE stream did not contain a valid JSON-RPC response.');
}

async function parseJsonRpcResponse(
  response: Response,
  expectedId: string | number,
  maxBytes: number,
): Promise<JsonRpcResponse> {
  const text = await readBoundedText(response, maxBytes);
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('text/event-stream')) {
    return parseJsonRpcFromSse(text, expectedId);
  }
  const parsed = JSON.parse(text) as JsonRpcResponse;
  return parsed;
}

export class DelegatedMcpClient {
  private readonly mcpServerStore: McpServerStore;
  private discoveryTimeoutMs: number;
  private callTimeoutMs: number;
  private maxResponseBytes: number;
  private cacheTtlMs: number;
  private readonly fetchImpl: typeof fetch;

  private readonly sessionIds = new Map<string, string>();
  private readonly toolCache = new Map<string, CachedServerTools>();
  private readonly toolRoutes = new Map<string, ToolRouteEntry>();

  constructor(options: DelegatedMcpClientOptions) {
    this.mcpServerStore = options.mcpServerStore;
    this.discoveryTimeoutMs =
      options.discoveryTimeoutMs ?? DEFAULT_DELEGATED_DISCOVERY_TIMEOUT_MS;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_DELEGATED_CALL_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_DELEGATED_MAX_RESPONSE_BYTES;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_DELEGATED_CACHE_TTL_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /**
   * Applies live runtime tuning from the system settings store. Only defined
   * fields are updated; invalid values (non-positive timeouts) are ignored.
   */
  updateRuntimeConfig(config: {
    discoveryTimeoutMs?: number;
    callTimeoutMs?: number;
    maxResponseBytes?: number;
    cacheTtlMs?: number;
  }): void {
    if (
      typeof config.discoveryTimeoutMs === 'number' &&
      config.discoveryTimeoutMs > 0
    ) {
      this.discoveryTimeoutMs = config.discoveryTimeoutMs;
    }
    if (typeof config.callTimeoutMs === 'number' && config.callTimeoutMs > 0) {
      this.callTimeoutMs = config.callTimeoutMs;
    }
    if (
      typeof config.maxResponseBytes === 'number' &&
      config.maxResponseBytes > 0
    ) {
      this.maxResponseBytes = config.maxResponseBytes;
    }
    if (typeof config.cacheTtlMs === 'number' && config.cacheTtlMs >= 0) {
      this.cacheTtlMs = config.cacheTtlMs;
    }
  }

  /** Snapshot of the current runtime tuning (diagnostics + tests). */
  getRuntimeConfig(): {
    discoveryTimeoutMs: number;
    callTimeoutMs: number;
    maxResponseBytes: number;
    cacheTtlMs: number;
  } {
    return {
      discoveryTimeoutMs: this.discoveryTimeoutMs,
      callTimeoutMs: this.callTimeoutMs,
      maxResponseBytes: this.maxResponseBytes,
      cacheTtlMs: this.cacheTtlMs,
    };
  }

  invalidate(serverId?: string): void {
    if (!serverId) {
      this.sessionIds.clear();
      this.toolCache.clear();
      this.toolRoutes.clear();
      return;
    }
    this.sessionIds.delete(serverId);
    this.toolCache.delete(serverId);
    for (const [exposed, route] of this.toolRoutes.entries()) {
      if (route.serverId === serverId) {
        this.toolRoutes.delete(exposed);
      }
    }
  }

  isKnownDelegatedTool(name: string): boolean {
    return this.toolRoutes.has(name);
  }

  private isCacheFresh(entry: CachedServerTools | undefined): entry is CachedServerTools {
    if (!entry) return false;
    if (this.cacheTtlMs <= 0) return false;
    return Date.now() - entry.fetchedAt < this.cacheTtlMs;
  }

  private buildHeaders(
    spec: DelegatedMcpServerSpec,
    sessionId?: string,
  ): Record<string, string> {
    const headers: Record<string, string> = {
      ...spec.headers,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (sessionId) {
      headers['Mcp-Session-Id'] = sessionId;
    }
    return headers;
  }

  private async initializeSession(
    spec: DelegatedMcpServerSpec,
    timeoutMs: number,
  ): Promise<string | undefined> {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'agentmesh-gateway', version: '3.0.0' },
      },
    });
    const response = await this.fetchImpl(spec.url, {
      method: 'POST',
      headers: this.buildHeaders(spec),
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const snippet = (await readBoundedText(response, 4096).catch(() => '')).slice(0, 200);
      throw new Error(
        `Upstream MCP initialize failed with HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`,
      );
    }
    const newSessionId = response.headers.get('mcp-session-id') ?? undefined;
    if (newSessionId) {
      this.sessionIds.set(spec.id, newSessionId);
    }
    const rpc = await parseJsonRpcResponse(response, 'init', this.maxResponseBytes);
    if (rpc.error) {
      throw new Error(rpc.error.message || 'Upstream MCP initialize returned an error.');
    }
    // Best-effort initialized notification; ignore errors.
    await this.fetchImpl(spec.url, {
      method: 'POST',
      headers: this.buildHeaders(spec, newSessionId),
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
      }),
      signal: AbortSignal.timeout(Math.min(timeoutMs, 5000)),
    }).catch(() => {});
    return newSessionId;
  }

  private async sendRpc(
    spec: DelegatedMcpServerSpec,
    method: string,
    params: unknown,
    timeoutMs: number,
    allowRetryOnExpiredSession = true,
  ): Promise<JsonRpcResponse> {
    let sessionId = this.sessionIds.get(spec.id);
    if (!sessionId) {
      sessionId = await this.initializeSession(spec, timeoutMs);
    }
    const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const response = await this.fetchImpl(spec.url, {
      method: 'POST',
      headers: this.buildHeaders(spec, sessionId),
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: requestId,
        method,
        ...(params !== undefined ? { params } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status === 404 && allowRetryOnExpiredSession && sessionId) {
      this.sessionIds.delete(spec.id);
      await this.initializeSession(spec, timeoutMs);
      return this.sendRpc(spec, method, params, timeoutMs, false);
    }

    if (!response.ok) {
      const snippet = (await readBoundedText(response, 4096).catch(() => '')).slice(0, 200);
      throw new Error(
        `Upstream MCP ${method} failed with HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`,
      );
    }

    const updatedSessionId = response.headers.get('mcp-session-id');
    if (updatedSessionId) {
      this.sessionIds.set(spec.id, updatedSessionId);
    }

    return parseJsonRpcResponse(response, requestId, this.maxResponseBytes);
  }

  async discoverTools(
    serverId: string,
    opts?: { forceRefresh?: boolean },
  ): Promise<DiscoverMcpServerToolsResponse> {
    const startMs = Date.now();
    const spec = await this.mcpServerStore.resolveSpecForDelegation(serverId, {
      requireEnabledAndAllowed: false,
    });
    if (!spec) {
      return {
        ok: false,
        latencyMs: Date.now() - startMs,
        tools: [],
        error: 'Server not found or transport is not Streamable HTTP (http).',
      };
    }

    const cached = this.toolCache.get(serverId);
    if (!opts?.forceRefresh && this.isCacheFresh(cached)) {
      return {
        ok: true,
        latencyMs: Date.now() - startMs,
        tools: cached.tools,
        error: null,
      };
    }

    try {
      const rpc = await this.sendRpc(spec, 'tools/list', {}, this.discoveryTimeoutMs);
      if (rpc.error) {
        throw new Error(rpc.error.message || 'Upstream tools/list returned an error.');
      }
      const rawTools =
        rpc.result &&
        typeof rpc.result === 'object' &&
        Array.isArray((rpc.result as { tools?: unknown }).tools)
          ? ((rpc.result as { tools: unknown[] }).tools)
          : [];
      const tools: DiscoveredMcpServerTool[] = [];
      for (const item of rawTools) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
        if (!name) continue;
        const description =
          typeof rec['description'] === 'string' ? rec['description'].slice(0, 4000) : '';
        const inputSchema =
          rec['inputSchema'] && typeof rec['inputSchema'] === 'object' && !Array.isArray(rec['inputSchema'])
            ? (rec['inputSchema'] as Record<string, unknown>)
            : { type: 'object' };
        tools.push({ name, description, inputSchema });
      }
      this.toolCache.set(serverId, { tools, fetchedAt: Date.now() });
      return {
        ok: true,
        latencyMs: Date.now() - startMs,
        tools,
        error: null,
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        latencyMs: Date.now() - startMs,
        tools: [],
        error: scrubSecrets(rawMsg, spec),
      };
    }
  }

  async listDelegatedToolsForKey(
    key: McpKeyDto,
    policy?: DelegatedMcpPolicy,
    logger?: DelegatedMcpLogger,
  ): Promise<DelegatedToolDescriptor[]> {
    if (!key.scopes.includes('mcp:delegate')) return [];
    if (!key.allowedDelegatedServerIds || key.allowedDelegatedServerIds.length === 0) return [];

    const allServers = await this.mcpServerStore.list({ enabledOnly: true });
    const eligibleServers = allServers.filter(
      (server) =>
        server.transport === 'http' &&
        server.allowDelegation &&
        server.delegatedAllowedTools.length > 0 &&
        key.allowedDelegatedServerIds.includes(server.id) &&
        isProjectAllowed(key, server.projectId),
    );
    if (eligibleServers.length === 0) return [];

    const prefixMap = buildServerPrefixMap(
      allServers.filter((s) => s.transport === 'http' && s.allowDelegation),
    );
    const readOnly = Boolean(policy?.readOnly);

    // Pass 1: discover tools and compute candidate exposed names WITHOUT
    // touching the shared route map. Exposed names are only injective up to
    // sanitization (e.g. explicit prefixes "coll" and "coll-" both sanitize to
    // "coll", and upstream tools "b_c" / "b__c" collapse identically), so any
    // name claimed by two different (server, tool) pairs is ambiguous and
    // fails closed for everyone instead of silently overwriting a route.
    interface RouteCandidate {
      exposedName: string;
      route: ToolRouteEntry;
      descriptor: DelegatedToolDescriptor;
    }
    const ownerByExposedName = new Map<string, ToolRouteEntry>();
    const ambiguousNames = new Set<string>();
    const candidates: RouteCandidate[] = [];

    for (const server of eligibleServers) {
      const allowedEntries = resolveAllowedToolsForKey(
        server.id,
        server.delegatedAllowedTools,
        key,
        readOnly,
      );
      if (allowedEntries.length === 0) continue;

      const discovered = await this.discoverTools(server.id);
      if (!discovered.ok) {
        logger?.warn?.(
          {
            event: 'mcp_delegated_discovery_failed',
            serverId: server.id,
            serverName: server.name,
            error: discovered.error,
          },
          'mcp_delegated_discovery_failed',
        );
        continue;
      }

      const discoveredByName = new Map(discovered.tools.map((t) => [t.name, t]));
      const prefix = prefixMap.get(server.id) ?? deriveBasePrefix(server);

      for (const entry of allowedEntries) {
        const upstreamTool = discoveredByName.get(entry.name);
        if (!upstreamTool) continue;
        const exposedName = buildDelegatedToolName(prefix, server.id, entry.name);
        if (ambiguousNames.has(exposedName)) continue;
        const route: ToolRouteEntry = {
          serverId: server.id,
          upstreamToolName: entry.name,
          access: entry.access,
        };
        const priorOwner = ownerByExposedName.get(exposedName);
        const existingRoute = this.toolRoutes.get(exposedName);
        const conflictsWith = (other: ToolRouteEntry | undefined) =>
          other !== undefined &&
          (other.serverId !== route.serverId || other.upstreamToolName !== route.upstreamToolName);
        if (conflictsWith(priorOwner) || conflictsWith(existingRoute)) {
          ambiguousNames.add(exposedName);
          logger?.warn?.(
            {
              event: 'mcp_delegated_tool_name_collision',
              exposedName,
              serverId: server.id,
              serverName: server.name,
              upstreamToolName: entry.name,
              conflictingRoute: priorOwner ?? existingRoute ?? null,
            },
            'mcp_delegated_tool_name_collision',
          );
          continue;
        }
        ownerByExposedName.set(exposedName, route);
        candidates.push({
          exposedName,
          route,
          descriptor: {
            name: exposedName,
            description: upstreamTool.description,
            inputSchema: upstreamTool.inputSchema,
          },
        });
      }
    }

    // Pass 2: commit unambiguous routes and evict any stale route that is now
    // ambiguous, then build the descriptor list.
    const descriptors: DelegatedToolDescriptor[] = [];
    for (const ambiguousName of ambiguousNames) {
      this.toolRoutes.delete(ambiguousName);
    }
    for (const candidate of candidates) {
      // A name that became ambiguous after this candidate was collected is
      // dropped for every owner, not just the later claimant.
      if (ambiguousNames.has(candidate.exposedName)) continue;
      this.toolRoutes.set(candidate.exposedName, candidate.route);
      descriptors.push(candidate.descriptor);
    }

    return descriptors;
  }

  private async resolveToolRouteForKey(
    exposedName: string,
    key: McpKeyDto,
    policy?: DelegatedMcpPolicy,
    logger?: DelegatedMcpLogger,
  ): Promise<ToolRouteEntry | null> {
    const cached = this.toolRoutes.get(exposedName);
    if (cached) return cached;

    if (!key.scopes.includes('mcp:delegate') || key.allowedDelegatedServerIds.length === 0) {
      return null;
    }

    // Cold replica or uncached route: attempt one discovery pass to populate routes
    // for the calling key's allowed servers using deterministic naming.
    await this.listDelegatedToolsForKey(key, policy, logger);
    return this.toolRoutes.get(exposedName) ?? null;
  }

  /**
   * Whether the *calling key* may invoke `exposedName` as a delegated tool.
   *
   * Mirrors tools/list visibility (scope, per-key server allowlist, project
   * access, per-key tool allowlist, readOnly policy) so a key that cannot see a
   * tool always gets `-32602 Unknown tool`, regardless of how warm this
   * replica's shared route cache is. Previously a cached route from another key
   * made this return true and leaked tool existence across keys as `forbidden`.
   */
  async canHandleTool(exposedName: string, ctx: DelegatedToolCallContext): Promise<boolean> {
    const { key } = ctx;
    if (!key.scopes.includes('mcp:delegate')) return false;
    if (!key.allowedDelegatedServerIds || key.allowedDelegatedServerIds.length === 0) {
      return false;
    }

    const route = await this.resolveToolRouteForKey(exposedName, key, ctx.policy, ctx.logger);
    if (!route) return false;
    if (!key.allowedDelegatedServerIds.includes(route.serverId)) return false;

    const spec = await this.mcpServerStore.resolveSpecForDelegation(route.serverId, {
      requireEnabledAndAllowed: true,
    });
    if (!spec) return false;
    if (!isProjectAllowed(key, spec.projectId)) return false;

    const liveEntry = spec.delegatedAllowedTools.find((t) => t.name === route.upstreamToolName);
    if (!liveEntry) return false;
    return (
      resolveAllowedToolsForKey(spec.id, [liveEntry], key, Boolean(ctx.policy?.readOnly)).length >
      0
    );
  }

  async callDelegatedTool(
    exposedName: string,
    args: unknown,
    ctx: DelegatedToolCallContext,
  ): Promise<DelegatedToolCallResult> {
    const startMs = Date.now();
    const { key, policy, logger } = ctx;

    if (!key.scopes.includes('mcp:delegate')) {
      throw new DelegatedMcpError(
        'forbidden',
        'Calling MCP key is missing required scope "mcp:delegate".',
      );
    }

    const route = await this.resolveToolRouteForKey(exposedName, key, policy, logger);
    if (!route) {
      throw new DelegatedMcpError('not_found', `Unknown delegated tool "${exposedName}".`);
    }

    if (!key.allowedDelegatedServerIds.includes(route.serverId)) {
      throw new DelegatedMcpError(
        'forbidden',
        'This MCP key is not permitted to invoke tools on the target delegated server.',
      );
    }

    // Live DB re-check of enabled, allowDelegation, transport === 'http', and delegatedAllowedTools.
    const spec = await this.mcpServerStore.resolveSpecForDelegation(route.serverId, {
      requireEnabledAndAllowed: true,
    });
    if (!spec) {
      throw new DelegatedMcpError(
        'forbidden',
        'Target delegated MCP server is disabled, revoked, or no longer eligible for delegation.',
      );
    }
    if (!isProjectAllowed(key, spec.projectId)) {
      throw new DelegatedMcpError(
        'forbidden',
        `Project "${spec.projectId ?? 'null'}" is not in this MCP key's allowed project list.`,
      );
    }

    const liveEntry = spec.delegatedAllowedTools.find((t) => t.name === route.upstreamToolName);
    if (!liveEntry) {
      throw new DelegatedMcpError(
        'forbidden',
        `Tool "${route.upstreamToolName}" is no longer allowlisted on server "${spec.name}".`,
      );
    }

    const keyPermitted = resolveAllowedToolsForKey(
      spec.id,
      [liveEntry],
      key,
      Boolean(policy?.readOnly),
    );
    if (keyPermitted.length === 0) {
      if (policy?.readOnly && liveEntry.access !== 'read') {
        throw new DelegatedMcpError(
          'forbidden',
          `Tool "${exposedName}" is classified as "${liveEntry.access}" and is blocked in read-only mode.`,
        );
      }
      throw new DelegatedMcpError(
        'forbidden',
        `Tool "${exposedName}" is not in this MCP key's delegated tool allowlist.`,
      );
    }

    try {
      const rpc = await this.sendRpc(
        spec,
        'tools/call',
        {
          name: route.upstreamToolName,
          arguments: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
        },
        this.callTimeoutMs,
      );
      const durationMs = Date.now() - startMs;
      if (rpc.error) {
        const scrubbedErr = scrubSecrets(rpc.error.message || 'Upstream tool call error', spec);
        logger?.info?.(
          {
            event: 'mcp_delegated_tool_call',
            keyId: key.id,
            keyName: key.name,
            serverId: spec.id,
            serverName: spec.name,
            upstreamToolName: route.upstreamToolName,
            access: liveEntry.access,
            outcome: 'rpc_error',
            durationMs,
          },
          'mcp_delegated_tool_call',
        );
        return {
          content: [{ type: 'text', text: scrubbedErr }],
          isError: true,
        };
      }

      const rawResult =
        rpc.result && typeof rpc.result === 'object' && !Array.isArray(rpc.result)
          ? (rpc.result as DelegatedToolCallResult)
          : { content: [{ type: 'text', text: String(rpc.result ?? '') }] };

      logger?.info?.(
        {
          event: 'mcp_delegated_tool_call',
          keyId: key.id,
          keyName: key.name,
          serverId: spec.id,
          serverName: spec.name,
          upstreamToolName: route.upstreamToolName,
          access: liveEntry.access,
          outcome: rawResult.isError ? 'tool_error' : 'ok',
          durationMs,
        },
        'mcp_delegated_tool_call',
      );

      // Pass upstream MCP result through verbatim (content, structuredContent, isError).
      return rawResult;
    } catch (err) {
      const durationMs = Date.now() - startMs;
      const scrubbed = scrubSecrets(err instanceof Error ? err.message : String(err), spec);
      logger?.warn?.(
        {
          event: 'mcp_delegated_tool_call',
          keyId: key.id,
          keyName: key.name,
          serverId: spec.id,
          serverName: spec.name,
          upstreamToolName: route.upstreamToolName,
          access: liveEntry.access,
          outcome: 'error',
          durationMs,
        },
        'mcp_delegated_tool_call',
      );
      throw new DelegatedMcpError('upstream_error', scrubbed);
    }
  }
}
