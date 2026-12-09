import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createMemoryApiClient,
  MEMORY_MCP_TOOLS,
  MemoryMcpServer,
  parseMemoryMcpCliArgs,
  runMemoryMcpServerStdio,
  type MemoryJsonRpcRequest,
} from './index.js';

interface MockCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

function createMockFetch(response: {
  status?: number;
  payload?: unknown;
}): { fetchImpl: typeof fetch; calls: MockCall[] } {
  const calls: MockCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    const rawHeaders = init?.headers as Record<string, string> | undefined;
    if (rawHeaders) {
      for (const [k, v] of Object.entries(rawHeaders)) headers[k] = String(v);
    }
    calls.push({
      url,
      method: init?.method ?? 'GET',
      headers,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return new Response(JSON.stringify(response.payload ?? {}), {
      status: response.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe('agentmesh-memory MCP server', () => {
  it('exposes the five memory tools', () => {
    expect(MEMORY_MCP_TOOLS.map((t) => t.name)).toEqual([
      'memory_search',
      'memory_get',
      'memory_save',
      'memory_update',
      'memory_delete',
    ]);
  });

  it('completes the MCP initialize handshake and lists tools', async () => {
    const { fetchImpl } = createMockFetch({ payload: {} });
    const server = new MemoryMcpServer({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      fetchImpl,
    });

    const init = await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    });
    expect(init?.result).toMatchObject({
      protocolVersion: '2024-11-05',
      serverInfo: { name: 'agentmesh-memory' },
    });

    const tools = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect((tools?.result as { tools: unknown[] }).tools).toHaveLength(5);

    const notification = await server.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(notification).toBeNull();
  });

  it('calls the memory API with bearer auth and proper payloads', async () => {
    const { fetchImpl, calls } = createMockFetch({
      payload: {
        memory: {
          id: 'mem-1',
          scope: 'project',
          projectId: 'proj-1',
          title: 'Saved',
          content: 'content',
          category: 'fact',
          tags: ['x'],
          pinned: false,
          source: 'agent',
          sourceSessionId: 'sess-1',
          createdAt: '2026-12-08T00:00:00.000Z',
          updatedAt: '2026-12-08T00:00:00.000Z',
        },
      },
    });
    const server = new MemoryMcpServer({
      apiBaseUrl: 'http://server.local:5000/',
      turnToken: 'turn-tok',
      fetchImpl,
      projectId: 'proj-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
    });

    const res = await server.handleRequest({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'memory_save',
        arguments: {
          title: 'Saved convention',
          content: 'Run typecheck first.',
          scope: 'project',
          category: 'convention',
          tags: 'quality, tests',
        },
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://server.local:5000/api/runner/memories');
    expect(calls[0]!.method).toBe('POST');
    expect(calls[0]!.headers.Authorization).toBe('Bearer turn-tok');
    expect(calls[0]!.body).toEqual({
      title: 'Saved convention',
      content: 'Run typecheck first.',
      scope: 'project',
      category: 'convention',
      tags: ['quality', 'tests'],
    });

    const result = res?.result as { content: Array<{ text: string }> };
    const parsed = JSON.parse(result.content[0]!.text);
    expect(parsed.saved).toBe(true);
    expect(parsed.id).toBe('mem-1');

    expect(server.getSessionInfo()).toEqual({
      projectId: 'proj-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
    });
  });

  it('builds search query params and surfaces guardrail errors', async () => {
    const { fetchImpl, calls } = createMockFetch({
      status: 403,
      payload: {
        error: 'forbidden',
        message: 'Pinned memories are protected from model deletion.',
      },
    });
    const server = new MemoryMcpServer({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      fetchImpl,
    });

    await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'memory_search',
        arguments: { query: 'helm deploy', scope: 'project', tags: 'prod', limit: 5 },
      },
    });
    expect(calls[0]!.url).toBe(
      'http://server.local:5000/api/runner/memories/search?q=helm+deploy&scope=project&tags=prod&limit=5',
    );

    const del = await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'memory_delete', arguments: { id: 'mem-9' } },
    });
    const toolResult = del?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(toolResult.isError).toBe(true);
    const payload = JSON.parse(toolResult.content[0]!.text);
    expect(payload.errorCode).toBe('forbidden');
    expect(payload.message).toMatch(/pinned/i);
  });

  it('validates required tool arguments', async () => {
    const { fetchImpl, calls } = createMockFetch({ payload: {} });
    const server = new MemoryMcpServer({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      fetchImpl,
    });

    const res = await server.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'memory_get', arguments: {} },
    });
    const toolResult = res?.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(toolResult.isError).toBe(true);
    expect(calls).toHaveLength(0);

    const unknown = await server.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'memory_nope', arguments: {} },
    });
    const unknownResult = unknown?.result as { isError?: boolean };
    expect(unknownResult.isError).toBe(true);
  });

  it('parses CLI args from env and flags, and requires api url + token', () => {
    const fromEnv = parseMemoryMcpCliArgs([], {
      AGENTMESH_MEMORY_API_URL: 'http://env-server:5000',
      AGENTMESH_MEMORY_TURN_TOKEN: 'env-tok',
      AGENTMESH_MEMORY_PROJECT_ID: 'proj-env',
      AGENTMESH_MEMORY_SESSION_ID: 'sess-env',
      AGENTMESH_MEMORY_TURN_ID: 'turn-env',
    });
    expect(fromEnv).toEqual({
      apiBaseUrl: 'http://env-server:5000',
      turnToken: 'env-tok',
      projectId: 'proj-env',
      sessionId: 'sess-env',
      turnId: 'turn-env',
    });

    const fromFlags = parseMemoryMcpCliArgs(
      ['--api-url=http://flag-server:5000', '--token', 'flag-tok', '--project-id', 'proj-flag'],
      {},
    );
    expect(fromFlags.apiBaseUrl).toBe('http://flag-server:5000');
    expect(fromFlags.turnToken).toBe('flag-tok');
    expect(fromFlags.projectId).toBe('proj-flag');

    expect(() => parseMemoryMcpCliArgs([], {})).toThrow(/AGENTMESH_MEMORY_API_URL/);
    expect(() =>
      parseMemoryMcpCliArgs(['--api-url=http://x'], { AGENTMESH_MEMORY_API_URL: '' }),
    ).toThrow(/AGENTMESH_MEMORY_TURN_TOKEN/);
  });

  it('runs the stdio JSON-RPC loop until stdin closes', async () => {
    const { fetchImpl, calls } = createMockFetch({
      payload: { memories: [{ id: 'mem-1', title: 'Hit' }], total: 1 },
    });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const chunks: string[] = [];
    stdout.on('data', (chunk) => chunks.push(String(chunk)));

    const runPromise = runMemoryMcpServerStdio({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      fetchImpl,
      stdin,
      stdout,
    });

    const requests: MemoryJsonRpcRequest[] = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'memory_search', arguments: { query: 'hit' } },
      },
    ];
    stdin.write(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`);
    stdin.end();
    await runPromise;

    const lines = chunks.join('').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0].result.serverInfo.name).toBe('agentmesh-memory');
    expect(calls[0]!.url).toBe('http://server.local:5000/api/runner/memories/search?q=hit');
  });

  it('creates an API client that throws typed errors on non-2xx', async () => {
    const { fetchImpl } = createMockFetch({
      status: 401,
      payload: { error: 'unauthorized', message: 'Invalid or expired memory turn token.' },
    });
    const client = createMemoryApiClient({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'bad',
      fetchImpl,
    });
    await expect(client.request('GET', '/api/runner/memories/search')).rejects.toMatchObject({
      name: 'MemoryMcpError',
    });
  });

  it('defensively strips trailing /ws/runner (and query/hash) from apiBaseUrl', async () => {
    const { fetchImpl, calls } = createMockFetch({
      payload: { memories: [], total: 0 },
    });
    const client = createMemoryApiClient({
      apiBaseUrl: 'https://mesh.example.com/subpath/ws/runner/?token=leak#x',
      turnToken: 'tok',
      fetchImpl,
    });
    await client.request('GET', '/api/runner/memories/search?q=test');
    expect(calls[0]!.url).toBe('https://mesh.example.com/subpath/api/runner/memories/search?q=test');

    const rootClient = createMemoryApiClient({
      apiBaseUrl: 'http://server.local:5000/ws/runner',
      turnToken: 'tok',
      fetchImpl,
    });
    await rootClient.request('GET', '/api/runner/memories/search?q=root');
    expect(calls[1]!.url).toBe('http://server.local:5000/api/runner/memories/search?q=root');
  });
});