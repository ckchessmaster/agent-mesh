import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  ARTIFACTS_MCP_SERVER_NAME,
  ArtifactsMcpServer,
  listArtifactsMcpTools,
  parseArtifactsMcpCliArgs,
  runArtifactsMcpServerStdio,
  type ArtifactsJsonRpcRequest,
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

function toolNames(tools: { name: string }[]): string[] {
  return tools.map((t) => t.name);
}

describe('agentmesh-artifacts MCP server', () => {
  it('exposes only session tools when the session has no project', async () => {
    const server = new ArtifactsMcpServer({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      projectId: null,
    });
    const res = await server.handleRequest({ id: 1, method: 'tools/list' });
    expect(toolNames((res!.result as { tools: { name: string }[] }).tools)).toEqual([
      'session_artifact_upload',
      'session_artifact_list',
      'session_artifact_get',
    ]);
  });

  it('adds project tools when the session has a project', () => {
    expect(toolNames(listArtifactsMcpTools(true))).toEqual([
      'session_artifact_upload',
      'session_artifact_list',
      'session_artifact_get',
      'project_artifact_upload',
      'project_artifact_list',
      'project_artifact_get',
    ]);
    expect(toolNames(listArtifactsMcpTools(false))).toHaveLength(3);
  });

  it('completes the MCP initialize handshake', async () => {
    const { fetchImpl } = createMockFetch({ payload: {} });
    const server = new ArtifactsMcpServer({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      fetchImpl,
    });
    const res = await server.handleRequest({ id: 'abc', method: 'initialize' });
    expect(res!.result).toMatchObject({
      capabilities: { tools: {} },
      serverInfo: { name: ARTIFACTS_MCP_SERVER_NAME },
    });
  });

  it('routes each tool to the expected API path with the bearer turn token', async () => {
    const { fetchImpl, calls } = createMockFetch({
      payload: { artifact: { id: 'a1', name: 'x.md', version: 1 } },
    });
    const server = new ArtifactsMcpServer({
      apiBaseUrl: 'http://server.local:5000/',
      turnToken: 'tok-123',
      projectId: 'proj-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      fetchImpl,
    });

    const authHeader = (call: MockCall) =>
      call.headers.authorization ?? call.headers.Authorization;

    await server.handleRequest({
      id: 1,
      method: 'tools/call',
      params: {
        name: 'session_artifact_upload',
        arguments: { name: 'x.md', content: '# Hi', kind: 'custom', contentType: 'text/markdown' },
      },
    });
    expect(calls[0]!.url).toBe('http://server.local:5000/api/runner/artifacts/session');
    expect(calls[0]!.method).toBe('POST');
    expect(authHeader(calls[0]!)).toBe('Bearer tok-123');
    expect(calls[0]!.body).toEqual({
      name: 'x.md',
      content: '# Hi',
      kind: 'custom',
      contentType: 'text/markdown',
    });

    await server.handleRequest({
      id: 2,
      method: 'tools/call',
      params: { name: 'session_artifact_list', arguments: {} },
    });
    expect(calls[1]!.url).toBe('http://server.local:5000/api/runner/artifacts/session');
    expect(calls[1]!.method).toBe('GET');

    await server.handleRequest({
      id: 3,
      method: 'tools/call',
      params: { name: 'session_artifact_list', arguments: { includeContent: false } },
    });
    expect(calls[2]!.url).toBe('http://server.local:5000/api/runner/artifacts/session?includeContent=false');

    await server.handleRequest({
      id: 4,
      method: 'tools/call',
      params: { name: 'session_artifact_get', arguments: { name: 'x.md' } },
    });
    expect(calls[3]!.url).toBe('http://server.local:5000/api/runner/artifacts/session/lookup?name=x.md');

    await server.handleRequest({
      id: 5,
      method: 'tools/call',
      params: {
        name: 'project_artifact_upload',
        arguments: { name: 'spec.md', content: '# Spec' },
      },
    });
    expect(calls[4]!.url).toBe('http://server.local:5000/api/runner/artifacts/project');
    expect(calls[4]!.method).toBe('POST');

    await server.handleRequest({
      id: 6,
      method: 'tools/call',
      params: { name: 'project_artifact_list', arguments: {} },
    });
    expect(calls[5]!.url).toBe('http://server.local:5000/api/runner/artifacts/project');

    await server.handleRequest({
      id: 7,
      method: 'tools/call',
      params: { name: 'project_artifact_get', arguments: { artifactId: 'a1' } },
    });
    expect(calls[6]!.url).toBe('http://server.local:5000/api/runner/artifacts/project/lookup?artifactId=a1');
  });

  it('returns isError tool results for API failures without throwing', async () => {
    const { fetchImpl } = createMockFetch({
      status: 403,
      payload: { error: 'no_project', message: 'This session is not attached to a project.' },
    });
    const server = new ArtifactsMcpServer({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      fetchImpl,
    });
    const res = await server.handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'session_artifact_list', arguments: {} },
    });
    const result = res!.result as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ error: 'no_project' });
  });

  it('returns clear tool errors for missing args and project-less sessions', async () => {
    const { fetchImpl, calls } = createMockFetch({ payload: {} });
    const server = new ArtifactsMcpServer({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      projectId: null,
      fetchImpl,
    });

    const missingArgs = await server.handleRequest({
      id: 1,
      method: 'tools/call',
      params: { name: 'session_artifact_upload', arguments: {} },
    });
    expect((missingArgs!.result as { isError?: boolean }).isError).toBe(true);

    const noKey = await server.handleRequest({
      id: 2,
      method: 'tools/call',
      params: { name: 'session_artifact_get', arguments: {} },
    });
    expect((noKey!.result as { isError?: boolean }).isError).toBe(true);

    const noProject = await server.handleRequest({
      id: 3,
      method: 'tools/call',
      params: { name: 'project_artifact_list', arguments: {} },
    });
    expect((noProject!.result as { isError?: boolean }).isError).toBe(true);
    expect(
      JSON.parse((noProject!.result as { content: { text: string }[] }).content[0]!.text).error,
    ).toMatch(/not attached to a project/i);
    expect(calls).toHaveLength(0);

    const unknown = await server.handleRequest({
      id: 4,
      method: 'tools/call',
      params: { name: 'nope', arguments: {} },
    });
    expect((unknown!.result as { isError?: boolean }).isError).toBe(true);
  });

  it('parses CLI args with env fallbacks', () => {
    const fromEnv = parseArtifactsMcpCliArgs([], {
      AGENTMESH_ARTIFACT_API_URL: 'http://env.local:5000',
      AGENTMESH_ARTIFACT_TURN_TOKEN: 'env-tok',
      AGENTMESH_ARTIFACT_PROJECT_ID: 'proj-env',
      AGENTMESH_ARTIFACT_SESSION_ID: 'sess-env',
      AGENTMESH_ARTIFACT_TURN_ID: 'turn-env',
    });
    expect(fromEnv).toEqual({
      apiBaseUrl: 'http://env.local:5000',
      turnToken: 'env-tok',
      projectId: 'proj-env',
      sessionId: 'sess-env',
      turnId: 'turn-env',
      planMode: false,
    });

    const fromArgs = parseArtifactsMcpCliArgs(
      [
        '--api-url',
        'http://arg.local:5000',
        '--token',
        'arg-tok',
        '--project-id',
        'proj-arg',
        '--session-id',
        'sess-arg',
        '--turn-id',
        'turn-arg',
      ],
      fromEnv,
    );
    expect(fromArgs).toEqual({
      apiBaseUrl: 'http://arg.local:5000',
      turnToken: 'arg-tok',
      projectId: 'proj-arg',
      sessionId: 'sess-arg',
      turnId: 'turn-arg',
      planMode: false,
    });

    const emptyProject = parseArtifactsMcpCliArgs(['--project-id', '  '], {});
    expect(emptyProject.projectId).toBeNull();
    expect(emptyProject.planMode).toBe(false);

    expect(
      parseArtifactsMcpCliArgs([], { AGENTMESH_ARTIFACT_PLAN_MODE: '1' }).planMode,
    ).toBe(true);
    expect(
      parseArtifactsMcpCliArgs([], { AGENTMESH_ARTIFACT_PLAN_MODE: 'true' }).planMode,
    ).toBe(true);
    expect(parseArtifactsMcpCliArgs(['--plan-mode'], {}).planMode).toBe(true);
  });

  it('hides and blocks project_artifact_upload in read-only Plan Mode', async () => {
    const { fetchImpl, calls } = createMockFetch({ payload: {} });
    const server = new ArtifactsMcpServer({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      projectId: 'proj-1',
      planMode: true,
      fetchImpl,
    });

    const listRes = await server.handleRequest({ id: 1, method: 'tools/list' });
    expect(toolNames((listRes!.result as { tools: { name: string }[] }).tools)).toEqual([
      'session_artifact_upload',
      'session_artifact_list',
      'session_artifact_get',
      'project_artifact_list',
      'project_artifact_get',
    ]);

    const blocked = await server.handleRequest({
      id: 2,
      method: 'tools/call',
      params: {
        name: 'project_artifact_upload',
        arguments: { name: 'spec.md', content: '# Nope' },
      },
    });
    expect((blocked!.result as { isError?: boolean }).isError).toBe(true);
    expect(
      JSON.parse((blocked!.result as { content: { text: string }[] }).content[0]!.text).error,
    ).toMatch(/Plan Mode is read-only/i);
    expect(calls).toHaveLength(0);
  });

  it('serves stdio JSON-RPC lines end to end without poisoning on malformed values', async () => {
    const { fetchImpl } = createMockFetch({
      payload: { artifacts: [], total: 0 },
    });
    const stdin = new PassThrough();
    const chunks: string[] = [];
    const stdout = new PassThrough();
    stdout.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    const run = runArtifactsMcpServerStdio({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      fetchImpl,
      stdin,
      stdout,
    });

    stdin.write(`${JSON.stringify({ id: 1, method: 'initialize' })}\n`);
    stdin.write('not json\n');
    stdin.write('null\n');
    stdin.write('123\n');
    stdin.write('"hello"\n');
    stdin.write('[]\n');
    stdin.write(`${JSON.stringify({ id: 9 })}\n`);
    stdin.write(
      `${JSON.stringify({
        id: 2,
        method: 'tools/call',
        params: { name: 'session_artifact_list', arguments: {} },
      })}\n`,
    );
    stdin.end();
    await run;

    const lines = chunks.join('').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines).toHaveLength(8);
    expect(lines[0].result.serverInfo.name).toBe(ARTIFACTS_MCP_SERVER_NAME);
    expect(lines[1].error.code).toBe(-32700);
    expect(lines[2].error.code).toBe(-32600);
    expect(lines[3].error.code).toBe(-32600);
    expect(lines[4].error.code).toBe(-32600);
    expect(lines[5].error.code).toBe(-32600);
    expect(lines[6].id).toBe(9);
    expect(lines[6].error.code).toBe(-32600);
    expect(lines[7].id).toBe(2);
    expect(lines[7].result.content[0].text).toContain('artifacts');
  });

  it('keeps processing subsequent requests when stdout.write throws synchronously', async () => {
    const { fetchImpl } = createMockFetch({
      payload: { artifacts: [], total: 0 },
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const received: string[] = [];
    let failFirst = true;
    const origWrite = stdout.write.bind(stdout);
    stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      if (failFirst) {
        failFirst = false;
        throw new Error('simulated broken pipe');
      }
      received.push(String(chunk));
      return (origWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof stdout.write;

    const run = runArtifactsMcpServerStdio({
      apiBaseUrl: 'http://server.local:5000',
      turnToken: 'tok',
      fetchImpl,
      stdin,
      stdout,
    });

    stdin.write(`${JSON.stringify({ id: 1, method: 'ping' })}\n`);
    stdin.write(`${JSON.stringify({ id: 2, method: 'ping' })}\n`);
    stdin.end();
    await run;

    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]!).id).toBe(2);
  });
});