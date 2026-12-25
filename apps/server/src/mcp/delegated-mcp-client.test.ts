import { randomBytes } from 'node:crypto';
import {
  DelegatedAllowedToolSchema,
  MCP_KEY_PRESET_SCOPES,
  type McpKeyScope,
} from '@agentmesh/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  buildDelegatedToolName,
  buildServerPrefixMap,
  DelegatedMcpClient,
  DelegatedMcpError,
} from './delegated-mcp-client.js';
import {
  InMemoryMcpServerStore,
  McpServerConflictError,
} from './mcp-server-store.js';
import type { McpKeyDto } from '../security/mcp-key-store.js';

function makeKey(overrides: Partial<McpKeyDto> = {}): McpKeyDto {
  const now = new Date().toISOString();
  return {
    id: 'mkey_test',
    name: 'Test Key',
    keyPrefix: 'amm_test…',
    enabled: true,
    scopes: ['mcp:delegate'],
    allowedProjectIds: null,
    allowedDelegatedServerIds: [],
    delegatedToolAllowlist: null,
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeMasterKey(): Buffer {
  return randomBytes(32);
}

/** Minimal Streamable HTTP upstream stub: initialize + tools/list + tools/call. */
function makeUpstreamFetch(toolNames: string[]) {
  let sessionSeq = 0;
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string; method?: string };
    if (body.method === 'initialize') {
      sessionSeq += 1;
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }),
        {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'mcp-session-id': `sess-${sessionSeq}`,
          },
        },
      );
    }
    if (body.method === 'notifications/initialized') {
      return new Response('', { status: 202 });
    }
    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: toolNames.map((name) => ({
              name,
              description: `desc ${name}`,
              inputSchema: { type: 'object' },
            })),
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (body.method === 'tools/call') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { content: [{ type: 'text', text: 'ok' }], isError: false },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    return new Response('not found', { status: 404 });
  });
}

describe('Delegated MCP shared schemas & store defaults', () => {
  it('excludes mcp:delegate from all named presets and defaults tool access to write', () => {
    for (const presetScopes of Object.values(MCP_KEY_PRESET_SCOPES)) {
      expect(presetScopes).not.toContain('mcp:delegate' as McpKeyScope);
    }
    expect(DelegatedAllowedToolSchema.parse({ name: 'list_hosts' })).toEqual({
      name: 'list_hosts',
      access: 'write',
    });
  });

  it('defaults allowDelegation to false and rejects duplicate non-null delegatedToolPrefix', async () => {
    const store = new InMemoryMcpServerStore(makeMasterKey());
    const a = await store.create({
      scope: 'global',
      name: 'homelab-a',
      transport: 'http',
      url: 'https://manage.local.example.com/mcp',
      delegatedToolPrefix: 'homelab',
    });
    expect(a.allowDelegation).toBe(false);
    expect(a.delegatedAllowedTools).toEqual([]);
    expect(a.delegatedToolPrefix).toBe('homelab');

    await expect(
      store.create({
        scope: 'global',
        name: 'homelab-b',
        transport: 'http',
        url: 'https://other.local.example.com/mcp',
        delegatedToolPrefix: 'homelab',
      }),
    ).rejects.toBeInstanceOf(McpServerConflictError);
  });
});

describe('Delegated MCP namespacing', () => {
  it('disambiguates derived slug collisions deterministically', () => {
    const map = buildServerPrefixMap([
      { id: 'srv-1', name: 'my server', delegatedToolPrefix: null },
      { id: 'srv-2', name: 'my/server', delegatedToolPrefix: null },
    ]);
    const p1 = map.get('srv-1')!;
    const p2 = map.get('srv-2')!;
    expect(p1).not.toBe(p2);
    expect(p1).toMatch(/^my_server_[a-f0-9]{6}$/);
    expect(p2).toMatch(/^my_server_[a-f0-9]{6}$/);
  });

  it('truncates tool names over 64 characters with a deterministic hash suffix', () => {
    const longTool = 'very_long_upstream_tool_name_that_exceeds_sixty_four_characters_limit';
    const name1 = buildDelegatedToolName('homelab', 'srv-1', longTool);
    const name2 = buildDelegatedToolName('homelab', 'srv-1', longTool);
    const name3 = buildDelegatedToolName('homelab', 'srv-2', longTool);
    expect(name1.length).toBeLessThanOrEqual(64);
    expect(name1).toBe(name2);
    expect(name1).not.toBe(name3);
  });
});

describe('DelegatedMcpClient', () => {
  it('skips stdio and sse servers during discovery', async () => {
    const store = new InMemoryMcpServerStore(makeMasterKey());
    const stdio = await store.create({
      scope: 'global',
      name: 'stdio-srv',
      transport: 'stdio',
      command: 'echo',
    });
    const sse = await store.create({
      scope: 'global',
      name: 'sse-srv',
      transport: 'sse',
      url: 'https://sse.example.com/events',
    });
    const fetchMock = vi.fn();
    const client = new DelegatedMcpClient({ mcpServerStore: store, fetchImpl: fetchMock });

    const r1 = await client.discoverTools(stdio.id);
    const r2 = await client.discoverTools(sse.id);
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('supports JSON and SSE responses, reuses Mcp-Session-Id, and retries once on 404', async () => {
    const store = new InMemoryMcpServerStore(makeMasterKey());
    const server = await store.create({
      scope: 'global',
      name: 'homelab',
      transport: 'http',
      url: 'https://manage.example.com/mcp',
      allowDelegation: true,
      delegatedAllowedTools: [
        { name: 'list_hosts', access: 'read' },
        { name: 'reboot_host', access: 'write' },
      ],
      headers: [{ kind: 'header', key: 'Authorization', value: 'Bearer secret-token-1234', isSecret: true }],
    });

    let sessionSeq = 0;
    let listCalls = 0;
    const seenSessions: Array<string | null> = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id?: string; method?: string };
      const headers = new Headers(init?.headers);
      seenSessions.push(headers.get('mcp-session-id'));

      if (body.method === 'initialize') {
        sessionSeq += 1;
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'mcp-session-id': `sess-${sessionSeq}`,
            },
          },
        );
      }
      if (body.method === 'notifications/initialized') {
        return new Response('', { status: 202 });
      }
      if (body.method === 'tools/list') {
        listCalls += 1;
        if (listCalls === 2) {
          return new Response('session expired', { status: 404 });
        }
        const sseBody = `data: ${JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            tools: [
              { name: 'list_hosts', description: 'List hosts', inputSchema: { type: 'object' } },
              { name: 'reboot_host', description: 'Reboot host', inputSchema: { type: 'object' } },
              { name: 'secret_tool', description: 'Hidden', inputSchema: { type: 'object' } },
            ],
          },
        })}\n\n`;
        return new Response(sseBody, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (body.method === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              content: [{ type: 'text', text: 'ok' }],
              structuredContent: { hosts: ['node-1'] },
              isError: false,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response('not found', { status: 404 });
    });

    const client = new DelegatedMcpClient({ mcpServerStore: store, fetchImpl: fetchMock });

    const discovered = await client.discoverTools(server.id, { forceRefresh: true });
    expect(discovered.ok).toBe(true);
    expect(discovered.tools.map((t) => t.name)).toEqual([
      'list_hosts',
      'reboot_host',
      'secret_tool',
    ]);

    // Trigger 404 retry on session expiry
    const refreshed = await client.discoverTools(server.id, { forceRefresh: true });
    expect(refreshed.ok).toBe(true);
    expect(sessionSeq).toBe(2);
    expect(seenSessions).toContain('sess-1');
    expect(seenSessions).toContain('sess-2');

    // Enforce key allowlist & readOnly
    const noScopeKey = makeKey({ scopes: ['projects:read'], allowedDelegatedServerIds: [server.id] });
    expect(await client.listDelegatedToolsForKey(noScopeKey)).toEqual([]);

    const emptyServersKey = makeKey({ allowedDelegatedServerIds: [] });
    expect(await client.listDelegatedToolsForKey(emptyServersKey)).toEqual([]);

    const emptyToolsKey = makeKey({
      allowedDelegatedServerIds: [server.id],
      delegatedToolAllowlist: { [server.id]: [] },
    });
    expect(await client.listDelegatedToolsForKey(emptyToolsKey)).toEqual([]);

    const readOnlyKey = makeKey({ allowedDelegatedServerIds: [server.id] });
    const readOnlyTools = await client.listDelegatedToolsForKey(readOnlyKey, { readOnly: true });
    expect(readOnlyTools.map((t) => t.name)).toEqual(['homelab__list_hosts']);

    const fullDelegateKey = makeKey({ allowedDelegatedServerIds: [server.id] });
    const allTools = await client.listDelegatedToolsForKey(fullDelegateKey, { readOnly: false });
    expect(allTools.map((t) => t.name)).toEqual(['homelab__list_hosts', 'homelab__reboot_host']);

    // Verbatim passthrough
    const callResult = await client.callDelegatedTool(
      'homelab__list_hosts',
      {},
      { key: readOnlyKey, policy: { readOnly: true } },
    );
    expect(callResult).toEqual({
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { hosts: ['node-1'] },
      isError: false,
    });

    // Reject write tool under readOnly
    await expect(
      client.callDelegatedTool(
        'homelab__reboot_host',
        {},
        { key: fullDelegateKey, policy: { readOnly: true } },
      ),
    ).rejects.toBeInstanceOf(DelegatedMcpError);

    // Live DB re-check rejects after allowDelegation is turned off
    await store.update(server.id, { allowDelegation: false });
    await expect(
      client.callDelegatedTool(
        'homelab__list_hosts',
        {},
        { key: readOnlyKey, policy: { readOnly: true } },
      ),
    ).rejects.toBeInstanceOf(DelegatedMcpError);
  });

  it('scopes canHandleTool per key so warm route caches never leak tool existence', async () => {
    const store = new InMemoryMcpServerStore(makeMasterKey());
    const server = await store.create({
      scope: 'global',
      name: 'homelab',
      transport: 'http',
      url: 'https://manage.example.com/mcp',
      allowDelegation: true,
      delegatedAllowedTools: [
        { name: 'list_hosts', access: 'read' },
        { name: 'reboot_host', access: 'write' },
      ],
    });
    const projectServer = await store.create({
      scope: 'project',
      projectId: 'proj-1',
      name: 'proj-srv',
      transport: 'http',
      url: 'https://proj.example.com/mcp',
      allowDelegation: true,
      delegatedAllowedTools: [{ name: 'ping', access: 'read' }],
    });
    const fetchMock = makeUpstreamFetch(['list_hosts', 'reboot_host', 'ping']);
    const client = new DelegatedMcpClient({ mcpServerStore: store, fetchImpl: fetchMock });

    // Warm the shared route cache with a fully-privileged key.
    const adminKey = makeKey({ allowedDelegatedServerIds: [server.id, projectServer.id] });
    const listed = await client.listDelegatedToolsForKey(adminKey);
    expect(listed.map((t) => t.name).sort()).toEqual([
      'homelab__list_hosts',
      'homelab__reboot_host',
      'proj-srv__ping',
    ]);

    // Key without mcp:delegate scope → tool is invisible (-32602), even though
    // the route is cached from another key.
    const noScopeKey = makeKey({ scopes: ['projects:read'], allowedDelegatedServerIds: [server.id] });
    expect(await client.canHandleTool('homelab__list_hosts', { key: noScopeKey })).toBe(false);

    // Key with scope but empty server allowlist → invisible.
    const emptyKey = makeKey({ allowedDelegatedServerIds: [] });
    expect(await client.canHandleTool('homelab__list_hosts', { key: emptyKey })).toBe(false);

    // Key whose allowlist names a different server → invisible.
    const otherServerKey = makeKey({ allowedDelegatedServerIds: ['some-other-server'] });
    expect(await client.canHandleTool('homelab__list_hosts', { key: otherServerKey })).toBe(false);

    // Project-restricted key cannot see a project server outside its allowlist.
    const wrongProjectKey = makeKey({
      allowedDelegatedServerIds: [projectServer.id],
      allowedProjectIds: ['proj-2'],
    });
    expect(await client.canHandleTool('proj-srv__ping', { key: wrongProjectKey })).toBe(false);

    // Per-tool restriction and readOnly policy are honored by canHandleTool too.
    const restrictedKey = makeKey({
      allowedDelegatedServerIds: [server.id],
      delegatedToolAllowlist: { [server.id]: ['list_hosts'] },
    });
    expect(await client.canHandleTool('homelab__list_hosts', { key: restrictedKey })).toBe(true);
    expect(await client.canHandleTool('homelab__reboot_host', { key: restrictedKey })).toBe(false);
    expect(
      await client.canHandleTool('homelab__reboot_host', {
        key: adminKey,
        policy: { readOnly: true },
      }),
    ).toBe(false);
    expect(
      await client.canHandleTool('homelab__list_hosts', {
        key: adminKey,
        policy: { readOnly: true },
      }),
    ).toBe(true);

    // A key that may see the tool still gets a successful call.
    const result = await client.callDelegatedTool('homelab__list_hosts', {}, { key: adminKey });
    expect(result.isError).toBeFalsy();
  });

  it('fails closed when two upstream tools sanitize to the same exposed name', async () => {
    const store = new InMemoryMcpServerStore(makeMasterKey());
    const server = await store.create({
      scope: 'global',
      name: 'collide',
      transport: 'http',
      url: 'https://collide.example.com/mcp',
      allowDelegation: true,
      delegatedAllowedTools: [
        { name: 'b_c', access: 'read' },
        { name: 'b__c', access: 'read' },
        { name: 'ping', access: 'read' },
      ],
    });
    const client = new DelegatedMcpClient({
      mcpServerStore: store,
      fetchImpl: makeUpstreamFetch(['b_c', 'b__c', 'ping']),
    });
    const key = makeKey({ allowedDelegatedServerIds: [server.id] });

    // 'b_c' and 'b__c' both expose as collide__b_c → ambiguous pair fails closed;
    // the unambiguous tool stays available.
    const listed = await client.listDelegatedToolsForKey(key);
    expect(listed.map((t) => t.name)).toEqual(['collide__ping']);
    expect(await client.canHandleTool('collide__b_c', { key })).toBe(false);
    await expect(
      client.callDelegatedTool('collide__b_c', {}, { key }),
    ).rejects.toMatchObject({ errorCode: 'not_found' });
  });

  it('fails closed when explicit prefixes from different servers sanitize identically', async () => {
    const store = new InMemoryMcpServerStore(makeMasterKey());
    const serverA = await store.create({
      scope: 'global',
      name: 'srv-a',
      transport: 'http',
      url: 'https://a.example.com/mcp',
      allowDelegation: true,
      delegatedToolPrefix: 'coll',
      delegatedAllowedTools: [{ name: 'ping', access: 'read' }],
    });
    const serverB = await store.create({
      scope: 'global',
      name: 'srv-b',
      transport: 'http',
      url: 'https://b.example.com/mcp',
      allowDelegation: true,
      delegatedToolPrefix: 'coll-',
      delegatedAllowedTools: [{ name: 'ping', access: 'read' }],
    });
    const client = new DelegatedMcpClient({
      mcpServerStore: store,
      fetchImpl: makeUpstreamFetch(['ping']),
    });
    const key = makeKey({ allowedDelegatedServerIds: [serverA.id, serverB.id] });

    // 'coll' and 'coll-' both sanitize to prefix 'coll' → both tools are dropped
    // (fail closed) rather than one silently overwriting the other's route.
    const listed = await client.listDelegatedToolsForKey(key);
    expect(listed).toEqual([]);
    expect(await client.canHandleTool('coll__ping', { key })).toBe(false);
    await expect(
      client.callDelegatedTool('coll__ping', {}, { key }),
    ).rejects.toMatchObject({ errorCode: 'not_found' });
  });

  it('redacts secrets from errors and enforces maxResponseBytes', async () => {
    const store = new InMemoryMcpServerStore(makeMasterKey());
    const server = await store.create({
      scope: 'global',
      name: 'scrub-test',
      transport: 'http',
      url: 'https://user:pass@secret.example.com/mcp?apiKey=xyz',
      allowDelegation: true,
      delegatedAllowedTools: [{ name: 'ping', access: 'read' }],
      headers: [{ kind: 'header', key: 'Authorization', value: 'Bearer super-secret-value', isSecret: true }],
    });

    const fetchMock = vi.fn(async () => {
      throw new Error('connect failed to https://user:pass@secret.example.com/mcp?apiKey=xyz with Bearer super-secret-value');
    });
    const client = new DelegatedMcpClient({ mcpServerStore: store, fetchImpl: fetchMock });
    const res = await client.discoverTools(server.id);
    expect(res.ok).toBe(false);
    expect(res.error).not.toContain('super-secret-value');
    expect(res.error).not.toContain('user:pass');
    expect(res.error).not.toContain('apiKey=xyz');

    const bigFetch = vi.fn(async () =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 'init', result: { data: 'x'.repeat(200) } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const boundedClient = new DelegatedMcpClient({
      mcpServerStore: store,
      maxResponseBytes: 50,
      fetchImpl: bigFetch,
    });
    const boundedRes = await boundedClient.discoverTools(server.id, { forceRefresh: true });
    expect(boundedRes.ok).toBe(false);
    expect(boundedRes.error).toContain('50 bytes');
  });
});
