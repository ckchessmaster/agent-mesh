import { createHash } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import {
  canonicalizeMcpArgsJson,
  McpToolPolicyEntrySchema,
  resolveMcpToolPolicy,
  type McpApprovalMode,
  type McpToolPolicyEntry,
} from '@agentmesh/shared';
import { killProcessTree, spawnInProcessGroup } from '../process/kill-tree.js';

// ---------------------------------------------------------------------------
// Agent-turn MCP approval proxy
// ---------------------------------------------------------------------------
//
// A built-in stdio MCP proxy (`--mcp-approval-proxy`) that sits between the
// harness CLI and a user-configured upstream MCP server. The harness only
// ever sees the runner executable + a `--config-file` path, so Autopilot
// permission-bypass flags cannot reach the upstream endpoint or credentials.
// Gated tool calls pause in-turn until the user decides in the UI (or the
// request expires, failing closed).

export const APPROVAL_PROXY_PROTOCOL_VERSION = '2024-11-05';

/** Per-poll budget for the approval long-poll (server caps at 30s). */
const APPROVAL_WAIT_POLL_MS = 25_000;
/** Grace added past `expiresAt` before the proxy gives up (server expiry). */
const APPROVAL_EXPIRY_GRACE_MS = 5_000;
/**
 * Exponential backoff base/cap for approval `wait()` failures (401/5xx /
 * unreachable server). Without it an immediately-failing poll tight-loops the
 * API until the deadline; the cap keeps retries gentle on long windows.
 */
const APPROVAL_POLL_BACKOFF_BASE_MS = 500;
const APPROVAL_POLL_BACKOFF_MAX_MS = 8_000;
/** Upstream request timeout for tools/call forwarding. */
const UPSTREAM_CALL_TIMEOUT_MS = 300_000;
const UPSTREAM_LIST_TIMEOUT_MS = 60_000;

export interface McpApprovalProxyUpstreamSpec {
  transport: 'stdio' | 'http' | 'sse';
  /** stdio launch command (omitted for remote transports). */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /** Remote endpoint (http/sse). */
  url?: string;
  headers?: Record<string, string>;
}

/**
 * Contents of the per-turn 0600 config file handed to the proxy via
 * `--config-file`. Contains the decrypted upstream spec + scoped turn
 * credentials; must never be logged or echoed to the harness.
 */
export interface McpApprovalProxyConfig {
  version: number;
  serverId: string;
  serverName: string;
  approvalMode: McpApprovalMode;
  toolPolicies: McpToolPolicyEntry[];
  /** True when the turn runs in read-only Plan Mode (`grill_me`). */
  planMode: boolean;
  allowInPlanMode: boolean;
  upstream: McpApprovalProxyUpstreamSpec;
  /** Server API base URL + scoped turn token; empty => gate fails closed. */
  apiBaseUrl: string;
  turnToken: string;
  sessionId: string;
  turnId: string;
}

export interface ParsedMcpApprovalProxyCliArgs {
  configFilePath: string;
}

/**
 * Parses the `--mcp-approval-proxy` subprocess arguments. The config file
 * path may also arrive via `AGENTMESH_MCP_APPROVAL_CONFIG`.
 */
export function parseMcpApprovalProxyCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedMcpApprovalProxyCliArgs {
  let configFilePath = env.AGENTMESH_MCP_APPROVAL_CONFIG?.trim() ?? '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--config-file' && argv[i + 1]) {
      configFilePath = argv[++i]!;
    } else if (arg.startsWith('--config-file=')) {
      configFilePath = arg.slice('--config-file='.length);
    }
  }
  if (!configFilePath) {
    throw new Error(
      'agentmesh MCP approval proxy requires --config-file <path> (or AGENTMESH_MCP_APPROVAL_CONFIG).',
    );
  }
  return { configFilePath };
}

const APPROVAL_MODES: readonly McpApprovalMode[] = ['off', 'gate_writes', 'gate_all'];

/** Validates + normalizes a parsed proxy config file. Throws on invalid input. */
export function parseMcpApprovalProxyConfig(raw: unknown): McpApprovalProxyConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('MCP approval proxy config must be a JSON object.');
  }
  const record = raw as Record<string, unknown>;
  const serverId = typeof record.serverId === 'string' ? record.serverId.trim() : '';
  const serverName = typeof record.serverName === 'string' ? record.serverName.trim() : '';
  if (!serverId || !serverName) {
    throw new Error('MCP approval proxy config requires serverId and serverName.');
  }
  const approvalMode = record.approvalMode;
  if (typeof approvalMode !== 'string' || !APPROVAL_MODES.includes(approvalMode as McpApprovalMode)) {
    throw new Error(`MCP approval proxy config has an invalid approvalMode: ${String(approvalMode)}`);
  }
  // Validate each entry against the shared schema so policy vocabularies
  // (read/write/deny/always) can never drift between the staged config and
  // the proxy.
  const toolPoliciesRaw = Array.isArray(record.toolPolicies) ? record.toolPolicies : [];
  const toolPolicies: McpToolPolicyEntry[] = [];
  for (const entry of toolPoliciesRaw) {
    const parsed = McpToolPolicyEntrySchema.safeParse(entry);
    if (parsed.success) {
      toolPolicies.push(parsed.data);
    }
  }
  const upstreamRaw = record.upstream;
  if (!upstreamRaw || typeof upstreamRaw !== 'object' || Array.isArray(upstreamRaw)) {
    throw new Error('MCP approval proxy config requires an upstream spec object.');
  }
  const upstreamIn = upstreamRaw as Record<string, unknown>;
  const transport = upstreamIn.transport;
  if (transport !== 'stdio' && transport !== 'http' && transport !== 'sse') {
    throw new Error(`MCP approval proxy upstream has an invalid transport: ${String(transport)}`);
  }
  const upstream: McpApprovalProxyUpstreamSpec = { transport };
  if (transport === 'stdio') {
    const command = typeof upstreamIn.command === 'string' ? upstreamIn.command.trim() : '';
    if (!command) {
      throw new Error('MCP approval proxy stdio upstream requires a command.');
    }
    upstream.command = command;
    upstream.args = Array.isArray(upstreamIn.args)
      ? upstreamIn.args.filter((a): a is string => typeof a === 'string')
      : [];
    if (upstreamIn.env && typeof upstreamIn.env === 'object') {
      upstream.env = {};
      for (const [key, value] of Object.entries(upstreamIn.env as Record<string, unknown>)) {
        if (typeof value === 'string') upstream.env[key] = value;
      }
    }
  } else {
    const url = typeof upstreamIn.url === 'string' ? upstreamIn.url.trim() : '';
    if (!url) {
      throw new Error('MCP approval proxy remote upstream requires a url.');
    }
    upstream.url = url;
    if (upstreamIn.headers && typeof upstreamIn.headers === 'object') {
      upstream.headers = {};
      for (const [key, value] of Object.entries(upstreamIn.headers as Record<string, unknown>)) {
        if (typeof value === 'string') upstream.headers[key] = value;
      }
    }
  }

  return {
    version: typeof record.version === 'number' ? record.version : 1,
    serverId,
    serverName,
    approvalMode: approvalMode as McpApprovalMode,
    toolPolicies,
    planMode: record.planMode === true,
    allowInPlanMode: record.allowInPlanMode === true,
    upstream,
    apiBaseUrl: typeof record.apiBaseUrl === 'string' ? record.apiBaseUrl.trim() : '',
    turnToken: typeof record.turnToken === 'string' ? record.turnToken.trim() : '',
    sessionId: typeof record.sessionId === 'string' ? record.sessionId : '',
    turnId: typeof record.turnId === 'string' ? record.turnId : '',
  };
}

/** SHA-256 (hex) over the canonicalized JSON of the tool arguments. */
export function computeProxyArgsHash(args: unknown): string {
  return createHash('sha256').update(canonicalizeMcpArgsJson(args), 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Upstream JSON-RPC shapes
// ---------------------------------------------------------------------------

export interface UpstreamToolDefinition {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface UpstreamToolResult {
  content?: unknown;
  isError?: boolean;
  [key: string]: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

/** Minimal persistent MCP client against one upstream server (any transport). */
export interface UpstreamMcpClient {
  initialize(): Promise<void>;
  listTools(): Promise<UpstreamToolDefinition[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<UpstreamToolResult>;
  close(): Promise<void>;
}

const MCP_CLIENT_INFO = { name: 'agentmesh-approval-proxy', version: '3.0.0' };

class UpstreamError extends Error {}

function raceTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new UpstreamError(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

// -- stdio ------------------------------------------------------------------

/**
 * Runner-process env vars that must never be inherited by upstream MCP
 * server subprocesses (the user's explicit `upstream.env` entries still win).
 * Mirrors the scrub list in `mcp/test-mcp-server.ts`.
 */
const RUNNER_SECRET_ENV_KEYS = [
  'RUNNER_SHARED_SECRET',
  'RUNNER_TOKEN',
  'AGENTMESH_GITHUB_TOKEN',
  'ANTIGRAVITY_OAUTH_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENROUTER_API_KEY',
  'DATABASE_URL',
  'MASTER_ENCRYPTION_KEY',
  'S3_SECRET_KEY',
  'TS_AUTHKEY',
  // Never leak the approval turn token or config path into the upstream.
  'AGENTMESH_MCP_APPROVAL_CONFIG',
  'AGENTMESH_MEMORY_TURN_TOKEN',
  // Never leak the artifact upload turn token into the upstream either.
  'AGENTMESH_ARTIFACT_TURN_TOKEN',
] as const;

/**
 * Writes one JSON-RPC line to the upstream stdin. Returns false (instead of
 * throwing or crashing) when the stream is gone: destroyed/unwritable streams
 * are refused up front and synchronous write throws are contained. Async
 * EPIPE/ERR_STREAM_DESTROYED 'error' events are handled by the stdin error
 * guard attached in {@link StdioUpstreamClient.ensureChild} — an unhandled
 * stream 'error' event would take down the whole runner process.
 */
export function safeStdioWrite(
  stdin: Writable | null | undefined,
  line: string,
): boolean {
  if (!stdin || stdin.destroyed || !stdin.writable) return false;
  try {
    stdin.write(line);
    return true;
  } catch {
    return false;
  }
}

class StdioUpstreamClient implements UpstreamMcpClient {
  private child: ChildProcess | null = null;
  private stdoutBuffer = '';
  private stderrTail = '';
  private nextId = 1;
  private closed = false;
  /** Set when the stdin stream emits an error (e.g. EPIPE after upstream exit). */
  private stdinErrored = false;
  private pending = new Map<
    number,
    { resolve: (value: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();

  constructor(private readonly spec: McpApprovalProxyUpstreamSpec) {}

  private ensureChild(): ChildProcess {
    if (this.child) return this.child;
    const command = this.spec.command?.trim();
    if (!command) throw new UpstreamError('stdio upstream is missing a command.');

    const inheritedEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of RUNNER_SECRET_ENV_KEYS) {
      delete inheritedEnv[key];
    }

    const child = spawnInProcessGroup(command, this.spec.args ?? [], {
      env: { ...inheritedEnv, ...(this.spec.env ?? {}) } as NodeJS.ProcessEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      this.stdoutBuffer += chunk;
      let newlineIndex: number;
      while ((newlineIndex = this.stdoutBuffer.indexOf('\n')) !== -1) {
        const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
        if (!line) continue;
        let message: JsonRpcResponse;
        try {
          message = JSON.parse(line) as JsonRpcResponse;
        } catch {
          continue; // Upstream logging to stdout; ignore non-JSON lines.
        }
        if (typeof message.id === 'number' && this.pending.has(message.id)) {
          const waiter = this.pending.get(message.id)!;
          this.pending.delete(message.id);
          waiter.resolve(message);
        }
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    // Guard stdin against EPIPE/ERR_STREAM_DESTROYED: if the upstream exits
    // mid-write, the stream emits an async 'error' event. Without a listener
    // that event is unhandled and crashes the whole proxy (and the runner
    // daemon in vitest). Recording it + settling pending requests fails the
    // in-flight call cleanly instead.
    child.stdin?.on('error', (err: Error) => {
      this.stdinErrored = true;
      this.stderrTail = (this.stderrTail + `\nstdin error: ${err.message}`).slice(-2000);
      this.settleAll(new UpstreamError(`Upstream MCP server stdin error: ${err.message}`));
    });
    child.once('error', (err) => {
      this.settleAll(new UpstreamError(`Failed to launch upstream MCP server: ${err.message}`));
    });
    child.once('exit', () => {
      if (!this.closed) {
        this.closed = true;
        this.settleAll(
          new UpstreamError(
            `Upstream MCP server process exited unexpectedly${this.stderrTail ? `: ${this.stderrTail.slice(-300)}` : ''}`,
          ),
        );
      }
    });
    return child;
  }

  private settleAll(err: Error): void {
    for (const waiter of this.pending.values()) {
      waiter.reject(err);
    }
    this.pending.clear();
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<JsonRpcResponse> {
    const child = this.ensureChild();
    if (this.closed || this.stdinErrored || !child.stdin?.writable) {
      return Promise.reject(new UpstreamError('Upstream MCP session is closed.'));
    }
    const id = this.nextId++;
    const pending = new Promise<JsonRpcResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (!safeStdioWrite(child.stdin, `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)) {
        this.pending.delete(id);
        reject(new UpstreamError('Upstream MCP session is closed.'));
      }
    });
    return raceTimeout(pending, timeoutMs, method).catch((err: unknown) => {
      // Ensure a timed-out request never leaves a dangling waiter.
      this.pending.delete(id);
      throw err;
    });
  }

  private notify(method: string): void {
    const child = this.child;
    if (!child || this.closed || this.stdinErrored) return;
    // Fire-and-forget: a failed write is surfaced by the next request()'s
    // rejection or the stdin error guard, never by an uncaught throw here.
    safeStdioWrite(child.stdin, `${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }

  async initialize(): Promise<void> {
    const response = await this.request(
      'initialize',
      {
        protocolVersion: APPROVAL_PROXY_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
      UPSTREAM_LIST_TIMEOUT_MS,
    );
    if (response.error) {
      throw new UpstreamError(`initialize failed: ${response.error.message ?? 'unknown'}`);
    }
    this.notify('notifications/initialized');
  }

  async listTools(): Promise<UpstreamToolDefinition[]> {
    const response = await this.request('tools/list', {}, UPSTREAM_LIST_TIMEOUT_MS);
    if (response.error) {
      throw new UpstreamError(`tools/list failed: ${response.error.message ?? 'unknown'}`);
    }
    const tools = (response.result as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(tools)) return [];
    return tools
      .filter((t): t is UpstreamToolDefinition => Boolean(t) && typeof (t as { name?: unknown }).name === 'string')
      .slice(0, 500);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<UpstreamToolResult> {
    const response = await this.request('tools/call', { name, arguments: args }, UPSTREAM_CALL_TIMEOUT_MS);
    if (response.error) {
      throw new UpstreamError(`tools/call failed: ${response.error.message ?? 'unknown'}`);
    }
    return (response.result as UpstreamToolResult) ?? {};
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.settleAll(new UpstreamError('Upstream MCP session closed.'));
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    await killProcessTree(child, { graceMs: 1_000 }).catch(() => undefined);
  }
}

// -- remote (streamable HTTP + legacy SSE) ------------------------------------

interface SseMessage {
  event?: string;
  data: string;
}

function findSseBoundary(buffer: string): number {
  const doubleLf = buffer.indexOf('\n\n');
  const doubleCrLf = buffer.indexOf('\r\n\r\n');
  if (doubleLf === -1) return doubleCrLf;
  if (doubleCrLf === -1) return doubleLf;
  return Math.min(doubleLf, doubleCrLf);
}

function boundarySlice(buffer: string, boundary: number): { raw: string; next: number } {
  const isCrlf = buffer.startsWith('\r\n\r\n', boundary);
  return {
    raw: buffer.slice(0, boundary),
    next: boundary + (isCrlf ? 4 : 2),
  };
}

function parseSseEvent(raw: string): SseMessage | null {
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

class StreamableHttpUpstreamClient implements UpstreamMcpClient {
  private sessionId: string | null = null;
  private initialized = false;
  private nextId = 1;

  constructor(
    private readonly spec: McpApprovalProxyUpstreamSpec,
    private readonly url: URL,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.spec.headers ?? {}),
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    };
  }

  private async post(body: Record<string, unknown>): Promise<Response> {
    const response = await this.fetchImpl(this.url.toString(), {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    const newSession = response.headers.get('mcp-session-id');
    if (newSession) this.sessionId = newSession;
    return response;
  }

  private async parseResponse(response: Response, expectedId: number): Promise<JsonRpcResponse | undefined> {
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!response.ok) {
      throw new UpstreamError(`Upstream MCP server returned HTTP ${response.status}.`);
    }
    if (response.status === 202) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    if (contentType.includes('text/event-stream')) {
      if (!response.body) return undefined;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary: number;
          while ((boundary = findSseBoundary(buffer)) !== -1) {
            const isCrlf = buffer.startsWith('\r\n\r\n', boundary);
            const raw = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + (isCrlf ? 4 : 2));
            const message = parseSseEvent(raw);
            if (!message) continue;
            let parsed: JsonRpcResponse;
            try {
              parsed = JSON.parse(message.data) as JsonRpcResponse;
            } catch {
              continue;
            }
            if (parsed.id === expectedId) {
              await reader.cancel().catch(() => undefined);
              return parsed;
            }
          }
        }
      } finally {
        // keep-alive: do not cancel the stream here (server may reuse it)
      }
      throw new UpstreamError('Upstream MCP server closed the stream before responding.');
    }
    const text = await response.text();
    if (!text.trim()) return undefined;
    try {
      return JSON.parse(text) as JsonRpcResponse;
    } catch {
      throw new UpstreamError(`Upstream MCP server returned a non-JSON response (HTTP ${response.status}).`);
    }
  }

  private async send(
    method: string,
    params: Record<string, unknown> | undefined,
    id: number | null,
    timeoutMs: number,
  ): Promise<JsonRpcResponse | undefined> {
    const body: Record<string, unknown> = { jsonrpc: '2.0', method };
    if (id !== null) body.id = id;
    if (params !== undefined) body.params = params;
    const doSend = async (): Promise<JsonRpcResponse | undefined> => {
      const response = await this.post(body);
      return this.parseResponse(response, id ?? -1);
    };
    return raceTimeout(doSend(), timeoutMs, method);
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    // Strictly monotonic, distinct request IDs across initialize -> listTools ->
    // callTool: reusing IDs (hardcoded 1/2 colliding with the first callTool
    // IDs) can desync upstream servers that correlate responses by request ID.
    const response = await this.send(
      'initialize',
      {
        protocolVersion: APPROVAL_PROXY_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
      this.nextId++,
      UPSTREAM_LIST_TIMEOUT_MS,
    );
    if (response?.error) {
      throw new UpstreamError(`initialize failed: ${response.error.message ?? 'unknown'}`);
    }
    await this.send('notifications/initialized', undefined, null, UPSTREAM_LIST_TIMEOUT_MS);
    this.initialized = true;
  }

  async listTools(): Promise<UpstreamToolDefinition[]> {
    const response = await this.send('tools/list', {}, this.nextId++, UPSTREAM_LIST_TIMEOUT_MS);
    if (response?.error) {
      throw new UpstreamError(`tools/list failed: ${response.error.message ?? 'unknown'}`);
    }
    const tools = (response?.result as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(tools)) return [];
    return tools
      .filter((t): t is UpstreamToolDefinition => Boolean(t) && typeof (t as { name?: unknown }).name === 'string')
      .slice(0, 500);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<UpstreamToolResult> {
    const response = await this.send(
      'tools/call',
      { name, arguments: args },
      this.nextId++,
      UPSTREAM_CALL_TIMEOUT_MS,
    );
    if (response?.error) {
      throw new UpstreamError(`tools/call failed: ${response.error.message ?? 'unknown'}`);
    }
    return (response?.result as UpstreamToolResult) ?? {};
  }

  async close(): Promise<void> {
    this.initialized = false;
  }
}

class SseUpstreamClient implements UpstreamMcpClient {
  private endpointUrl: URL | null = null;
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  private responseWaiters = new Map<
    number,
    { resolve: (value: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();
  private nextId = 1;
  private initialized = false;
  private pumpPromise: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly spec: McpApprovalProxyUpstreamSpec,
    private readonly url: URL,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private startPump(response: Response): void {
    const reader = response.body?.getReader();
    if (!reader) {
      throw new UpstreamError('MCP SSE endpoint returned an empty body.');
    }
    this.reader = reader;
    const decoder = new TextDecoder();
    let buffer = '';
    const endpointDeferred: { resolve?: () => void } = {};
    const endpointPromise = new Promise<void>((resolve) => {
      endpointDeferred.resolve = resolve;
    });
    this.endpointPromise = endpointPromise;

    this.pumpPromise = (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary: number;
          while ((boundary = findSseBoundary(buffer)) !== -1) {
            const isCrlf = buffer.startsWith('\r\n\r\n', boundary);
            const raw = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + (isCrlf ? 4 : 2));
            const message = parseSseEvent(raw);
            if (!message) continue;
            if (message.event === 'endpoint' && !this.endpointUrl) {
              try {
                this.endpointUrl = new URL(message.data, this.url);
              } catch {
                this.failAll(new UpstreamError('MCP SSE endpoint event contained an invalid URL.'));
                return;
              }
              endpointDeferred.resolve?.();
              continue;
            }
            if (message.data.trimStart().startsWith('{')) {
              let parsed: JsonRpcResponse;
              try {
                parsed = JSON.parse(message.data) as JsonRpcResponse;
              } catch {
                continue;
              }
              if (typeof parsed.id === 'number' && this.responseWaiters.has(parsed.id)) {
                const waiter = this.responseWaiters.get(parsed.id)!;
                this.responseWaiters.delete(parsed.id);
                waiter.resolve(parsed);
              }
            }
          }
        }
      } catch (err) {
        if (!this.closed) {
          this.failAll(err instanceof Error ? err : new Error(String(err)));
        }
      } finally {
        this.failAll(new UpstreamError('MCP SSE stream closed unexpectedly.'));
        endpointDeferred.resolve?.();
      }
    })();
  }

  private endpointPromise: Promise<void> = Promise.resolve();

  private failAll(err: Error): void {
    for (const waiter of this.responseWaiters.values()) {
      waiter.reject(err);
    }
    this.responseWaiters.clear();
  }

  private async postToEndpoint(body: Record<string, unknown>): Promise<Response> {
    if (!this.endpointUrl) {
      await this.endpointPromise;
    }
    if (!this.endpointUrl) {
      throw new UpstreamError('MCP SSE stream did not provide a message endpoint.');
    }
    return this.fetchImpl(this.endpointUrl.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(this.spec.headers ?? {}) },
      body: JSON.stringify(body),
    });
  }

  private async sendAndWait(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    const responsePromise = new Promise<JsonRpcResponse>((resolve, reject) => {
      this.responseWaiters.set(id, { resolve, reject });
    });
    let response: Response;
    try {
      response = await this.postToEndpoint({ jsonrpc: '2.0', id, method, params });
    } catch (err) {
      this.responseWaiters.delete(id);
      throw err;
    }
    if (!response.ok && response.status !== 202) {
      this.responseWaiters.delete(id);
      throw new UpstreamError(`Upstream MCP server returned HTTP ${response.status} for ${method}.`);
    }
    await response.body?.cancel().catch(() => undefined);
    try {
      return await raceTimeout(responsePromise, timeoutMs, method);
    } catch (err) {
      this.responseWaiters.delete(id);
      throw err;
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (!this.pumpPromise) {
      const sseResponse = await this.fetchImpl(this.url.toString(), {
        method: 'GET',
        headers: { accept: 'text/event-stream', ...(this.spec.headers ?? {}) },
      });
      if (!sseResponse.ok) {
        throw new UpstreamError(`MCP SSE endpoint returned HTTP ${sseResponse.status}.`);
      }
      this.startPump(sseResponse);
    }
    const initResponse = await this.sendAndWait(
      'initialize',
      {
        protocolVersion: APPROVAL_PROXY_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      },
      UPSTREAM_LIST_TIMEOUT_MS,
    );
    if (initResponse.error) {
      throw new UpstreamError(`initialize failed: ${initResponse.error.message ?? 'unknown'}`);
    }
    const notifyResponse = await this.postToEndpoint({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    if (!notifyResponse.ok && notifyResponse.status !== 202) {
      // Non-fatal: some servers reject the notify POST body semantics.
      await notifyResponse.body?.cancel().catch(() => undefined);
    } else {
      await notifyResponse.body?.cancel().catch(() => undefined);
    }
    this.initialized = true;
  }

  async listTools(): Promise<UpstreamToolDefinition[]> {
    const response = await this.sendAndWait('tools/list', {}, UPSTREAM_LIST_TIMEOUT_MS);
    if (response.error) {
      throw new UpstreamError(`tools/list failed: ${response.error.message ?? 'unknown'}`);
    }
    const tools = (response.result as { tools?: unknown } | undefined)?.tools;
    if (!Array.isArray(tools)) return [];
    return tools
      .filter((t): t is UpstreamToolDefinition => Boolean(t) && typeof (t as { name?: unknown }).name === 'string')
      .slice(0, 500);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<UpstreamToolResult> {
    const response = await this.sendAndWait(
      'tools/call',
      { name, arguments: args },
      UPSTREAM_CALL_TIMEOUT_MS,
    );
    if (response.error) {
      throw new UpstreamError(`tools/call failed: ${response.error.message ?? 'unknown'}`);
    }
    return (response.result as UpstreamToolResult) ?? {};
  }

  async close(): Promise<void> {
    this.closed = true;
    this.failAll(new UpstreamError('MCP SSE session closed.'));
    try {
      await this.reader?.cancel();
    } catch {
      // ignore
    }
    await this.pumpPromise?.catch(() => undefined);
  }
}

/** Opens a persistent upstream client for the configured transport. */
export function createUpstreamMcpClient(
  spec: McpApprovalProxyUpstreamSpec,
  fetchImpl?: typeof fetch,
): UpstreamMcpClient {
  if (spec.transport === 'stdio') {
    return new StdioUpstreamClient(spec);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(spec.url ?? '');
  } catch {
    throw new UpstreamError('Upstream MCP url is not a valid absolute URL.');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new UpstreamError('Upstream MCP url must use http:// or https://.');
  }
  if (spec.transport === 'sse') {
    return new SseUpstreamClient(spec, parsedUrl, fetchImpl);
  }
  return new StreamableHttpUpstreamClient(spec, parsedUrl, fetchImpl);
}

// ---------------------------------------------------------------------------
// Approval API client (proxy -> server)
// ---------------------------------------------------------------------------

export interface ApprovalApiRecord {
  id: string;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  decision: string | null;
  reason: string | null;
  argsHash: string;
  expiresAt: string;
}

export interface McpApprovalApiClient {
  create(input: {
    serverId: string;
    serverName: string;
    toolName: string;
    args: unknown;
    argsHash: string;
  }): Promise<ApprovalApiRecord>;
  wait(id: string, timeoutMs: number): Promise<ApprovalApiRecord | null>;
  outcome(id: string, outcome: 'ok' | 'tool_error' | 'upstream_error'): Promise<void>;
}

/** HTTP client for `/api/runner/mcp-approvals/*` (scoped turn-token auth). */
export function createMcpApprovalApiClient(
  apiBaseUrl: string,
  turnToken: string,
  fetchImpl: typeof fetch = fetch,
): McpApprovalApiClient {
  const base = apiBaseUrl.replace(/\/+$/, '');
  const request = async (
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ): Promise<{ approval?: ApprovalApiRecord } & Record<string, unknown>> => {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${turnToken}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    let parsed: { approval?: ApprovalApiRecord } & Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as typeof parsed;
      } catch {
        parsed = {};
      }
    }
    if (!response.ok) {
      throw new UpstreamError(
        `MCP approval API request failed (${response.status}): ${
          typeof parsed.message === 'string' ? parsed.message : 'unknown error'
        }`,
      );
    }
    return parsed;
  };

  return {
    async create(input) {
      const result = await request('POST', '/api/runner/mcp-approvals', {
        serverId: input.serverId,
        serverName: input.serverName,
        toolName: input.toolName,
        args: input.args,
        argsHash: input.argsHash,
      });
      if (!result.approval) {
        throw new UpstreamError('MCP approval API returned no approval record.');
      }
      return result.approval;
    },
    async wait(id, timeoutMs) {
      const result = await request(
        'GET',
        `/api/runner/mcp-approvals/${encodeURIComponent(id)}/wait?timeoutMs=${Math.round(timeoutMs)}`,
      );
      return result.approval ?? null;
    },
    async outcome(id, outcome) {
      await request('POST', `/api/runner/mcp-approvals/${encodeURIComponent(id)}/outcome`, {
        outcome,
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Harness-facing proxy server
// ---------------------------------------------------------------------------

export interface McpApprovalProxyOptions {
  config: McpApprovalProxyConfig;
  /** Injectable upstream client factory (tests). */
  createUpstream?: (spec: McpApprovalProxyUpstreamSpec) => UpstreamMcpClient;
  /** Injectable approval API client (tests). */
  approvalApi?: McpApprovalApiClient;
  fetchImpl?: typeof fetch;
}

interface HarnessJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface HarnessJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function toolErrorResult(message: string): { content: { type: 'text'; text: string }[]; isError: true } {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

/**
 * Stdio MCP server presented to the harness. Mirrors the upstream tool
 * catalog (minus `deny`-listed tools) and enforces the approval gate on
 * every gated `tools/call` before forwarding it upstream.
 */
export class McpApprovalProxy {
  private readonly config: McpApprovalProxyConfig;
  private readonly upstream: UpstreamMcpClient;
  private readonly approvalApi: McpApprovalApiClient | null;
  private upstreamInitialized = false;
  private closing = false;

  constructor(options: McpApprovalProxyOptions) {
    this.config = options.config;
    this.upstream =
      options.createUpstream?.(options.config.upstream) ??
      createUpstreamMcpClient(options.config.upstream, options.fetchImpl);
    this.approvalApi =
      options.approvalApi ??
      (options.config.apiBaseUrl && options.config.turnToken
        ? createMcpApprovalApiClient(options.config.apiBaseUrl, options.config.turnToken, options.fetchImpl)
        : null);
  }

  /** The proxy server name presented to the harness in `initialize`. */
  get serverName(): string {
    return this.config.serverName;
  }

  private async ensureUpstream(): Promise<UpstreamMcpClient> {
    if (!this.upstreamInitialized) {
      await this.upstream.initialize();
      this.upstreamInitialized = true;
    }
    return this.upstream;
  }

  async handleRequest(req: HarnessJsonRpcRequest): Promise<HarnessJsonRpcResponse | null> {
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
      return null;
    }

    if (req.method === 'initialize') {
      const response: HarnessJsonRpcResponse = {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: APPROVAL_PROXY_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: this.config.serverName, version: '3.0.0' },
        },
      };
      return hasId ? response : null;
    }

    if (req.method === 'ping') {
      return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
    }

    if (req.method === 'tools/list') {
      try {
        const client = await this.ensureUpstream();
        const tools = await client.listTools();
        // `deny`-listed tools are hidden from the catalog entirely; gated
        // tools stay visible and are paused at call time.
        const visible = tools.filter((tool) => {
          const explicit = this.config.toolPolicies.find((entry) => entry.name === tool.name);
          return explicit?.policy !== 'deny';
        });
        return hasId
          ? { jsonrpc: '2.0', id, result: { tools: visible.map(stripUnknownToolFields) } }
          : null;
      } catch (err) {
        return hasId
          ? {
              jsonrpc: '2.0',
              id,
              error: {
                code: -32000,
                message: `Failed to list upstream MCP tools: ${err instanceof Error ? err.message : String(err)}`,
              },
            }
          : null;
      }
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const name = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      const result = await this.callTool(name, args);
      return hasId ? { jsonrpc: '2.0', id, result } : null;
    }

    if (!hasId) {
      return null;
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  /**
   * Enforces the approval policy for one tool call and, when approved (or
   * ungated), forwards it upstream. Never throws: failures surface as MCP
   * tool-result errors so the harness loop continues.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<UpstreamToolResult> {
    if (!name) {
      return toolErrorResult('tools/call requires a tool name.');
    }
    const policy = resolveMcpToolPolicy(this.config.approvalMode, this.config.toolPolicies, name);

    if (this.closing) {
      return toolErrorResult('MCP approval proxy is shutting down.');
    }

    // Explicit deny: hidden + blocked.
    const explicitDeny = this.config.toolPolicies.find(
      (entry) => entry.name === name && entry.policy === 'deny',
    );
    if (explicitDeny) {
      return toolErrorResult(
        `Tool "${name}" on MCP server "${this.config.serverName}" is blocked by policy (deny).`,
      );
    }

    // Plan Mode: strictly read-only. Reads auto-run; everything else is
    // blocked with guidance (no approval cards are raised in Plan Mode).
    if (this.config.planMode) {
      if (policy === 'read' && this.config.allowInPlanMode) {
        return this.forwardUpstreamCall(name, args);
      }
      return toolErrorResult(
        `Plan Mode is read-only. Tool "${name}" on MCP server "${this.config.serverName}" requires a write-capable turn. Ask the user to switch the session to Autopilot mode to run it.`,
      );
    }

    // Ungated (read policy or approvalMode off): forward directly.
    if (policy === null || policy === 'read') {
      return this.forwardUpstreamCall(name, args);
    }

    // Gated: require an approval decision.
    return this.runGatedCall(name, args);
  }

  private async forwardUpstreamCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<UpstreamToolResult> {
    try {
      const client = await this.ensureUpstream();
      return await client.callTool(name, args);
    } catch (err) {
      return toolErrorResult(
        `Upstream MCP server error for "${name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async runGatedCall(
    name: string,
    args: Record<string, unknown>,
  ): Promise<UpstreamToolResult> {
    if (!this.approvalApi) {
      // Fail closed: without server credentials the gate cannot be honored.
      return toolErrorResult(
        `MCP approval gate is unavailable for "${this.config.serverName}" (no scoped turn token), so gated tool "${name}" cannot run.`,
      );
    }

    const argsHash = computeProxyArgsHash(args);
    let record: ApprovalApiRecord;
    try {
      record = await this.approvalApi.create({
        serverId: this.config.serverId,
        serverName: this.config.serverName,
        toolName: name,
        args,
        argsHash,
      });
    } catch (err) {
      return toolErrorResult(
        `Failed to request MCP approval for "${name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    // Long-poll until the user decides or the request expires (fail closed).
    const expiresAtMs = Date.parse(record.expiresAt);
    const deadline = Number.isFinite(expiresAtMs)
      ? expiresAtMs + APPROVAL_EXPIRY_GRACE_MS
      : Date.now() + APPROVAL_WAIT_POLL_MS;
    let status = record.status;
    let consecutiveFailures = 0;
    while (status === 'pending') {
      // Deadline check runs BEFORE every poll (not just after failures) so a
      // server that keeps answering `pending` can never hold the loop open
      // past the approval window.
      if (Date.now() >= deadline) {
        status = 'expired';
        break;
      }
      const remaining = Math.max(1_000, deadline - Date.now());
      const pollMs = Math.min(APPROVAL_WAIT_POLL_MS, remaining);
      try {
        const next = await this.approvalApi.wait(record.id, pollMs);
        consecutiveFailures = 0;
        if (!next) {
          status = 'cancelled';
          break;
        }
        status = next.status;
        record = next;
      } catch {
        // Transient poll failure (401/5xx/unreachable): back off exponentially
        // instead of tight-looping the API until the deadline, then fail
        // closed if the window has run out.
        if (Date.now() >= deadline) {
          status = 'expired';
          break;
        }
        consecutiveFailures += 1;
        const backoffMs = Math.min(
          APPROVAL_POLL_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1),
          APPROVAL_POLL_BACKOFF_MAX_MS,
        );
        const remainingAfterFailure = deadline - Date.now();
        await sleep(Math.min(backoffMs, Math.max(0, remainingAfterFailure)));
      }
    }

    if (status !== 'approved') {
      const reason = record.reason ? ` Reason: ${record.reason}` : '';
      if (status === 'denied') {
        return toolErrorResult(`Denied by user: MCP tool "${name}" on "${this.config.serverName}".${reason}`);
      }
      return toolErrorResult(
        `MCP approval for "${name}" on "${this.config.serverName}" ${status} (no decision within the approval window).${reason} Do not retry unless the user asks.`,
      );
    }

    // Fail-closed argument-hash binding: only forward when the server's
    // approved record hashes the exact arguments we are about to send.
    if (record.argsHash !== argsHash) {
      return toolErrorResult(
        `MCP approval for "${name}" was bound to different arguments (hash mismatch); the call was not executed.`,
      );
    }

    let result: UpstreamToolResult;
    try {
      const client = await this.ensureUpstream();
      result = await client.callTool(name, args);
      const outcome = result.isError ? 'tool_error' : 'ok';
      await this.approvalApi.outcome(record.id, outcome).catch(() => undefined);
      return result;
    } catch (err) {
      await this.approvalApi.outcome(record.id, 'upstream_error').catch(() => undefined);
      return toolErrorResult(
        `Upstream MCP server error for "${name}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.upstream.close().catch(() => undefined);
  }
}

/** Keeps only the standard MCP tool descriptor fields for the harness. */
function stripUnknownToolFields(tool: UpstreamToolDefinition): Record<string, unknown> {
  const out: Record<string, unknown> = { name: tool.name };
  if (typeof tool.description === 'string') out.description = tool.description;
  if (tool.inputSchema && typeof tool.inputSchema === 'object') out.inputSchema = tool.inputSchema;
  // Preserve annotations/outputSchema when present (pass-through of known keys).
  for (const key of ['annotations', 'outputSchema', 'title'] as const) {
    if (tool[key] !== undefined) out[key] = tool[key];
  }
  return out;
}

export interface RunMcpApprovalProxyStdioOptions extends McpApprovalProxyOptions {
  stdin?: Readable;
  stdout?: Writable;
}

/**
 * Runs the MCP approval proxy over stdio until stdin closes. One proxy
 * process serves one upstream server per turn.
 */
export async function runMcpApprovalProxyStdio(options: RunMcpApprovalProxyStdioOptions): Promise<void> {
  const proxy = new McpApprovalProxy(options);
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;

  let buffer = '';
  let processing = Promise.resolve();

  const handleLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: HarnessJsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as HarnessJsonRpcRequest;
    } catch {
      const errRes: HarnessJsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      };
      stdout.write(`${JSON.stringify(errRes)}\n`);
      return;
    }
    try {
      const res = await proxy.handleRequest(parsed);
      if (res) {
        stdout.write(`${JSON.stringify(res)}\n`);
      }
    } catch (err) {
      const errRes: HarnessJsonRpcResponse = {
        jsonrpc: '2.0',
        id: parsed.id ?? null,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
      stdout.write(`${JSON.stringify(errRes)}\n`);
    }
  };

  await new Promise<void>((resolve) => {
    stdin.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        processing = processing.then(() => handleLine(line));
      }
    });

    stdin.once('end', () => {
      if (buffer.trim()) {
        const tail = buffer;
        buffer = '';
        processing = processing.then(() => handleLine(tail));
      }
      void processing
        .finally(async () => {
          await proxy.close().catch(() => undefined);
          resolve();
        });
    });

    stdin.resume();
  });
}