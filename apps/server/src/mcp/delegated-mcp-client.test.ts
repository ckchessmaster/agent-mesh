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
