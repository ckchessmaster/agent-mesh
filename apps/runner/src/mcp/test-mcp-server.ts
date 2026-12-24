import type { McpServerToolInfo, TestMcpServerResult, TurnMcpServerSpec } from '@agentmesh/shared';
import { spawnInProcessGroup, killProcessTree } from '../process/kill-tree.js';
import type { ChildProcess } from 'node:child_process';

/**
 * On-demand MCP connection probe ("Test connection").
 *
 * Performs a bounded MCP handshake (`initialize` + `tools/list`) against a
 * resolved per-turn server spec using the real config (including decrypted
 * secrets, which are never logged or returned to the browser). Hand-rolled
 * JSON-RPC keeps the runner dependency-free, mirroring the built-in MCP
 * servers in this repo.
 */

export const MCP_TEST_PROTOCOL_VERSION = '2024-11-05';
export const DEFAULT_MCP_TEST_TIMEOUT_MS = 15_000;
export const MAX_MCP_TEST_TIMEOUT_MS = 120_000;

const MCP_CLIENT_INFO = { name: 'agentmesh-runner-mcp-test', version: '3.0.0' };

export interface TestMcpServerConnectionOptions {
  spec: TurnMcpServerSpec;
  /** Overall probe budget (clamped to [1s, MAX_MCP_TEST_TIMEOUT_MS]). */
  timeoutMs?: number;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof fetch;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

class McpTestError extends Error {}

class McpTestTimeoutError extends McpTestError {}

function isRemoteSpec(spec: TurnMcpServerSpec): boolean {
  return spec.transport !== 'stdio';
}

function parseTools(result: unknown): McpServerToolInfo[] {
  const tools = (result as { tools?: unknown } | null | undefined)?.tools;
  if (!Array.isArray(tools)) return [];
  const out: McpServerToolInfo[] = [];
  for (const tool of tools) {
    const t = tool as { name?: unknown; description?: unknown };
    if (typeof t?.name === 'string' && t.name) {
      out.push({
        name: t.name.slice(0, 200),
        description: typeof t.description === 'string' ? t.description.slice(0, 2000) : '',
      });
    }
    if (out.length >= 200) break;
  }
  return out;
}

function unwrapResult(response: JsonRpcResponse | undefined, serverName: string): unknown {
  if (!response) {
    throw new McpTestError(`MCP server returned no response for "${serverName}".`);
  }
  if (response.error) {
    throw new McpTestError(
      `MCP error ${response.error.code ?? -1}: ${response.error.message ?? 'unknown error'}`,
    );
  }
  return response.result;
}

/** Rejects when the abort signal fires (used to bound each await point). */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs: number): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new McpTestTimeoutError(`timed out after ${timeoutMs}ms`));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new McpTestTimeoutError(`timed out after ${timeoutMs}ms`));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
    }, timeoutMs + 1_000);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

// ---------------------------------------------------------------------------
// stdio transport
// ---------------------------------------------------------------------------

interface StdioSession {
  request: (id: number, method: string, params: Record<string, unknown>) => Promise<JsonRpcResponse>;
  notify: (method: string) => void;
  close: () => Promise<void>;
}

/**
 * Runner-process env vars that must never be inherited by probed MCP server
 * subprocesses (the user's explicit `spec.env` entries still win).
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
] as const;

async function openStdioSession(
  spec: TurnMcpServerSpec,
  signal: AbortSignal,
): Promise<StdioSession> {
  const command = spec.command?.trim();
  if (!command) {
    throw new McpTestError('stdio MCP server spec is missing a command.');
  }

  const inheritedEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of RUNNER_SECRET_ENV_KEYS) {
    delete inheritedEnv[key];
  }

  const child: ChildProcess = spawnInProcessGroup(command, spec.args ?? [], {
    env: { ...inheritedEnv, ...(spec.env ?? {}) } as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stderrTail = '';
  let stdoutBuffer = '';
  const pending = new Map<
    number,
    { resolve: (value: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();
  let closed = false;

  const settleAll = (err: Error) => {
    for (const waiter of pending.values()) {
      waiter.reject(err);
    }
    pending.clear();
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    settleAll(new McpTestError('MCP server session closed.'));
    try {
      child.stdin?.end();
    } catch {
      // ignore
    }
    await killProcessTree(child, { graceMs: 1_000 }).catch(() => undefined);
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    stdoutBuffer += chunk;
    let newlineIndex: number;
    while ((newlineIndex = stdoutBuffer.indexOf('\n')) !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (!line) continue;
      let message: JsonRpcResponse;
      try {
        message = JSON.parse(line) as JsonRpcResponse;
      } catch {
        continue; // Server logging to stdout; ignore non-JSON lines.
      }
      if (typeof message.id === 'number' && pending.has(message.id)) {
        const waiter = pending.get(message.id)!;
        pending.delete(message.id);
        waiter.resolve(message);
      }
    }
  });

  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-2000);
  });

  child.once('error', (err) => {
    settleAll(new McpTestError(`Failed to launch MCP server: ${err.message}`));
  });
  child.once('exit', () => {
    if (!closed) {
      closed = true;
      settleAll(
        new McpTestError(
          `MCP server process exited unexpectedly${stderrTail ? `: ${stderrTail.slice(-300)}` : ''}`,
        ),
      );
    }
  });

  const abortListener = () => {
    void close();
  };
  signal.addEventListener('abort', abortListener, { once: true });

  const request = (id: number, method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(new McpTestError('MCP server session is closed.'));
        return;
      }
      if (!child.stdin?.writable) {
        reject(new McpTestError('MCP server stdin is not writable.'));
        return;
      }
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  const notify = (method: string): void => {
    if (!child.stdin?.writable || closed) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  };

  return {
    request,
    notify,
    close: async () => {
      signal.removeEventListener('abort', abortListener);
      await close();
    },
  };
}

async function testStdioServer(
  spec: TurnMcpServerSpec,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<{ toolCount: number; tools: McpServerToolInfo[] }> {
  const session = await openStdioSession(spec, signal);
  try {
    const initResponse = await raceAbort(
      session.request(1, 'initialize', {
        protocolVersion: MCP_TEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      }),
      signal,
      timeoutMs,
    );
    unwrapResult(initResponse, spec.name);

    session.notify('notifications/initialized');

    const toolsResponse = await raceAbort(
      session.request(2, 'tools/list', {}),
      signal,
      timeoutMs,
    );
    const tools = parseTools(unwrapResult(toolsResponse, spec.name));
    return { toolCount: tools.length, tools };
  } finally {
    await session.close();
  }
}

// ---------------------------------------------------------------------------
// Remote transports (streamable HTTP + legacy SSE)
// ---------------------------------------------------------------------------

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
  // boundary points at the first separator char; CRLF separators are 4 bytes.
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

async function* iterateSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = findSseBoundary(buffer)) !== -1) {
        const { raw, next } = boundarySlice(buffer, boundary);
        buffer = buffer.slice(next);
        const message = parseSseEvent(raw);
        if (message) yield message;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

async function parseJsonRpcOverHttp(
  response: Response,
  expectedId: number,
  serverName: string,
): Promise<JsonRpcResponse | undefined> {
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  if (!response.ok) {
    throw new McpTestError(`MCP server returned HTTP ${response.status} ${response.statusText}`);
  }
  if (response.status === 202) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (contentType.includes('text/event-stream')) {
    if (!response.body) return undefined;
    for await (const message of iterateSse(response.body)) {
      let parsed: JsonRpcResponse;
      try {
        parsed = JSON.parse(message.data) as JsonRpcResponse;
      } catch {
        continue;
      }
      if (parsed.id === expectedId) {
        await response.body?.cancel().catch(() => undefined);
        return parsed;
      }
    }
    throw new McpTestError(`MCP server closed the stream before responding to "${serverName}".`);
  }
  const text = await response.text();
  if (!text.trim()) return undefined;
  let parsed: JsonRpcResponse;
  try {
    parsed = JSON.parse(text) as JsonRpcResponse;
  } catch {
    throw new McpTestError(`MCP server returned a non-JSON response (HTTP ${response.status}).`);
  }
  return parsed;
}

async function testStreamableHttpServer(
  spec: TurnMcpServerSpec,
  url: URL,
  signal: AbortSignal,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ toolCount: number; tools: McpServerToolInfo[] }> {
  const baseHeaders: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...(spec.headers ?? {}),
  };

  const post = async (body: JsonRpcRequest): Promise<Response> =>
    raceAbort(
      fetchImpl(url.toString(), {
        method: 'POST',
        headers: baseHeaders,
        body: JSON.stringify(body),
        signal,
      }),
      signal,
      timeoutMs,
    );

  const initResponse = await post({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: MCP_TEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: MCP_CLIENT_INFO,
    },
  });
  // Capture the session id (if any) for subsequent requests.
  const sessionId = initResponse.headers.get('mcp-session-id');
  const headersWithSession: Record<string, string> = sessionId
    ? { ...baseHeaders, 'mcp-session-id': sessionId }
    : baseHeaders;
  const postWithSession = async (body: JsonRpcRequest): Promise<Response> =>
    raceAbort(
      fetchImpl(url.toString(), {
        method: 'POST',
        headers: headersWithSession,
        body: JSON.stringify(body),
        signal,
      }),
      signal,
      timeoutMs,
    );

  const initParsed = await parseJsonRpcOverHttp(initResponse, 1, spec.name);
  unwrapResult(initParsed, spec.name);

  const notifyResponse = await postWithSession({
    jsonrpc: '2.0',
    method: 'notifications/initialized',
  });
  if (!notifyResponse.ok) {
    throw new McpTestError(
      `MCP server returned HTTP ${notifyResponse.status} for notifications/initialized.`,
    );
  }
  await notifyResponse.body?.cancel().catch(() => undefined);

  const toolsResponse = await postWithSession({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {},
  });
  const toolsParsed = await parseJsonRpcOverHttp(toolsResponse, 2, spec.name);
  const tools = parseTools(unwrapResult(toolsParsed, spec.name));
  return { toolCount: tools.length, tools };
}

async function testLegacySseServer(
  spec: TurnMcpServerSpec,
  url: URL,
  signal: AbortSignal,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ toolCount: number; tools: McpServerToolInfo[] }> {
  const sseResponse = await raceAbort(
    fetchImpl(url.toString(), {
      method: 'GET',
      headers: { accept: 'text/event-stream', ...(spec.headers ?? {}) },
      signal,
    }),
    signal,
    timeoutMs,
  );
  if (!sseResponse.ok) {
    throw new McpTestError(`MCP SSE endpoint returned HTTP ${sseResponse.status}.`);
  }
  if (!sseResponse.body) {
    throw new McpTestError('MCP SSE endpoint returned an empty body.');
  }

  const reader = sseResponse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let endpointUrl: URL | null = null;
  const endpointDeferred: { resolve?: () => void } = {};
  const endpointPromise = new Promise<void>((resolve) => {
    endpointDeferred.resolve = resolve;
  });
  const responseWaiters = new Map<
    number,
    { resolve: (value: JsonRpcResponse) => void; reject: (err: Error) => void }
  >();
  let streamFailure: Error | null = null;

  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary: number;
        while ((boundary = findSseBoundary(buffer)) !== -1) {
          const { raw, next } = boundarySlice(buffer, boundary);
          buffer = buffer.slice(next);
          const message = parseSseEvent(raw);
          if (!message) continue;
          if (message.event === 'endpoint' && !endpointUrl) {
            try {
              endpointUrl = new URL(message.data, url);
            } catch {
              streamFailure = new McpTestError('MCP SSE endpoint event contained an invalid URL.');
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
            if (typeof parsed.id === 'number' && responseWaiters.has(parsed.id)) {
              const waiter = responseWaiters.get(parsed.id)!;
              responseWaiters.delete(parsed.id);
              waiter.resolve(parsed);
            }
          }
        }
      }
    } catch (err) {
      if (!signal.aborted) {
        streamFailure = err instanceof Error ? err : new Error(String(err));
      }
    } finally {
      const failure =
        streamFailure ??
        (signal.aborted
          ? new McpTestTimeoutError(`timed out after ${timeoutMs}ms`)
          : new McpTestError('MCP SSE stream closed unexpectedly.'));
      for (const waiter of responseWaiters.values()) {
        waiter.reject(failure);
      }
      responseWaiters.clear();
      endpointDeferred.resolve?.();
    }
  })();

  const postToEndpoint = async (body: JsonRpcRequest): Promise<Response> => {
    if (!endpointUrl) {
      await raceAbort(endpointPromise, signal, timeoutMs);
    }
    if (streamFailure) throw streamFailure;
    if (!endpointUrl) {
      throw new McpTestError('MCP SSE stream did not provide a message endpoint.');
    }
    return raceAbort(
      fetchImpl(endpointUrl.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(spec.headers ?? {}) },
        body: JSON.stringify(body),
        signal,
      }),
      signal,
      timeoutMs,
    );
  };

  const sendAndWait = async (
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<JsonRpcResponse> => {
    // Register the waiter BEFORE posting: the SSE stream can deliver the
    // response while the POST response body is still being consumed.
    const responsePromise = new Promise<JsonRpcResponse>((resolve, reject) => {
      responseWaiters.set(id, { resolve, reject });
    });
    let response: Response;
    try {
      response = await postToEndpoint({ jsonrpc: '2.0', id, method, params });
    } catch (err) {
      responseWaiters.delete(id);
      throw err;
    }
    if (!response.ok && response.status !== 202) {
      responseWaiters.delete(id);
      throw new McpTestError(`MCP server returned HTTP ${response.status} for ${method}.`);
    }
    await response.body?.cancel().catch(() => undefined);
    try {
      return await raceAbort(responsePromise, signal, timeoutMs);
    } catch (err) {
      responseWaiters.delete(id);
      throw err;
    }
  };

  try {
    const initParsed = await sendAndWait(1, 'initialize', {
      protocolVersion: MCP_TEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: MCP_CLIENT_INFO,
    });
    unwrapResult(initParsed, spec.name);

    const notifyResponse = await postToEndpoint({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    if (!notifyResponse.ok && notifyResponse.status !== 202) {
      throw new McpTestError(
        `MCP server returned HTTP ${notifyResponse.status} for notifications/initialized.`,
      );
    }
    await notifyResponse.body?.cancel().catch(() => undefined);

    const toolsParsed = await sendAndWait(2, 'tools/list', {});
    const tools = parseTools(unwrapResult(toolsParsed, spec.name));
    return { toolCount: tools.length, tools };
  } finally {
    for (const waiter of responseWaiters.values()) {
      waiter.reject(new McpTestError('MCP connection test finished.'));
    }
    responseWaiters.clear();
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    await pump.catch(() => undefined);
  }
}

async function testRemoteServer(
  spec: TurnMcpServerSpec,
  url: URL,
  signal: AbortSignal,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<{ toolCount: number; tools: McpServerToolInfo[] }> {
  if (spec.transport === 'sse') {
    return testLegacySseServer(spec, url, signal, timeoutMs, fetchImpl);
  }
  return testStreamableHttpServer(spec, url, signal, timeoutMs, fetchImpl);
}

// ---------------------------------------------------------------------------
// Public entrypoint
// ---------------------------------------------------------------------------

export async function testMcpServerConnection(
  options: TestMcpServerConnectionOptions,
): Promise<TestMcpServerResult> {
  const { spec } = options;
  const timeoutMs = Math.min(
    Math.max(options.timeoutMs ?? DEFAULT_MCP_TEST_TIMEOUT_MS, 1_000),
    MAX_MCP_TEST_TIMEOUT_MS,
  );
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const finish = (result: Omit<TestMcpServerResult, 'latencyMs'>): TestMcpServerResult => {
    clearTimeout(timer);
    return { ...result, latencyMs: Date.now() - startedAt };
  };

  try {
    let outcome: { toolCount: number; tools: McpServerToolInfo[] };
    if (isRemoteSpec(spec)) {
      const rawUrl = spec.url?.trim();
      if (!rawUrl) {
        throw new McpTestError('Remote MCP server spec is missing a url.');
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        throw new McpTestError('MCP server url is not a valid absolute URL.');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new McpTestError('MCP server url must use http:// or https://.');
      }
      outcome = await testRemoteServer(
        spec,
        parsedUrl,
        controller.signal,
        timeoutMs,
        options.fetchImpl ?? fetch,
      );
    } else {
      outcome = await testStdioServer(spec, controller.signal, timeoutMs);
    }
    return finish({ ok: true, toolCount: outcome.toolCount, tools: outcome.tools, error: null });
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const isTimeout =
      err instanceof McpTestTimeoutError ||
      controller.signal.aborted ||
      /timed out/i.test(rawMessage) ||
      /abort/i.test(rawMessage);
    if (isTimeout) {
      return finish({
        ok: false,
        toolCount: 0,
        tools: [],
        error: `MCP connection test timed out after ${timeoutMs}ms`,
      });
    }
    // Never include env/header values in error output; messages above only
    // ever contain command paths, URLs, and HTTP status text.
    return finish({ ok: false, toolCount: 0, tools: [], error: rawMessage.slice(0, 500) });
  }
}