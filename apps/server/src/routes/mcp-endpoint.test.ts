import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { MCP_KEY_PRESET_SCOPES, MCP_KEY_SCOPES } from '@agentmesh/shared';

function createTestConfig(overrides: Partial<NodeJS.ProcessEnv> = {}) {
  return loadConfig(
    {
      NODE_ENV: 'test',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      STATIC_API_KEY: 'test-api-key',
      ...overrides,
    },
    { warn: () => {} },
  );
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: {
    protocolVersion?: string;
    serverInfo?: { name: string; version: string };
    tools?: Array<{ name: string; scope?: string }>;
    content?: Array<{ type: string; text: string }>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

async function callTool(
  app: FastifyInstance,
  rawKey: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; payload: Record<string, unknown>; status: number }> {
  const res = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: { authorization: `Bearer ${rawKey}`, 'content-type': 'application/json' },
    payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  });
  expect(res.statusCode).toBe(200);
  const body = res.json() as JsonRpcResponse;
  expect(body.error).toBeUndefined();
  const result = body.result!;
  const text = result.content?.[0]?.text ?? '{}';
  return { isError: result.isError, payload: JSON.parse(text) as Record<string, unknown>, status: res.statusCode };
}

describe('inbound MCP endpoint (POST /mcp)', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app) await app.close();
    }
  });

  const setup = async () => {
    const app = await buildApp({ config: createTestConfig() });
    apps.push(app);
    const adminHeaders = { authorization: 'Bearer test-api-key' };
    return { app, adminHeaders };
  };

  const createKey = async (
    app: FastifyInstance,
    name: string,
    scopes: string[],
    extra: Record<string, unknown> = {},
  ): Promise<string> => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/mcp-keys',
      headers: { authorization: 'Bearer test-api-key' },
      payload: { name, scopes, ...extra },
    });
    expect(res.statusCode).toBe(201);
    return (res.json() as { key: string }).key;
  };

  // -------------------------------------------------------------------------
  // Auth boundary
  // -------------------------------------------------------------------------

  it('rejects missing, non-MCP, and unknown credentials with 401 JSON-RPC envelopes', async () => {
    const { app } = await setup();
    const payload = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

    const none = await app.inject({ method: 'POST', url: '/mcp', payload });
    expect(none.statusCode).toBe(401);
    expect((none.json() as { error: { code: number } }).error.code).toBe(-32000);

    // `am_...` inference keys never authenticate on /mcp.
    const apiKey = await app.inject({
      method: 'POST',
      url: '/api/api-keys',
      headers: { authorization: 'Bearer test-api-key' },
      payload: { name: 'Inference' },
    });
    const amKey = (apiKey.json() as { key: string }).key;
    expect(amKey.startsWith('am_')).toBe(true);
    const amRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${amKey}` },
      payload,
    });
    expect(amRes.statusCode).toBe(401);

    // STATIC_API_KEY is admin-plane, not an MCP credential.
    const staticRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer test-api-key' },
      payload,
    });
    expect(staticRes.statusCode).toBe(401);

    const bogus = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: 'Bearer amm_notarealkey' },
      payload,
    });
    expect(bogus.statusCode).toBe(401);

    // X-Api-Key header works too.
    const fullKey = await createKey(app, 'Header Auth', [...MCP_KEY_SCOPES]);
    const headerRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'x-api-key': fullKey, 'content-type': 'application/json' },
      payload,
    });
    expect(headerRes.statusCode).toBe(200);
  });

  it('rejects disabled, revoked, and expired keys', async () => {
    const { app } = await setup();
    const payload = { jsonrpc: '2.0', id: 1, method: 'ping' };

    const disabled = await createKey(app, 'Disabled', ['memories:read'], { enabled: false });
    const disabledRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${disabled}` },
      payload,
    });
    expect(disabledRes.statusCode).toBe(401);

    const revoked = await createKey(app, 'Revoked', ['memories:read']);
    const revokedId = (
      await app.ctx.mcpKeyStore.list()
    ).find((k) => k.name === 'Revoked')!.id;
    await app.ctx.mcpKeyStore.update(revokedId, { revoked: true });
    const revokedRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${revoked}` },
      payload,
    });
    expect(revokedRes.statusCode).toBe(401);

    const expired = await createKey(app, 'Expired', ['memories:read'], {
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    const expiredRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${expired}` },
      payload,
    });
    expect(expiredRes.statusCode).toBe(401);
  });

  it('never accepts amm_... keys on admin or /v1 surfaces', async () => {
    const { app } = await setup();
    const key = await createKey(app, 'Isolated', ['memories:read']);

    const adminRes = await app.inject({
      method: 'GET',
      url: '/api/mcp-keys',
      headers: { authorization: `Bearer ${key}` },
    });
    expect(adminRes.statusCode).toBe(401);

    const v1Res = await app.inject({
      method: 'GET',
      url: '/v1/models',
      headers: { authorization: `Bearer ${key}` },
    });
    expect(v1Res.statusCode).toBe(401);

    // And the admin plane still works with the static key.
    const adminOk = await app.inject({
      method: 'GET',
      url: '/api/mcp-keys',
      headers: { authorization: 'Bearer test-api-key' },
    });
    expect(adminOk.statusCode).toBe(200);
  });

  it('rejects GET and DELETE on /mcp with 405', async () => {
    const { app } = await setup();
    const key = await createKey(app, 'Method Test', ['memories:read']);
    const get = await app.inject({
      method: 'GET',
      url: '/mcp',
      headers: { authorization: `Bearer ${key}` },
    });
    expect(get.statusCode).toBe(405);
    const del = await app.inject({
      method: 'DELETE',
      url: '/mcp',
      headers: { authorization: `Bearer ${key}` },
    });
    expect(del.statusCode).toBe(405);
  });

  // -------------------------------------------------------------------------
  // Protocol + scope filtering
  // -------------------------------------------------------------------------

  it('handles initialize, ping, notifications, and batches', async () => {
    const { app } = await setup();
    const key = await createKey(app, 'Protocol', ['memories:read']);
    const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

    const init = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers,
      payload: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test' } },
      },
    });
    expect(init.statusCode).toBe(200);
    const initBody = init.json() as JsonRpcResponse;
    expect(initBody.result?.protocolVersion).toBe('2025-03-26');
    expect(initBody.result?.serverInfo?.name).toBe('agentmesh');

    const fallback = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers,
      payload: { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '1999-01-01' } },
    });
    expect((fallback.json() as JsonRpcResponse).result?.protocolVersion).toBe('2024-11-05');

    const ping = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers,
      payload: { jsonrpc: '2.0', id: 3, method: 'ping' },
    });
    expect(ping.statusCode).toBe(200);

    // Notification-only payload → 202 with empty body.
    const notify = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers,
      payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
    });
    expect(notify.statusCode).toBe(202);
    expect(notify.body).toBe('');

    // Batch: notification + request → single response array.
    const batch = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers,
      payload: [
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 4, method: 'ping' },
      ],
    });
    expect(batch.statusCode).toBe(200);
    expect(batch.json()).toHaveLength(1);

    // Unknown method → -32601.
    const unknown = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers,
      payload: { jsonrpc: '2.0', id: 5, method: 'resources/list' },
    });
    expect((unknown.json() as JsonRpcResponse).error?.code).toBe(-32601);
  });

  it('filters tools/list to the calling key scopes', async () => {
    const { app } = await setup();
    const headersFor = async (scopes: string[], name: string) => {
      const key = await createKey(app, name, scopes);
      return { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
    };

    const readOnly = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: await headersFor([...MCP_KEY_PRESET_SCOPES.read_only], 'RO'),
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    const roTools = (
      (readOnly.json() as JsonRpcResponse).result?.tools ?? []
    ).map((t) => t.name);
    expect(roTools).toContain('memory_search');
    expect(roTools).toContain('mcp_server_list');
    expect(roTools).not.toContain('memory_save');
    expect(roTools).not.toContain('session_create');
    expect(roTools).toHaveLength(10);

    const agent = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: await headersFor([...MCP_KEY_PRESET_SCOPES.agent], 'Agent'),
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    const agentTools = (
      (agent.json() as JsonRpcResponse).result?.tools ?? []
    ).map((t) => t.name);
    expect(agentTools).toContain('memory_save');
    expect(agentTools).toContain('session_send_message');
    expect(agentTools).not.toContain('skill_create');
    expect(agentTools).toHaveLength(16);

    const full = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: await headersFor([...MCP_KEY_SCOPES], 'Full'),
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(((full.json() as JsonRpcResponse).result?.tools ?? [])).toHaveLength(22);
  });

  it('blocks tools/call when the key lacks the scope (isError forbidden)', async () => {
    const { app } = await setup();
    const key = await createKey(app, 'ReadOnly', [...MCP_KEY_PRESET_SCOPES.read_only]);
    const result = await callTool(app, key, 'memory_save', { title: 'Nope', content: 'Nope' });
    expect(result.isError).toBe(true);
    expect(result.payload['errorCode']).toBe('forbidden');

    // Unknown tool → JSON-RPC -32602.
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rm_rf' } },
    });
    expect((res.json() as JsonRpcResponse).error?.code).toBe(-32602);
  });

  // -------------------------------------------------------------------------
  // Memory tools + guardrails
  // -------------------------------------------------------------------------

  it('saves, searches, updates, and deletes memories with agent guardrails', async () => {
    const { app } = await setup();
    const key = await createKey(app, 'Memory Agent', [...MCP_KEY_PRESET_SCOPES.agent]);

    const save = await callTool(app, key, 'memory_save', {
      title: 'Durable fact',
      content: 'The deploy script lives in scripts/deploy.sh',
      scope: 'global',
      category: 'fact',
      tags: ['deploy'],
    });
    expect(save.isError).toBeFalsy();
    const saved = (save.payload['memory'] as { id: string; source: string; pinned: boolean });
    expect(saved.source).toBe('agent');
    expect(saved.pinned).toBe(false);

    const search = await callTool(app, key, 'memory_search', { query: 'deploy script' });
    expect(search.isError).toBeFalsy();
    expect((search.payload['memories'] as unknown[]).length).toBeGreaterThan(0);

    const update = await callTool(app, key, 'memory_update', {
      id: saved.id,
      content: 'Updated content',
    });
    expect(update.isError).toBeFalsy();
    expect((update.payload['memory'] as { content: string }).content).toBe('Updated content');

    const del = await callTool(app, key, 'memory_delete', { id: saved.id });
    expect(del.isError).toBeFalsy();
    expect(del.payload['deleted']).toBe(true);

    const missing = await callTool(app, key, 'memory_get', { id: saved.id });
    expect(missing.isError).toBe(true);
    expect(missing.payload['errorCode']).toBe('not_found');
  });

  it('protects pinned and user memories and blocks scope/pinned/source changes', async () => {
    const { app } = await setup();
    const key = await createKey(app, 'Guardrails', [...MCP_KEY_PRESET_SCOPES.agent]);

    // User-created + pinned memory (as the admin plane would create).
    const userMem = await app.ctx.memoryStore.create({
      scope: 'global',
      projectId: null,
      title: 'User pinned',
      content: 'Do not delete me',
      category: 'fact',
      tags: [],
      pinned: true,
      source: 'user',
      sourceSessionId: null,
    });

    const del = await callTool(app, key, 'memory_delete', { id: userMem.id });
    expect(del.isError).toBe(true);
    expect(del.payload['errorCode']).toBe('forbidden');

    const move = await callTool(app, key, 'memory_update', {
      id: userMem.id,
      title: 'Renamed',
      pinned: false,
    });
    expect(move.isError).toBe(true);
    expect(move.payload['errorCode']).toBe('forbidden');

    const scopeMove = await callTool(app, key, 'memory_update', {
      id: userMem.id,
      scope: 'project',
      projectId: 'x',
    });
    expect(scopeMove.isError).toBe(true);
    expect(scopeMove.payload['errorCode']).toBe('forbidden');
  });

  // -------------------------------------------------------------------------
  // Project allowlist isolation
  // -------------------------------------------------------------------------

  it('enforces the project allowlist on reads and writes', async () => {
    const { app } = await setup();
    const projA = await app.ctx.projectStore.create({ name: 'Project A', slug: 'project-a' });
    const projB = await app.ctx.projectStore.create({ name: 'Project B', slug: 'project-b' });

    const key = await createKey(app, 'Scoped', ['memories:read', 'memories:write', 'projects:read'], {
      allowedProjectIds: [projA.id],
    });

    const memA = await app.ctx.memoryStore.create({
      scope: 'project',
      projectId: projA.id,
      title: 'A fact',
      content: 'About A',
      category: 'fact',
      tags: [],
      pinned: false,
      source: 'agent',
      sourceSessionId: null,
    });
    const memB = await app.ctx.memoryStore.create({
      scope: 'project',
      projectId: projB.id,
      title: 'B fact',
      content: 'About B',
      category: 'fact',
      tags: [],
      pinned: false,
      source: 'agent',
      sourceSessionId: null,
    });

    // Cross-project read → forbidden.
    const getB = await callTool(app, key, 'memory_get', { id: memB.id });
    expect(getB.isError).toBe(true);
    expect(getB.payload['errorCode']).toBe('forbidden');

    const getA = await callTool(app, key, 'memory_get', { id: memA.id });
    expect(getA.isError).toBeFalsy();

    // Cross-project write → forbidden.
    const saveB = await callTool(app, key, 'memory_save', {
      title: 'Into B',
      content: 'Should fail',
      scope: 'project',
      projectId: projB.id,
    });
    expect(saveB.isError).toBe(true);
    expect(saveB.payload['errorCode']).toBe('forbidden');

    const saveA = await callTool(app, key, 'memory_save', {
      title: 'Into A',
      content: 'Should pass',
      scope: 'project',
      projectId: projA.id,
    });
    expect(saveA.isError).toBeFalsy();

    // project_list is filtered to the allowlist.
    const projects = await callTool(app, key, 'project_list', {});
    const listed = (projects.payload['projects'] as Array<{ id: string }>).map((p) => p.id);
    expect(listed).toEqual([projA.id]);

    const getB2 = await callTool(app, key, 'project_get', { id: projB.id });
    expect(getB2.isError).toBe(true);
    expect(getB2.payload['errorCode']).toBe('forbidden');
  });

  // -------------------------------------------------------------------------
  // MCP server registry tools
  // -------------------------------------------------------------------------

  it('lists MCP servers with secrets masked and gates writes', async () => {
    const { app } = await setup();
    const roKey = await createKey(app, 'RO Servers', ['mcp_servers:read']);
    const fullKey = await createKey(app, 'Full Servers', [...MCP_KEY_SCOPES]);

    await app.ctx.mcpServerStore.create({
      name: 'secretive',
      scope: 'global',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'secretive-mcp'],
      env: [{ kind: 'env', key: 'API_TOKEN', value: 'super-secret-value' }],
    });

    const list = await callTool(app, roKey, 'mcp_server_list', {});
    expect(list.isError).toBeFalsy();
    const servers = list.payload['servers'] as Array<{
      name: string;
      env: Array<{ key: string; value: string | null; hasValue: boolean }>;
    }>;
    expect(servers.map((s) => s.name)).toContain('secretive');
    const envEntry = servers.find((s) => s.name === 'secretive')!.env[0]!;
    expect(envEntry.key).toBe('API_TOKEN');
    expect(envEntry.value).toBeNull();
    expect(envEntry.hasValue).toBe(true);
    expect(JSON.stringify(list.payload)).not.toContain('super-secret-value');

    // Read-only key cannot register servers.
    const denied = await callTool(app, roKey, 'mcp_server_create', {
      name: 'nope',
      transport: 'stdio',
      command: 'npx',
    });
    expect(denied.isError).toBe(true);
    expect(denied.payload['errorCode']).toBe('forbidden');

    // Full key can register and delete.
    const created = await callTool(app, fullKey, 'mcp_server_create', {
      name: 'remote-thing',
      transport: 'sse',
      url: 'https://mcp.example.com/sse',
    });
    expect(created.isError).toBeFalsy();
    const newId = (created.payload['server'] as { id: string }).id;

    const deleted = await callTool(app, fullKey, 'mcp_server_delete', { id: newId });
    expect(deleted.isError).toBeFalsy();
    expect(deleted.payload['deleted']).toBe(true);
  });
});