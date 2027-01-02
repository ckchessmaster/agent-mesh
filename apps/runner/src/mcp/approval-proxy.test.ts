import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { canonicalizeMcpArgsJson } from '@agentmesh/shared';
import {
  McpApprovalProxy,
  type ApprovalApiRecord,
  type McpApprovalApiClient,
  type McpApprovalProxyConfig,
  type UpstreamMcpClient,
  type UpstreamToolDefinition,
  type UpstreamToolResult,
  computeProxyArgsHash,
  createUpstreamMcpClient,
  parseMcpApprovalProxyCliArgs,
  parseMcpApprovalProxyConfig,
  safeStdioWrite,
} from './approval-proxy.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function baseConfig(overrides: Partial<McpApprovalProxyConfig> = {}): McpApprovalProxyConfig {
  return {
    version: 1,
    serverId: 'srv-1',
    serverName: 'github-mcp',
    approvalMode: 'gate_writes',
    toolPolicies: [],
    planMode: false,
    allowInPlanMode: false,
    upstream: { transport: 'stdio', command: 'npx', args: ['-y', 'fake-mcp'] },
    apiBaseUrl: 'https://mesh.example.com',
    turnToken: 'turn-token',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    ...overrides,
  };
}

class FakeUpstream implements UpstreamMcpClient {
  calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  tools: UpstreamToolDefinition[] = [
    { name: 'read_file', description: 'Read a file' },
    { name: 'write_file', description: 'Write a file' },
    { name: 'danger_tool', description: 'Dangerous' },
  ];
  initialized = false;
  closed = false;
  failNextCall = false;

  async initialize(): Promise<void> {
    this.initialized = true;
  }
  async listTools(): Promise<UpstreamToolDefinition[]> {
    return this.tools;
  }
  async callTool(name: string, args: Record<string, unknown>): Promise<UpstreamToolResult> {
    this.calls.push({ name, args });
    if (this.failNextCall) {
      throw new Error('upstream boom');
    }
    return { content: [{ type: 'text', text: `ok:${name}` }] };
  }
  async close(): Promise<void> {
    this.closed = true;
  }
}

class FakeApprovalApi implements McpApprovalApiClient {
  created: Array<{ toolName: string; argsHash: string; args: unknown }> = [];
  outcomes: Array<{ id: string; outcome: string }> = [];
  /** Scripted responses: one per create() call; last one repeats. */
  responses: ApprovalApiRecord[] = [];
  waitScript: Array<'approved' | 'denied' | 'expired' | 'pending-timeout'> = [];
  /** When > 0, wait() throws (simulating 401/5xx/unreachable) instead of resolving. */
  failWaits = 0;
  waitCalls = 0;

  private makeRecord(id: string, status: ApprovalApiRecord['status'], argsHash: string): ApprovalApiRecord {
    return {
      id,
      status,
      decision: status === 'approved' ? 'approve_once' : status === 'denied' ? 'deny' : null,
      reason: status === 'denied' ? 'too risky' : null,
      argsHash,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
    };
  }

  async create(input: {
    serverId: string;
    serverName: string;
    toolName: string;
    args: unknown;
    argsHash: string;
  }): Promise<ApprovalApiRecord> {
    this.created.push({ toolName: input.toolName, argsHash: input.argsHash, args: input.args });
    const scripted = this.responses.shift();
    if (scripted) return scripted;
    return this.makeRecord(`req-${this.created.length}`, 'pending', input.argsHash);
  }

  async wait(id: string): Promise<ApprovalApiRecord | null> {
    this.waitCalls += 1;
    if (this.failWaits > 0) {
      this.failWaits -= 1;
      throw new Error('approval API unreachable (503)');
    }
    const script = this.waitScript.shift() ?? 'pending-timeout';
    const argsHash =
      this.created.find((c) => c.toolName)?.argsHash ?? 'x'.repeat(64);
    if (script === 'pending-timeout') {
      // Simulate the proxy's deadline by returning the record as-is; the
      // proxy loop exits via its deadline check against expiresAt. Tests that
      // need expiry set expiresAt in the past through `responses`.
      return this.makeRecord(id, 'pending', argsHash);
    }
    return this.makeRecord(id, script, argsHash);
  }

  async outcome(id: string, outcome: 'ok' | 'tool_error' | 'upstream_error'): Promise<void> {
    this.outcomes.push({ id, outcome });
  }
}

function makeProxy(
  config: McpApprovalProxyConfig,
  upstream: FakeUpstream = new FakeUpstream(),
  approvalApi: FakeApprovalApi = new FakeApprovalApi(),
) {
  const proxy = new McpApprovalProxy({
    config,
    createUpstream: () => upstream,
    approvalApi,
  });
  return { proxy, upstream, approvalApi };
}

function expectToolError(result: UpstreamToolResult, pattern: RegExp): void {
  expect(result.isError).toBe(true);
  const text = JSON.stringify(result.content);
  expect(text).toMatch(pattern);
}

// ---------------------------------------------------------------------------
// CLI + config parsing
// ---------------------------------------------------------------------------

describe('parseMcpApprovalProxyCliArgs', () => {
  it('reads --config-file from argv', () => {
    expect(parseMcpApprovalProxyCliArgs(['--mcp-approval-proxy', '--config-file', '/tmp/c.json'])).toEqual({
      configFilePath: '/tmp/c.json',
    });
    expect(parseMcpApprovalProxyCliArgs(['--config-file=/tmp/eq.json'])).toEqual({
      configFilePath: '/tmp/eq.json',
    });
  });

  it('falls back to the env var and throws when absent', () => {
    expect(parseMcpApprovalProxyCliArgs([], { AGENTMESH_MCP_APPROVAL_CONFIG: '/tmp/env.json' })).toEqual({
      configFilePath: '/tmp/env.json',
    });
    expect(() => parseMcpApprovalProxyCliArgs([], {})).toThrow(/config-file/i);
  });
});

describe('parseMcpApprovalProxyConfig', () => {
  it('accepts a valid stdio config', () => {
    const config = parseMcpApprovalProxyConfig({
      version: 1,
      serverId: 'srv-1',
      serverName: 'gh',
      approvalMode: 'gate_writes',
      toolPolicies: [{ name: 'read_file', policy: 'read' }],
      planMode: false,
      allowInPlanMode: true,
      upstream: { transport: 'stdio', command: 'npx', args: ['a'], env: { K: 'v' } },
      apiBaseUrl: 'https://x',
      turnToken: 't',
      sessionId: 's',
      turnId: 't',
    });
    expect(config.upstream.command).toBe('npx');
    expect(config.toolPolicies).toEqual([{ name: 'read_file', policy: 'read' }]);
  });

  it('preserves standing `always` approvals and drops malformed entries', () => {
    const config = parseMcpApprovalProxyConfig({
      version: 1,
      serverId: 'srv-1',
      serverName: 'gh',
      approvalMode: 'gate_all',
      toolPolicies: [
        { name: 'deploy_prod', policy: 'always' },
        { name: '', policy: 'read' },
        { name: 'bogus', policy: 'sometimes' },
      ],
      upstream: { transport: 'stdio', command: 'npx' },
    });
    expect(config.toolPolicies).toEqual([{ name: 'deploy_prod', policy: 'always' }]);
  });

  it('rejects invalid modes, missing commands, and bad remotes', () => {
    expect(() =>
      parseMcpApprovalProxyConfig({
        serverId: 's',
        serverName: 'n',
        approvalMode: 'gate_everything',
        upstream: { transport: 'stdio', command: 'npx' },
      }),
    ).toThrow(/approvalMode/i);
    expect(() =>
      parseMcpApprovalProxyConfig({
        serverId: 's',
        serverName: 'n',
        approvalMode: 'off',
        upstream: { transport: 'stdio' },
      }),
    ).toThrow(/command/i);
    expect(() =>
      parseMcpApprovalProxyConfig({
        serverId: 's',
        serverName: 'n',
        approvalMode: 'off',
        upstream: { transport: 'http' },
      }),
    ).toThrow(/url/i);
  });
});

// ---------------------------------------------------------------------------
// Hash binding
// ---------------------------------------------------------------------------

describe('computeProxyArgsHash', () => {
  it('matches the server-side canonical hash (sorted keys, sha256 hex)', () => {
    const args = { b: 1, a: { d: [1, 2], c: 'x' } };
    const expected = createHash('sha256')
      .update(canonicalizeMcpArgsJson(args), 'utf8')
      .digest('hex');
    expect(computeProxyArgsHash(args)).toBe(expected);
    // Key order must not change the hash.
    expect(computeProxyArgsHash({ a: { c: 'x', d: [1, 2] }, b: 1 })).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// Gating behavior
// ---------------------------------------------------------------------------

describe('McpApprovalProxy gating', () => {
  it('forwards read-classified tools without approval', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(
      baseConfig({ toolPolicies: [{ name: 'read_file', policy: 'read' }] }),
    );
    const result = await proxy.callTool('read_file', { path: '/tmp/a' });
    expect(result.isError).toBeUndefined();
    expect(upstream.calls).toEqual([{ name: 'read_file', args: { path: '/tmp/a' } }]);
    expect(approvalApi.created).toHaveLength(0);
  });

  it('gates unclassified tools under gate_writes (fail closed)', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(baseConfig());
    // waitScript approves on the first poll.
    approvalApi.waitScript = ['approved'];
    const result = await proxy.callTool('write_file', { path: '/tmp/b' });
    expect(approvalApi.created).toHaveLength(1);
    expect(approvalApi.created[0]?.toolName).toBe('write_file');
    expect(result.isError).toBeUndefined();
    expect(upstream.calls).toHaveLength(1);
    expect(approvalApi.outcomes).toEqual([{ id: expect.any(String), outcome: 'ok' }]);
  });

  it('blocks deny-listed tools and never contacts upstream or the API', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(
      baseConfig({ toolPolicies: [{ name: 'danger_tool', policy: 'deny' }] }),
    );
    const result = await proxy.callTool('danger_tool', {});
    expectToolError(result, /blocked by policy/i);
    expect(upstream.calls).toHaveLength(0);
    expect(approvalApi.created).toHaveLength(0);
  });

  it('returns a denial tool result when the user denies', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(baseConfig());
    approvalApi.waitScript = ['denied'];
    const result = await proxy.callTool('write_file', {});
    expectToolError(result, /Denied by user/i);
    expectToolError(result, /too risky/i);
    expect(upstream.calls).toHaveLength(0);
    expect(approvalApi.outcomes).toHaveLength(0);
  });

  it('fails closed when the approval expires undecided', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(baseConfig());
    // Server says expired immediately.
    approvalApi.responses = [
      {
        id: 'req-expired',
        status: 'expired',
        decision: null,
        reason: null,
        argsHash: 'x'.repeat(64),
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
      },
    ];
    const result = await proxy.callTool('write_file', {});
    expectToolError(result, /expired/i);
    expect(upstream.calls).toHaveLength(0);
  });

  it('fails closed on args-hash mismatch (never forwards tampered args)', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(baseConfig());
    approvalApi.responses = [
      {
        id: 'req-mismatch',
        status: 'approved',
        decision: 'approve_once',
        reason: null,
        argsHash: 'f'.repeat(64), // different from the real args hash
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    ];
    const result = await proxy.callTool('write_file', { path: '/tmp/c' });
    expectToolError(result, /hash mismatch/i);
    expect(upstream.calls).toHaveLength(0);
  });

  it('fails closed when no turn credentials are staged', async () => {
    const upstream = new FakeUpstream();
    // No approvalApi injected + empty credentials => the proxy must build no
    // API client and deny gated calls outright.
    const proxy = new McpApprovalProxy({
      config: baseConfig({
        apiBaseUrl: '',
        turnToken: '',
        toolPolicies: [{ name: 'read_file', policy: 'read' }],
      }),
      createUpstream: () => upstream,
    });
    const result = await proxy.callTool('write_file', {});
    expectToolError(result, /approval gate is unavailable/i);
    expect(upstream.calls).toHaveLength(0);
    // Reads still work without credentials.
    const read = await proxy.callTool('read_file', { path: '/x' });
    expect(read.isError).toBeUndefined();
  });

  it('reports upstream failures as tool errors with an upstream_error outcome', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(baseConfig());
    approvalApi.responses = [
      {
        id: 'req-ok',
        status: 'approved',
        decision: 'approve_once',
        reason: null,
        argsHash: computeProxyArgsHash({ path: '/tmp/d' }),
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
    ];
    upstream.failNextCall = true;
    const result = await proxy.callTool('write_file', { path: '/tmp/d' });
    expectToolError(result, /upstream boom/i);
    expect(approvalApi.outcomes).toEqual([{ id: 'req-ok', outcome: 'upstream_error' }]);
  });

  it('gate_all requires approval even for read-classified tools', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(
      baseConfig({
        approvalMode: 'gate_all',
        toolPolicies: [{ name: 'read_file', policy: 'read' }],
      }),
    );
    approvalApi.waitScript = ['approved'];
    await proxy.callTool('read_file', { path: '/tmp/e' });
    expect(approvalApi.created).toHaveLength(1);
    expect(upstream.calls).toHaveLength(1);
  });

  it('Plan Mode auto-runs reads and blocks writes with Autopilot guidance', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(
      baseConfig({
        planMode: true,
        allowInPlanMode: true,
        toolPolicies: [{ name: 'read_file', policy: 'read' }],
      }),
    );
    const read = await proxy.callTool('read_file', { path: '/tmp/f' });
    expect(read.isError).toBeUndefined();

    const write = await proxy.callTool('write_file', {});
    expectToolError(write, /Plan Mode is read-only/i);
    expectToolError(write, /Autopilot/i);

    const unclassified = await proxy.callTool('unknown_tool', {});
    expectToolError(unclassified, /Plan Mode is read-only/i);

    expect(approvalApi.created).toHaveLength(0);
    expect(upstream.calls).toEqual([{ name: 'read_file', args: { path: '/tmp/f' } }]);
  });

  it('auto-runs `always`-approved tools under gate_all without an approval card', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(
      baseConfig({
        approvalMode: 'gate_all',
        toolPolicies: [{ name: 'deploy_prod', policy: 'always' }],
      }),
    );
    const result = await proxy.callTool('deploy_prod', { env: 'prod' });
    expect(result.isError).toBeUndefined();
    expect(upstream.calls).toEqual([{ name: 'deploy_prod', args: { env: 'prod' } }]);
    expect(approvalApi.created).toHaveLength(0);
  });

  it('blocks `always`-approved tools in Plan Mode (standing approvals never bypass read-only)', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(
      baseConfig({
        planMode: true,
        allowInPlanMode: true,
        approvalMode: 'gate_all',
        toolPolicies: [{ name: 'deploy_prod', policy: 'always' }],
      }),
    );
    const result = await proxy.callTool('deploy_prod', {});
    expectToolError(result, /Plan Mode is read-only/i);
    expect(upstream.calls).toHaveLength(0);
    expect(approvalApi.created).toHaveLength(0);
  });

  it('Plan Mode blocks everything when the server did not opt in', async () => {
    const { proxy, upstream } = makeProxy(
      baseConfig({ planMode: true, allowInPlanMode: false }),
    );
    const result = await proxy.callTool('read_file', {});
    expectToolError(result, /Plan Mode is read-only/i);
    expect(upstream.calls).toHaveLength(0);
  });

  it('hides deny-listed tools from tools/list', async () => {
    const { proxy } = makeProxy(
      baseConfig({ toolPolicies: [{ name: 'danger_tool', policy: 'deny' }] }),
    );
    const response = await proxy.handleRequest({
      id: 1,
      method: 'tools/list',
      params: {},
    });
    const tools = (response?.result as { tools: UpstreamToolDefinition[] }).tools;
    expect(tools.map((t) => t.name)).toEqual(['read_file', 'write_file']);
  });

  it('answers initialize and ping like a normal MCP server', async () => {
    const { proxy } = makeProxy(baseConfig());
    const init = await proxy.handleRequest({ id: 1, method: 'initialize', params: {} });
    expect((init?.result as { serverInfo: { name: string } }).serverInfo.name).toBe('github-mcp');
    const ping = await proxy.handleRequest({ id: 2, method: 'ping' });
    expect(ping?.result).toEqual({});
    const notification = await proxy.handleRequest({ method: 'notifications/initialized' });
    expect(notification).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Poll-loop resilience (backoff on wait() failures, deadline enforcement)
// ---------------------------------------------------------------------------

describe('runGatedCall poll loop', () => {
  it('backs off instead of tight-looping when wait() keeps failing', async () => {
    const { proxy, upstream, approvalApi } = makeProxy(baseConfig());
    // Every poll fails immediately (simulating 401/5xx/unreachable server).
    approvalApi.failWaits = 100;
    approvalApi.responses = [
      {
        id: 'req-flaky',
        status: 'pending',
        decision: null,
        reason: null,
        argsHash: 'x'.repeat(64),
        // Deadline lands ~1s out (expiresAt + 5s grace): a zero-backoff loop
        // would issue hundreds of polls in that window.
        expiresAt: new Date(Date.now() - 4_000).toISOString(),
      },
    ];
    const startedAt = Date.now();
    const result = await proxy.callTool('write_file', {});
    expectToolError(result, /expired/i);
    expect(approvalApi.waitCalls).toBeGreaterThan(0);
    // Exponential backoff (500ms base, clamped to remaining window) keeps the
    // retry count to a small handful within the ~1s deadline.
    expect(approvalApi.waitCalls).toBeLessThanOrEqual(6);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(500);
    expect(upstream.calls).toHaveLength(0);
  }, 15_000);

  it('expires without polling when the approval window already elapsed', async () => {
    const { proxy, approvalApi } = makeProxy(baseConfig());
    approvalApi.responses = [
      {
        id: 'req-past',
        status: 'pending',
        decision: null,
        reason: null,
        argsHash: 'x'.repeat(64),
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      },
    ];
    const result = await proxy.callTool('write_file', {});
    // The deadline check runs BEFORE the first poll, so an already-expired
    // window never touches the API.
    expect(approvalApi.waitCalls).toBe(0);
    expectToolError(result, /expired/i);
  });
});

// ---------------------------------------------------------------------------
// stdio stdin EPIPE guards
// ---------------------------------------------------------------------------

describe('safeStdioWrite', () => {
  it('refuses null/destroyed streams and contains synchronous write throws', () => {
    expect(safeStdioWrite(null, '{}\n')).toBe(false);
    expect(safeStdioWrite(undefined, '{}\n')).toBe(false);

    const destroyed = new PassThrough();
    destroyed.destroy();
    expect(safeStdioWrite(destroyed, '{}\n')).toBe(false);

    const throwing = new PassThrough();
    throwing.write = (() => {
      throw new Error('EPIPE');
    }) as unknown as typeof throwing.write;
    expect(safeStdioWrite(throwing, '{}\n')).toBe(false);

    const healthy = new PassThrough();
    expect(safeStdioWrite(healthy, '{"jsonrpc":"2.0"}\n')).toBe(true);
  });
});

describe('StdioUpstreamClient stdin error guard', () => {
  it('rejects cleanly (without crashing the process) when the upstream exits mid-write', async () => {
    // The child exits immediately. Depending on timing, the proxy either
    // observes a destroyed stdin, gets an async EPIPE 'error' event on stdin,
    // or sees the child exit — every path must settle the pending request
    // with an UpstreamError instead of an unhandled stream 'error' crash.
    const client = createUpstreamMcpClient({
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
    });
    await expect(client.initialize()).rejects.toThrow(/exited|stdin error|closed/i);
    await client.close().catch(() => undefined);
  });
});
describe('StreamableHttpUpstreamClient JSON-RPC request IDs', () => {
  it('sends strictly increasing, unique IDs across initialize, listTools, and callTool', async () => {
    const requestIds: (number | null)[] = [];
    const methods: string[] = [];

    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        id?: number | null;
        method?: string;
      };
      requestIds.push(body.id ?? null);
      methods.push(body.method ?? '');

      if (body.method === 'notifications/initialized') {
        return new Response(null, { status: 202 });
      }
      const result =
        body.method === 'tools/list'
          ? { tools: [{ name: 'list_hosts', description: 'List hosts' }] }
          : body.method === 'tools/call'
            ? { content: [{ type: 'text', text: 'ok' }] }
            : { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'upstream' } };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const client = createUpstreamMcpClient(
      {
        transport: 'http',
        url: 'https://mcp.example.test/mcp',
        headers: { authorization: 'Bearer upstream-key' },
      },
      fetchImpl,
    );

    await client.initialize();
    await client.listTools();
    await client.callTool('list_hosts', {});
    await client.callTool('list_hosts', {});

    // initialize -> notifications/initialized -> tools/list -> tools/call x2
    expect(methods).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/call',
      'tools/call',
    ]);
    const numericIds = requestIds.filter((id): id is number => id !== null);
    expect(numericIds).toEqual([1, 2, 3, 4]);
    expect(new Set(numericIds).size).toBe(numericIds.length);
    await client.close();
  });
});
