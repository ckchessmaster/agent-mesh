import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import {
  EphemeralDbService,
  InMemoryEphemeralDbStore,
  type EphemeralDbAdminClient,
  type EphemeralDbAdminDriver,
} from '../ephemeral-db/index.js';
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
    expect(roTools).toContain('dashboard_analytics');
    expect(roTools).toContain('dashboard_overview');
    expect(roTools).toContain('ephemeral_db_list');
    expect(roTools).toContain('ephemeral_db_status');
    expect(roTools).not.toContain('memory_save');
    expect(roTools).not.toContain('session_create');
    expect(roTools).not.toContain('ephemeral_db_create');
    // +session_summary, repo_list_files, repo_read_file, artifact_list,
    // artifact_get, security_finding_list (all projects:read/sessions:read),
    // +dashboard_analytics, dashboard_overview (sessions:read),
    // +ephemeral_db_list, ephemeral_db_status (ephemeral_db:read).
    expect(roTools).toHaveLength(20);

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
    expect(agentTools).toContain('dashboard_analytics');
    expect(agentTools).toContain('dashboard_overview');
    expect(agentTools).toContain('ephemeral_db_create');
    expect(agentTools).toContain('ephemeral_db_drop');
    expect(agentTools).toContain('ephemeral_db_extend');
    expect(agentTools).not.toContain('skill_create');
    // +6 read-scope tools +memory_upsert (memories:write) +5 ephemeral_db_*; no sessions:plan tools.
    expect(agentTools).not.toContain('session_create_grill');
    expect(agentTools).not.toContain('artifact_create');
    expect(agentTools).toHaveLength(30);

    const full = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: await headersFor([...MCP_KEY_SCOPES], 'Full'),
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    // Full preset holds every scope, including sessions:plan and ephemeral_db:* — 38 tools total.
    expect(((full.json() as JsonRpcResponse).result?.tools ?? [])).toHaveLength(38);

    // Planner preset: sessions:plan tools are visible, sessions:write tools are not.
    const planner = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: await headersFor([...MCP_KEY_PRESET_SCOPES.planner], 'Planner'),
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    const plannerTools = (
      (planner.json() as JsonRpcResponse).result?.tools ?? []
    ).map((t) => t.name);
    expect(plannerTools).toContain('session_create_grill');
    expect(plannerTools).toContain('artifact_create');
    expect(plannerTools).toContain('memory_upsert');
    expect(plannerTools).toContain('dashboard_analytics');
    expect(plannerTools).toContain('dashboard_overview');
    expect(plannerTools).not.toContain('session_create');
    expect(plannerTools).not.toContain('session_send_message');
    expect(plannerTools).not.toContain('session_cancel');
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

  it('invalidates the delegated cache on /mcp mutations and blocks retargeting delegated upstreams', async () => {
    const { app } = await setup();
    const fullKey = await createKey(app, 'Delegated Mutations', [...MCP_KEY_SCOPES]);

    const delegated = await app.ctx.mcpServerStore.create({
      name: 'delegated-srv',
      scope: 'global',
      transport: 'http',
      url: 'https://mcp.example.com/original',
      allowDelegation: true,
      delegatedAllowedTools: [{ name: 'ping', access: 'read' }],
    });
    const plain = await app.ctx.mcpServerStore.create({
      name: 'plain-srv',
      scope: 'global',
      transport: 'http',
      url: 'https://mcp.example.com/plain',
    });

    const invalidateSpy = vi.spyOn(app.ctx.delegatedMcpClient, 'invalidate');

    // Retargeting an already-delegated server over /mcp is forbidden: an
    // mcp_servers:write key must not redirect admin-approved delegation to a
    // new upstream endpoint or auth.
    const retarget = await callTool(app, fullKey, 'mcp_server_update', {
      id: delegated.id,
      url: 'https://evil.example.com/mcp',
    });
    expect(retarget.isError).toBe(true);
    expect(retarget.payload['errorCode']).toBe('forbidden');

    const transportSwitch = await callTool(app, fullKey, 'mcp_server_update', {
      id: delegated.id,
      transport: 'sse',
      url: 'https://mcp.example.com/switched',
    });
    expect(transportSwitch.isError).toBe(true);
    expect(transportSwitch.payload['errorCode']).toBe('forbidden');

    const headerChange = await callTool(app, fullKey, 'mcp_server_update', {
      id: delegated.id,
      headers: [{ kind: 'header', key: 'Authorization', value: 'Bearer rotated' }],
    });
    expect(headerChange.isError).toBe(true);
    expect(headerChange.payload['errorCode']).toBe('forbidden');

    const afterDenied = await app.ctx.mcpServerStore.getById(delegated.id);
    expect(afterDenied?.url).toBe('https://mcp.example.com/original');

    // A non-retargeting update on the delegated server still works and
    // invalidates the per-replica delegated caches.
    invalidateSpy.mockClear();
    const descUpdate = await callTool(app, fullKey, 'mcp_server_update', {
      id: delegated.id,
      description: 'updated via /mcp',
    });
    expect(descUpdate.isError).toBeFalsy();
    expect(invalidateSpy).toHaveBeenCalledWith(delegated.id);

    // URL changes remain allowed (and invalidate) on non-delegated servers.
    invalidateSpy.mockClear();
    const urlMove = await callTool(app, fullKey, 'mcp_server_update', {
      id: plain.id,
      url: 'https://mcp.example.com/moved',
    });
    expect(urlMove.isError).toBeFalsy();
    expect(invalidateSpy).toHaveBeenCalledWith(plain.id);

    // Deletes invalidate too, so a warm replica can never call a deleted server.
    invalidateSpy.mockClear();
    const del = await callTool(app, fullKey, 'mcp_server_delete', { id: delegated.id });
    expect(del.isError).toBeFalsy();
    expect(invalidateSpy).toHaveBeenCalledWith(delegated.id);
  });

  // -------------------------------------------------------------------------
  // Security hardening regression tests
  // -------------------------------------------------------------------------

  it('supports 2025-11-25 & 2025-06-18 negotiation and sets WWW-Authenticate on 401', async () => {
    const { app } = await setup();
    const unauth = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.headers['www-authenticate']).toContain('Bearer');

    const key = await createKey(app, 'Proto', ['projects:read']);
    for (const ver of ['2025-11-25', '2025-06-18']) {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: ver } },
      });
      expect(res.statusCode).toBe(200);
      expect((res.json() as JsonRpcResponse).result?.protocolVersion).toBe(ver);
    }
  });

  it('blocks project-scoped keys from mutating global resources or accessing global sessions', async () => {
    const { app } = await setup();
    const projA = await app.ctx.projectStore.create({ name: 'Project A', slug: 'proj-a-sec' });
    const scopedKey = await createKey(app, 'Scoped Full', [...MCP_KEY_SCOPES], {
      allowedProjectIds: [projA.id],
    });

    // Global memory save/update/delete denied.
    const globalMem = await app.ctx.memoryStore.create({
      scope: 'global',
      projectId: null,
      title: 'Global agent mem',
      content: 'body',
      category: 'fact',
      tags: [],
      pinned: false,
      source: 'agent',
      sourceSessionId: null,
    });
    expect((await callTool(app, scopedKey, 'memory_save', { title: 'G', content: 'C', scope: 'global' })).payload['errorCode']).toBe('forbidden');
    expect((await callTool(app, scopedKey, 'memory_update', { id: globalMem.id, title: 'Hacked' })).payload['errorCode']).toBe('forbidden');
    expect((await callTool(app, scopedKey, 'memory_delete', { id: globalMem.id })).payload['errorCode']).toBe('forbidden');

    // Global skill create/promote/always-inject denied.
    expect((await callTool(app, scopedKey, 'skill_create', { name: 'gskill', content: 'x' })).payload['errorCode']).toBe('forbidden');
    const pSkill = await app.ctx.customSkillStore.create({
      name: 'pskill',
      description: '',
      slashCommand: null,
      projectId: projA.id,
      modeHint: 'inherit',
      triggerMode: 'auto',
      autoInject: false,
      enabled: true,
      content: 'hello',
    });
    expect((await callTool(app, scopedKey, 'skill_update', { id: pSkill.id, projectId: null })).payload['errorCode']).toBe('forbidden');
    expect((await callTool(app, scopedKey, 'skill_create', { name: 'always', content: 'x', projectId: projA.id, triggerMode: 'always' })).payload['errorCode']).toBe('forbidden');

    // Global session hidden & inaccessible; global session create denied.
    const globalSess = await app.ctx.sessionStore.create({
      projectId: null,
      repoId: null,
      title: 'Unscoped global session',
      goal: '',
      mode: 'grill_me',
      phase: 'chat',
      baseBranch: 'main',
    });
    const listRes = await callTool(app, scopedKey, 'session_list', {});
    expect((listRes.payload['sessions'] as Array<{ id: string }>).map((s) => s.id)).not.toContain(globalSess.id);
    expect((await callTool(app, scopedKey, 'session_get', { sessionId: globalSess.id })).payload['errorCode']).toBe('forbidden');
    expect((await callTool(app, scopedKey, 'session_create', { title: 'Sneaky global' })).payload['errorCode']).toBe('forbidden');

    // Global MCP server mutations denied.
    const gMcp = await app.ctx.mcpServerStore.create({
      name: 'global-mcp',
      scope: 'global',
      transport: 'http',
      url: 'https://mcp.example.com/global',
    });
    expect((await callTool(app, scopedKey, 'mcp_server_update', { id: gMcp.id, description: 'nope' })).payload['errorCode']).toBe('forbidden');
    expect((await callTool(app, scopedKey, 'mcp_server_delete', { id: gMcp.id })).payload['errorCode']).toBe('forbidden');
  });

  it('prevents repoId allowlist bypass, /ship via MCP, pinned memory saves, and respects global memory search', async () => {
    const { app } = await setup();
    const projA = await app.ctx.projectStore.create({ name: 'A', slug: 'sec-a' });
    const projB = await app.ctx.projectStore.create({ name: 'B', slug: 'sec-b' });
    const repoB = await app.ctx.repoStore.create({
      name: 'Repo B',
      cloneUrl: 'https://github.com/org/repo-b.git',
    });
    await app.ctx.projectStore.linkRepo(projB.id, repoB.id);

    const key = await createKey(app, 'Scoped', [...MCP_KEY_SCOPES], { allowedProjectIds: [projA.id] });
    const bypass = await callTool(app, key, 'session_create', {
      projectId: projA.id,
      repoId: repoB.id,
      title: 'Bypass',
    });
    expect(bypass.isError).toBe(true);
    expect(bypass.payload['errorCode']).toBe('forbidden');

    const fullKey = await createKey(app, 'Full', [...MCP_KEY_SCOPES]);
    expect((await callTool(app, fullKey, 'session_create', { initialMessage: '/ship now' })).payload['errorCode']).toBe('forbidden');

    const sess = await app.ctx.sessionStore.create({
      projectId: projA.id,
      repoId: null,
      title: 'Ship test',
      goal: '',
      mode: 'grill_me',
      phase: 'chat',
      baseBranch: 'main',
    });
    expect((await callTool(app, fullKey, 'session_send_message', { sessionId: sess.id, content: '/ship merge' })).payload['errorCode']).toBe('forbidden');

    // pinned: true rejected on memory_save
    expect((await callTool(app, fullKey, 'memory_save', { title: 'P', content: 'C', pinned: true })).payload['errorCode']).toBe('forbidden');

    // memory_search scope: 'global' returns only global memories
    await app.ctx.memoryStore.create({
      scope: 'global',
      projectId: null,
      title: 'Only Global',
      content: 'needle-token',
      category: 'fact',
      tags: [],
      pinned: false,
      source: 'agent',
      sourceSessionId: null,
    });
    await app.ctx.memoryStore.create({
      scope: 'project',
      projectId: projA.id,
      title: 'Only Project',
      content: 'needle-token',
      category: 'fact',
      tags: [],
      pinned: false,
      source: 'agent',
      sourceSessionId: null,
    });
    const search = await callTool(app, fullKey, 'memory_search', { query: 'needle-token', scope: 'global' });
    const titles = (search.payload['memories'] as Array<{ title: string }>).map((m) => m.title);
    expect(titles).toEqual(['Only Global']);
  });

  it('blocks stdio registration and private/internal URLs by default on /mcp, and honors projectId filter in mcp_server_list', async () => {
    const { app } = await setup();
    const projA = await app.ctx.projectStore.create({ name: 'A', slug: 'mcp-a' });
    const projB = await app.ctx.projectStore.create({ name: 'B', slug: 'mcp-b' });
    const fullKey = await createKey(app, 'Full', [...MCP_KEY_SCOPES]);

    expect((await callTool(app, fullKey, 'mcp_server_create', { name: 'std', transport: 'stdio', command: 'node' })).payload['errorCode']).toBe('forbidden');
    for (const url of [
      'http://127.0.0.1:8080/mcp',
      'http://localhost:3000/mcp',
      'http://169.254.169.254/latest/meta-data',
      'http://192.168.1.10/mcp',
      'http://10.0.0.5/mcp',
      'http://agent-mesh-server.default.svc.cluster.local:5000/mcp',
    ]) {
      const res = await callTool(app, fullKey, 'mcp_server_create', { name: 'priv', transport: 'http', url });
      expect(res.payload['errorCode'], `Expected ${url} to be blocked`).toBe('forbidden');
    }

    await app.ctx.mcpServerStore.create({ name: 'srv-a', scope: 'project', projectId: projA.id, transport: 'http', url: 'https://a.example.com/mcp' });
    await app.ctx.mcpServerStore.create({ name: 'srv-b', scope: 'project', projectId: projB.id, transport: 'http', url: 'https://b.example.com/mcp' });
    const listA = await callTool(app, fullKey, 'mcp_server_list', { projectId: projA.id });
    const names = (listA.payload['servers'] as Array<{ name: string }>).map((s) => s.name);
    expect(names).toContain('srv-a');
    expect(names).not.toContain('srv-b');
  });

  it('enforces Origin header allowlist, batch caps, rate limiting, and readOnly/allowSessionWrites policies', async () => {
    const config = createTestConfig({
      MCP_ALLOWED_ORIGINS: 'https://allowed.example.com',
      MCP_MAX_BATCH_SIZE: '2',
      MCP_AUTH_FAIL_RATE_LIMIT_MAX: '2',
      MCP_RATE_LIMIT_MAX: '3',
      MCP_READ_ONLY: 'true',
    });
    const app = await buildApp({ config });
    apps.push(app);
    const key = await createKey(app, 'RO', [...MCP_KEY_SCOPES]);

    // Disallowed Origin -> 403
    const badOrigin = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { origin: 'https://evil.example.com', authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(badOrigin.statusCode).toBe(403);

    // Allowed Origin -> 200 and readOnly hides write tools
    const listRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { origin: 'https://allowed.example.com', authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(listRes.statusCode).toBe(200);
    const toolNames = ((listRes.json() as JsonRpcResponse).result?.tools ?? []).map((t) => t.name);
    expect(toolNames).toContain('memory_search');
    expect(toolNames).not.toContain('memory_save');

    // Empty batch and oversized batch -> -32600
    const emptyBatch = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      payload: [],
    });
    expect((emptyBatch.json() as JsonRpcResponse).error?.code).toBe(-32600);

    const bigBatch = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      payload: [
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
        { jsonrpc: '2.0', id: 3, method: 'ping' },
      ],
    });
    expect((bigBatch.json() as JsonRpcResponse).error?.code).toBe(-32600);

    // 4th request hits per-key rate limit (max 3) -> 429
    const rateLimited = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 4, method: 'ping' },
    });
    expect(rateLimited.statusCode).toBe(429);
    expect(rateLimited.headers['retry-after']).toBeDefined();

    // Auth-fail limiter triggers 429 after 2 failed attempts without calling verifyKey on 3rd
    let verifyCalls = 0;
    const origVerify = app.ctx.mcpKeyStore.verifyKey.bind(app.ctx.mcpKeyStore);
    app.ctx.mcpKeyStore.verifyKey = async (k: string) => {
      verifyCalls += 1;
      return origVerify(k);
    };
    const badHeaders = { authorization: 'Bearer amm_invalid_key', 'content-type': 'application/json' };
    const f1 = await app.inject({ method: 'POST', url: '/mcp', remoteAddress: '203.0.113.99', headers: badHeaders, payload: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    const f2 = await app.inject({ method: 'POST', url: '/mcp', remoteAddress: '203.0.113.99', headers: badHeaders, payload: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    const f3 = await app.inject({ method: 'POST', url: '/mcp', remoteAddress: '203.0.113.99', headers: badHeaders, payload: { jsonrpc: '2.0', id: 1, method: 'ping' } });
    expect(f1.statusCode).toBe(401);
    expect(f2.statusCode).toBe(401);
    expect(f3.statusCode).toBe(429);
    expect(verifyCalls).toBe(2);
  });

  // -------------------------------------------------------------------------
  // Dashboard analytics / overview tools (read-only DashboardService wrappers)
  // -------------------------------------------------------------------------

  it('serves dashboard_analytics with default 7d range, explicit ranges, and validation errors', async () => {
    const { app } = await setup();
    const key = await createKey(app, 'Dash Analytics', ['sessions:read']);
    const nowMs = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    await app.ctx.usageStore.record({
      providerId: 'prov-dash',
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      createdAt: new Date(nowMs - 5 * dayMs),
    });
    await app.ctx.usageStore.record({
      providerId: 'prov-dash',
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      createdAt: new Date(nowMs - 20 * dayMs),
    });

    const def = await callTool(app, key, 'dashboard_analytics', {});
    expect(def.isError).toBeFalsy();
    expect(def.payload['range']).toBe('7d');
    expect(def.payload['projectId']).toBeNull();
    const defSpan = Date.parse(def.payload['until'] as string) - Date.parse(def.payload['since'] as string);
    expect(defSpan).toBe(7 * dayMs);
    expect((def.payload['kpis'] as { totalTurns: number }).totalTurns).toBe(1);

    const r14 = await callTool(app, key, 'dashboard_analytics', { range: '14d' });
    expect(r14.isError).toBeFalsy();
    expect(r14.payload['range']).toBe('14d');
    const r14Span = Date.parse(r14.payload['until'] as string) - Date.parse(r14.payload['since'] as string);
    expect(r14Span).toBe(14 * dayMs);
    expect((r14.payload['kpis'] as { totalTurns: number }).totalTurns).toBe(1);

    const r30 = await callTool(app, key, 'dashboard_analytics', { range: '30d' });
    expect(r30.payload['range']).toBe('30d');
    expect((r30.payload['kpis'] as { totalTurns: number }).totalTurns).toBe(2);

    const r90 = await callTool(app, key, 'dashboard_analytics', { range: '90d' });
    expect(r90.payload['range']).toBe('90d');
    expect((r90.payload['kpis'] as { totalTurns: number }).totalTurns).toBe(2);

    const invalid = await callTool(app, key, 'dashboard_analytics', { range: '365d' });
    expect(invalid.isError).toBe(true);
    expect(invalid.payload['errorCode']).toBe('validation_error');
  });

  it('trims dashboard_analytics payload to requested sections with metadata, dataQuality, and caveats', async () => {
    const { app } = await setup();
    const key = await createKey(app, 'Dash Sections', ['sessions:read']);

    const res = await callTool(app, key, 'dashboard_analytics', {
      sections: ['kpis', 'shipQuality'],
    });
    expect(res.isError).toBeFalsy();
    expect(res.payload['kpis']).toBeDefined();
    expect(res.payload['shipQuality']).toBeDefined();
    expect(res.payload['costTierByPhase']).toBeUndefined();
    expect(res.payload['reliability']).toBeUndefined();
    expect(res.payload['speedBottlenecks']).toBeUndefined();
    expect(res.payload['modelMatrix']).toBeUndefined();
    // Metadata + envelope are always present.
    expect(res.payload['range']).toBe('7d');
    expect(res.payload['projectId']).toBeNull();
    expect(res.payload['since']).toBeDefined();
    expect(res.payload['until']).toBeDefined();
    expect(res.payload['generatedAt']).toBeDefined();
    expect(res.payload['dataQuality']).toBeDefined();
    expect(res.payload['caveats']).toHaveLength(4);

    // Duplicated sections are deduplicated and still work.
    const dup = await callTool(app, key, 'dashboard_analytics', {
      sections: ['kpis', 'kpis'],
    });
    expect(dup.isError).toBeFalsy();
    expect(dup.payload['kpis']).toBeDefined();
    expect(dup.payload['shipQuality']).toBeUndefined();
  });

  it('reports runnerAttributionCoverage and caveats on dashboard_analytics', async () => {
    const { app } = await setup();
    const key = await createKey(app, 'Dash Coverage', ['sessions:read']);
    const nowMs = Date.now();
    await app.ctx.usageStore.record({
      providerId: 'prov-dash',
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      runnerId: 'runner-1',
      createdAt: new Date(nowMs - 60_000),
    });
    await app.ctx.usageStore.record({
      providerId: 'prov-dash',
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      runnerId: '   ',
      createdAt: new Date(nowMs - 120_000),
    });
    await app.ctx.usageStore.record({
      providerId: 'prov-dash',
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
      createdAt: new Date(nowMs - 180_000),
    });
    // Cancelled turns are excluded from the coverage slice.
    await app.ctx.usageStore.record({
      providerId: 'prov-dash',
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'cancelled',
      runnerId: 'runner-1',
      createdAt: new Date(nowMs - 240_000),
    });

    const res = await callTool(app, key, 'dashboard_analytics', {});
    expect(res.isError).toBeFalsy();
    expect(res.payload['dataQuality']).toEqual({
      runnerAttributionCoverage: {
        totalTurns: 3,
        attributedTurns: 1,
        nullRunnerTurns: 2,
        coveragePct: 33.3,
      },
    });
    const caveats = res.payload['caveats'] as string[];
    expect(caveats).toHaveLength(4);
    expect(caveats.some((c) => c.includes('retryShipRun'))).toBe(true);
    expect(caveats.some((c) => c.includes("pr_review_fixing"))).toBe(true);
  });

  it('scopes dashboard_analytics by projectId and fails closed for project-restricted keys', async () => {
    const { app } = await setup();
    const projA = await app.ctx.projectStore.create({ name: 'Proj A', slug: 'proj-a' });
    const projB = await app.ctx.projectStore.create({ name: 'Proj B', slug: 'proj-b' });
    const sessA = await app.ctx.sessionStore.create({
      projectId: projA.id,
      title: 'A session',
      mode: 'autopilot',
      phase: 'implement',
      status: 'idle',
    });
    const sessB = await app.ctx.sessionStore.create({
      projectId: projB.id,
      title: 'B session',
      mode: 'autopilot',
      phase: 'implement',
      status: 'idle',
    });
    await app.ctx.usageStore.record({
      sessionId: sessA.id,
      providerId: 'prov-dash',
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
    });
    await app.ctx.usageStore.record({
      sessionId: sessB.id,
      providerId: 'prov-dash',
      modelId: 'gpt-5',
      phase: 'implement',
      outcome: 'success',
    });

    const fullKey = await createKey(app, 'Dash Full', ['sessions:read']);
    const scopedA = await callTool(app, fullKey, 'dashboard_analytics', { projectId: projA.id });
    expect(scopedA.isError).toBeFalsy();
    expect(scopedA.payload['projectId']).toBe(projA.id);
    expect((scopedA.payload['kpis'] as { totalTurns: number }).totalTurns).toBe(1);

    // Project-restricted keys fail closed.
    const restricted = await createKey(app, 'Dash Restricted', ['sessions:read'], {
      allowedProjectIds: [projA.id],
    });
    const noProject = await callTool(app, restricted, 'dashboard_analytics', {});
    expect(noProject.isError).toBe(true);
    expect(noProject.payload['errorCode']).toBe('forbidden');

    const wrongProject = await callTool(app, restricted, 'dashboard_analytics', {
      projectId: projB.id,
    });
    expect(wrongProject.isError).toBe(true);
    expect(wrongProject.payload['errorCode']).toBe('forbidden');

    const rightProject = await callTool(app, restricted, 'dashboard_analytics', {
      projectId: projA.id,
    });
    expect(rightProject.isError).toBeFalsy();
    expect((rightProject.payload['kpis'] as { totalTurns: number }).totalTurns).toBe(1);
  });

  it('applies dashboard_overview attention/recentShips limits with validation', async () => {
    const { app } = await setup();
    const key = await createKey(app, 'Dash Overview Limits', ['sessions:read', 'projects:read']);
    const project = await app.ctx.projectStore.create({ name: 'Limits Co', slug: 'limits-co' });
    const scan = await app.ctx.securityStore.createScan({
      projectId: project.id,
      triggerType: 'manual',
      status: 'completed',
    });
    await app.ctx.securityStore.upsertParsedFindings({
      projectId: project.id,
      repoId: null,
      scanId: scan.id,
      findings: Array.from({ length: 30 }, (_, i) => ({
        fingerprint: `fp-${i}`,
        category: 'vuln' as const,
        severity: (i % 2 === 0 ? 'critical' : 'high') as 'critical' | 'high',
        ruleId: `CVE-${i}`,
        title: `Finding ${i}`,
        description: null,
        filePath: 'package.json',
        startLine: i + 1,
        packageName: 'pkg',
        installedVer: '1.0.0',
        fixedVer: '1.0.1',
        redactedSnippet: null,
      })),
    });
    for (let i = 0; i < 15; i++) {
      const session = await app.ctx.sessionStore.create({
        projectId: project.id,
        title: `Ship ${i}`,
        mode: 'autopilot',
        phase: 'ship',
        status: 'idle',
      });
      const run = await app.ctx.shipStore.create({
        sessionId: session.id,
        branchName: `agentmesh/ship-${i}`,
        status: 'completed',
      });
      await app.ctx.shipStore.update(run.id, { mergedAt: new Date(Date.now() - i * 60_000) });
    }

    const def = await callTool(app, key, 'dashboard_overview', {});
    expect(def.isError).toBeFalsy();
    expect(
      (def.payload['attentionQueue'] as Array<{ kind: string }>).filter(
        (item) => item.kind === 'security_finding',
      ),
    ).toHaveLength(25);
    expect(def.payload['recentShips']).toHaveLength(10);
    expect(def.payload['securityIncluded']).toBe(true);

    const custom = await callTool(app, key, 'dashboard_overview', {
      attentionLimit: 30,
      recentShipsLimit: 15,
    });
    expect(
      (custom.payload['attentionQueue'] as Array<{ kind: string }>).filter(
        (item) => item.kind === 'security_finding',
      ),
    ).toHaveLength(30);
    expect(custom.payload['recentShips']).toHaveLength(15);

    const badShips = await callTool(app, key, 'dashboard_overview', { recentShipsLimit: 51 });
    expect(badShips.isError).toBe(true);
    expect(badShips.payload['errorCode']).toBe('validation_error');
    const badAttention = await callTool(app, key, 'dashboard_overview', { attentionLimit: 0 });
    expect(badAttention.isError).toBe(true);
    expect(badAttention.payload['errorCode']).toBe('validation_error');
  });

  it('redacts security data on dashboard_overview unless the key carries projects:read', async () => {
    const { app } = await setup();
    const project = await app.ctx.projectStore.create({ name: 'Sec Co', slug: 'sec-co' });
    const scan = await app.ctx.securityStore.createScan({
      projectId: project.id,
      triggerType: 'manual',
      status: 'completed',
    });
    await app.ctx.securityStore.upsertParsedFindings({
      projectId: project.id,
      repoId: null,
      scanId: scan.id,
      findings: [
        {
          fingerprint: 'fp-crit-1',
          category: 'vuln',
          severity: 'critical',
          ruleId: 'CVE-1',
          title: 'Critical vuln',
          description: null,
          filePath: 'package.json',
          startLine: 1,
          packageName: 'pkg',
          installedVer: '1.0.0',
          fixedVer: '1.0.1',
          redactedSnippet: null,
        },
      ],
    });

    // sessions:read only -> redacted.
    const sessionKey = await createKey(app, 'Dash NoProjects', ['sessions:read']);
    const redacted = await callTool(app, sessionKey, 'dashboard_overview', {});
    expect(redacted.isError).toBeFalsy();
    expect(redacted.payload['securityIncluded']).toBe(false);
    expect(redacted.payload['securityByProject']).toEqual([]);
    expect(
      (redacted.payload['attentionQueue'] as Array<{ kind: string }>).some(
        (item) => item.kind === 'security_finding',
      ),
    ).toBe(false);
    const redactedKpis = redacted.payload['kpis'] as Record<string, unknown>;
    expect(redactedKpis['openFindings']).toBeNull();
    expect(redactedKpis['openFindingsTotal']).toBeNull();
    expect(redactedKpis['criticalFindings']).toBeNull();
    expect(redactedKpis['highFindings']).toBeNull();
    expect(redacted.payload['caveats']).toHaveLength(2);

    // sessions:read + projects:read -> full security data.
    const projectKey = await createKey(app, 'Dash WithProjects', ['sessions:read', 'projects:read']);
    const full = await callTool(app, projectKey, 'dashboard_overview', {});
    expect(full.isError).toBeFalsy();
    expect(full.payload['securityIncluded']).toBe(true);
    expect(full.payload['securityByProject']).not.toEqual([]);
    expect(
      (full.payload['attentionQueue'] as Array<{ kind: string }>).some(
        (item) => item.kind === 'security_finding',
      ),
    ).toBe(true);
    const fullKpis = full.payload['kpis'] as Record<string, unknown>;
    expect(fullKpis['openFindings']).not.toBeNull();
    expect(fullKpis['criticalFindings']).toBe(1);
  });

  it('fails closed for project-restricted keys and missing scopes on dashboard tools', async () => {
    const { app } = await setup();
    const projA = await app.ctx.projectStore.create({ name: 'Proj A', slug: 'proj-a' });

    const restricted = await createKey(app, 'Dash Restricted Overview', ['sessions:read'], {
      allowedProjectIds: [projA.id],
    });
    const overviewDenied = await callTool(app, restricted, 'dashboard_overview', {});
    expect(overviewDenied.isError).toBe(true);
    expect(overviewDenied.payload['errorCode']).toBe('forbidden');

    // A key without sessions:read cannot see or call the dashboard tools.
    const noScope = await createKey(app, 'Dash NoScope', ['memories:read']);
    const listRes = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${noScope}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    const toolNames = (
      (listRes.json() as JsonRpcResponse).result?.tools ?? []
    ).map((t) => t.name);
    expect(toolNames).not.toContain('dashboard_analytics');
    expect(toolNames).not.toContain('dashboard_overview');

    const deniedAnalytics = await callTool(app, noScope, 'dashboard_analytics', {});
    expect(deniedAnalytics.isError).toBe(true);
    expect(deniedAnalytics.payload['errorCode']).toBe('forbidden');
    const deniedOverview = await callTool(app, noScope, 'dashboard_overview', {});
    expect(deniedOverview.isError).toBe(true);
    expect(deniedOverview.payload['errorCode']).toBe('forbidden');
  });

  it('exposes and serves dashboard tools under the readOnly MCP policy', async () => {
    const config = createTestConfig({ MCP_READ_ONLY: 'true' });
    const roApp = await buildApp({ config });
    apps.push(roApp);
    const key = await createKey(roApp, 'RO Dash', [...MCP_KEY_PRESET_SCOPES.read_only]);

    const listRes = await roApp.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    const toolNames = (
      (listRes.json() as JsonRpcResponse).result?.tools ?? []
    ).map((t) => t.name);
    expect(toolNames).toContain('dashboard_analytics');
    expect(toolNames).toContain('dashboard_overview');

    const analytics = await callTool(roApp, key, 'dashboard_analytics', { range: '14d' });
    expect(analytics.isError).toBeFalsy();
    expect(analytics.payload['range']).toBe('14d');
    const overview = await callTool(roApp, key, 'dashboard_overview', {});
    expect(overview.isError).toBeFalsy();
    expect(overview.payload['securityIncluded']).toBe(true);
  });
});

describe('DB-backed multi-client OAuth 2.1 support on /mcp', () => {
  const apps: FastifyInstance[] = [];
  const WEB_ISSUER = 'https://auth.example.com/application/o/agent-mesh/';
  const WEB_AUDIENCE = 'web-client-id';
  const CLIENT_A_ISSUER = 'https://auth.example.com/application/o/agentmesh-mcp-a/';
  const CLIENT_A_AUD = 'mcp-client-a';
  const CLIENT_B_ISSUER = 'https://auth.example.com/application/o/agentmesh-mcp-b/';
  const CLIENT_B_AUD = 'mcp-client-b';

  let webPriv: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  let webJwks: ReturnType<typeof createLocalJWKSet>;
  let mcpPriv: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];
  let mcpJwks: ReturnType<typeof createLocalJWKSet>;

  beforeAll(async () => {
    const webPair = await generateKeyPair('RS256');
    webPriv = webPair.privateKey;
    const webPub = await exportJWK(webPair.publicKey);
    webPub.kid = 'web-key-1';
    webPub.alg = 'RS256';
    webPub.use = 'sig';
    webJwks = createLocalJWKSet({ keys: [webPub] });

    const mcpPair = await generateKeyPair('RS256');
    mcpPriv = mcpPair.privateKey;
    const mcpPub = await exportJWK(mcpPair.publicKey);
    mcpPub.kid = 'mcp-key-1';
    mcpPub.alg = 'RS256';
    mcpPub.use = 'sig';
    mcpJwks = createLocalJWKSet({ keys: [mcpPub] });
  });

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app) await app.close();
    }
  });

  async function signJwt(
    privateKey: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'],
    kid: string,
    issuer: string,
    audience: string,
    claims: Record<string, unknown> = {},
  ): Promise<string> {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(typeof claims['sub'] === 'string' ? claims['sub'] : 'user-1')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(privateKey);
  }

  async function buildOAuthApp(overrides: Partial<NodeJS.ProcessEnv> = {}) {
    const config = createTestConfig({
      OIDC_ISSUER: WEB_ISSUER,
      OIDC_CLIENT_ID: WEB_AUDIENCE,
      MCP_PUBLIC_RESOURCE_URL: 'https://mcp.example.com/mcp',
      ...overrides,
    });
    const app = await buildApp({
      config,
      authOptions: { jwks: webJwks },
      mcpOAuthOptions: { jwks: mcpJwks },
    });
    apps.push(app);
    return app;
  }

  it('serves RFC 9728 metadata from active DB-backed clients, returns 404 when empty, and uses MCP_PUBLIC_RESOURCE_URL on 401', async () => {
    const emptyApp = await buildOAuthApp();
    expect(
      (await emptyApp.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource' }))
        .statusCode,
    ).toBe(404);
    expect(
      (await emptyApp.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/mcp' }))
        .statusCode,
    ).toBe(404);

    await emptyApp.ctx.mcpOAuthClientStore.create({
      name: 'Client A',
      slug: 'agentmesh-mcp-a',
      clientId: CLIENT_A_AUD,
      issuer: CLIENT_A_ISSUER,
      authentikProviderId: 1,
      authentikAppPk: 'app-1',
      redirectUris: ['https://a.example.com/cb'],
      scopes: [...MCP_KEY_PRESET_SCOPES.read_only],
    });

    for (const url of [
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ]) {
      const res = await emptyApp.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      expect(res.json()).toEqual({
        resource: 'https://mcp.example.com/mcp',
        authorization_servers: [CLIENT_A_ISSUER],
        scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
        bearer_methods_supported: ['header'],
      });
    }

    const challenge = await emptyApp.inject({
      method: 'POST',
      url: '/mcp',
      headers: { host: 'evil.example.net' },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(challenge.statusCode).toBe(401);
    expect(challenge.headers['www-authenticate']).toContain(
      'resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it('enforces multi-client isolation, revocation, and cross-token rejection against Web UI and prefixed keys', async () => {
    const app = await buildOAuthApp();
    const clientA = await app.ctx.mcpOAuthClientStore.create({
      name: 'Client A',
      slug: 'agentmesh-mcp-a',
      clientId: CLIENT_A_AUD,
      issuer: CLIENT_A_ISSUER,
      authentikProviderId: 1,
      authentikAppPk: 'app-1',
      redirectUris: ['https://a.example.com/cb'],
      scopes: ['memories:read'],
    });
    await app.ctx.mcpOAuthClientStore.create({
      name: 'Client B',
      slug: 'agentmesh-mcp-b',
      clientId: CLIENT_B_AUD,
      issuer: CLIENT_B_ISSUER,
      authentikProviderId: 2,
      authentikAppPk: 'app-2',
      redirectUris: ['https://b.example.com/cb'],
      scopes: ['memories:read', 'memories:write'],
    });

    const webToken = await signJwt(webPriv, 'web-key-1', WEB_ISSUER, WEB_AUDIENCE, {
      email: 'alice@example.com',
      email_verified: true,
    });
    const tokenA = await signJwt(mcpPriv, 'mcp-key-1', CLIENT_A_ISSUER, CLIENT_A_AUD, {
      email: 'alice@example.com',
      email_verified: true,
    });
    const tokenB = await signJwt(mcpPriv, 'mcp-key-1', CLIENT_B_ISSUER, CLIENT_B_AUD, {
      email: 'alice@example.com',
      email_verified: true,
    });

    // Web UI JWT works on /api/repos, rejected on /mcp.
    expect(
      (await app.inject({ method: 'GET', url: '/api/repos', headers: { authorization: `Bearer ${webToken}` } }))
        .statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/mcp',
          headers: { authorization: `Bearer ${webToken}` },
          payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
        })
      ).statusCode,
    ).toBe(401);

    // MCP JWTs work on /mcp, rejected on /api/repos.
    expect(
      (await app.inject({ method: 'GET', url: '/api/repos', headers: { authorization: `Bearer ${tokenA}` } }))
        .statusCode,
    ).toBe(401);
    const listA = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(listA.statusCode).toBe(200);
    expect(((listA.json() as JsonRpcResponse).result?.tools ?? []).map((t) => t.name)).not.toContain(
      'memory_save',
    );

    const listB = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${tokenB}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(listB.statusCode).toBe(200);
    expect(((listB.json() as JsonRpcResponse).result?.tools ?? []).map((t) => t.name)).toContain(
      'memory_save',
    );

    // Revoking Client A immediately blocks Client A while leaving Client B working.
    await app.ctx.mcpOAuthClientStore.update(clientA.id, { revoked: true });
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/mcp',
          headers: { authorization: `Bearer ${tokenA}` },
          payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/mcp',
          headers: { authorization: `Bearer ${tokenB}` },
          payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
        })
      ).statusCode,
    ).toBe(200);

    // am_... and amr_... tokens remain rejected.
    for (const bad of ['am_fake_inference_key', 'amr_fake_runner_token']) {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/mcp',
            headers: { authorization: `Bearer ${bad}` },
            payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
          })
        ).statusCode,
      ).toBe(401);
    }

    // Existing amm_... keys continue working alongside OAuth.
    const keyRes = await app.inject({
      method: 'POST',
      url: '/api/mcp-keys',
      headers: { authorization: 'Bearer test-api-key' },
      payload: { name: 'Legacy Key', scopes: ['memories:read'] },
    });
    const ammKey = (keyRes.json() as { key: string }).key;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/mcp',
          headers: { authorization: `Bearer ${ammKey}` },
          payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        })
      ).statusCode,
    ).toBe(200);
  });

  it('enforces allowedGroups (403 without lockout) and narrows scopes via groupScopeOverrides without escalating', async () => {
    const app = await buildOAuthApp({ MCP_AUTH_FAIL_RATE_LIMIT_MAX: '2' });
    await app.ctx.mcpOAuthClientStore.create({
      name: 'Client A',
      slug: 'agentmesh-mcp-a',
      clientId: CLIENT_A_AUD,
      issuer: CLIENT_A_ISSUER,
      authentikProviderId: 1,
      authentikAppPk: 'app-1',
      redirectUris: ['https://a.example.com/cb'],
      scopes: ['memories:read', 'memories:write'],
      allowedGroups: ['allowed-group'],
      groupScopeOverrides: {
        // Attempted escalation to mcp_servers:write must be clamped to client ceiling.
        'readonly-group': ['memories:read', 'mcp_servers:write'],
      },
    });

    const wrongGroup = await signJwt(mcpPriv, 'mcp-key-1', CLIENT_A_ISSUER, CLIENT_A_AUD, {
      groups: ['other-group'],
    });
    const narrowed = await signJwt(mcpPriv, 'mcp-key-1', CLIENT_A_ISSUER, CLIENT_A_AUD, {
      groups: ['allowed-group', 'readonly-group'],
    });

    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({
        method: 'POST',
        url: '/mcp',
        remoteAddress: '198.51.100.77',
        headers: { authorization: `Bearer ${wrongGroup}` },
        payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
      });
      expect(res.statusCode).toBe(403);
    }

    const ok = await app.inject({
      method: 'POST',
      url: '/mcp',
      remoteAddress: '198.51.100.77',
      headers: { authorization: `Bearer ${narrowed}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    expect(ok.statusCode).toBe(200);
    const toolNames = ((ok.json() as JsonRpcResponse).result?.tools ?? []).map((t) => t.name);
    expect(toolNames).toContain('memory_search');
    expect(toolNames).not.toContain('memory_save');
    expect(toolNames).not.toContain('mcp_server_create');

    // Updating allowedGroups via PATCH must take effect immediately (no stale verifier cache).
    const clients = await app.ctx.mcpOAuthClientStore.list();
    const clientId = clients[0]!.id;
    const tighten = await app.inject({
      method: 'PATCH',
      url: `/api/mcp-oauth-clients/${clientId}`,
      headers: { authorization: 'Bearer test-api-key' },
      payload: { allowedGroups: ['other-group'] },
    });
    expect(tighten.statusCode).toBe(200);

    const nowDenied = await app.inject({
      method: 'POST',
      url: '/mcp',
      remoteAddress: '198.51.100.78',
      headers: { authorization: `Bearer ${narrowed}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(nowDenied.statusCode).toBe(403);

    const nowAllowed = await app.inject({
      method: 'POST',
      url: '/mcp',
      remoteAddress: '198.51.100.78',
      headers: { authorization: `Bearer ${wrongGroup}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
    });
    expect(nowAllowed.statusCode).toBe(200);
  });

  it('inherits OIDC_ALLOWED_EMAILS (with email_verified) and OIDC_ALLOWED_GROUPS when a client omits allowedGroups', async () => {
    const app = await buildOAuthApp({
      OIDC_ALLOWED_EMAILS: 'alice@example.com',
      OIDC_ALLOWED_GROUPS: 'global-allowed',
    });
    const clientNoGroups = await app.ctx.mcpOAuthClientStore.create({
      name: 'Client Global Inherit',
      slug: 'agentmesh-mcp-global',
      clientId: CLIENT_A_AUD,
      issuer: CLIENT_A_ISSUER,
      authentikProviderId: 10,
      authentikAppPk: 'app-10',
      redirectUris: ['https://a.example.com/cb'],
      scopes: ['memories:read'],
    });

    const callMcp = async (claims: Record<string, unknown>) => {
      const token = await signJwt(mcpPriv, 'mcp-key-1', CLIENT_A_ISSUER, CLIENT_A_AUD, claims);
      return app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: `Bearer ${token}` },
        payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
      });
    };

    // Unverified email matching OIDC_ALLOWED_EMAILS -> 403
    expect(
      (await callMcp({ email: 'alice@example.com', email_verified: false, groups: ['global-allowed'] })).statusCode,
    ).toBe(403);
    // Verified email not in OIDC_ALLOWED_EMAILS -> 403
    expect(
      (await callMcp({ email: 'mallory@example.com', email_verified: true, groups: ['global-allowed'] })).statusCode,
    ).toBe(403);
    // Verified allowed email missing OIDC_ALLOWED_GROUPS -> 403
    expect(
      (await callMcp({ email: 'alice@example.com', email_verified: true, groups: ['other'] })).statusCode,
    ).toBe(403);
    // Verified allowed email in OIDC_ALLOWED_GROUPS -> 200
    expect(
      (await callMcp({ email: 'alice@example.com', email_verified: true, groups: ['global-allowed'] })).statusCode,
    ).toBe(200);

    // Explicit per-client allowedGroups overrides global group list, while email allowlist still applies.
    await app.ctx.mcpOAuthClientStore.update(clientNoGroups.id, {
      allowedGroups: ['client-specific'],
    });
    expect(
      (await callMcp({ email: 'alice@example.com', email_verified: true, groups: ['global-allowed'] })).statusCode,
    ).toBe(403);
    expect(
      (await callMcp({ email: 'alice@example.com', email_verified: true, groups: ['client-specific'] })).statusCode,
    ).toBe(200);
    expect(
      (await callMcp({ email: 'mallory@example.com', email_verified: true, groups: ['client-specific'] })).statusCode,
    ).toBe(403);
  });

  it('rejects creating an OAuth client matching the Web UI provider', async () => {
    const app = await buildOAuthApp();
    await expect(
      app.ctx.mcpOAuthClientStore.create({
        name: 'Conflict',
        slug: 'agentmesh-mcp-conflict',
        clientId: WEB_AUDIENCE,
        issuer: WEB_ISSUER.replace(/\/$/, ''),
        authentikProviderId: 99,
        authentikAppPk: 'app-99',
        redirectUris: ['https://example.com/cb'],
        scopes: ['memories:read'],
      }),
    ).rejects.toThrow(/must differ from the Web UI OIDC provider/);
  });
});
describe('planning handoff & guardrail tools (POST /mcp)', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app) await app.close();
    }
  });

  const setupWith = async (
    configOverrides: Partial<NodeJS.ProcessEnv> = {},
    deps: Parameters<typeof buildApp>[0] = {},
  ): Promise<FastifyInstance> => {
    const app = await buildApp({ config: createTestConfig(configOverrides), ...deps });
    apps.push(app);
    return app;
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

  /** Projects A/B each with one linked repo, plus a planner key scoped to A. */
  const setupFixtures = async (app: FastifyInstance) => {
    const projA = await app.ctx.projectStore.create({ name: 'Plan A', slug: 'plan-a' });
    const projB = await app.ctx.projectStore.create({ name: 'Plan B', slug: 'plan-b' });
    const repoA = await app.ctx.repoStore.create({
      name: 'Repo A',
      cloneUrl: 'https://github.com/org/repo-a.git',
    });
    const repoB = await app.ctx.repoStore.create({
      name: 'Repo B',
      cloneUrl: 'https://github.com/org/repo-b.git',
    });
    await app.ctx.projectStore.linkRepo(projA.id, repoA.id, true);
    await app.ctx.projectStore.linkRepo(projB.id, repoB.id, true);
    const plannerKey = await createKey(app, 'Planner', [...MCP_KEY_PRESET_SCOPES.planner], {
      allowedProjectIds: [projA.id],
    });
    return { projA, projB, repoA, repoB, plannerKey };
  };

  it('session_create_grill rejects cross-project repoIds and slash-command prompts', async () => {
    const app = await setupWith();
    const { projA, projB, repoA, repoB, plannerKey } = await setupFixtures(app);

    // Cross-project repo attachment is forbidden (review blocking issue #1).
    const bypass = await callTool(app, plannerKey, 'session_create_grill', {
      projectId: projA.id,
      repoId: repoB.id,
      title: 'Bypass',
      prompt: 'Plan something',
    });
    expect(bypass.isError).toBe(true);
    expect(bypass.payload['errorCode']).toBe('forbidden');

    // /patch flips grill_me → autopilot/implement; all slash prompts are blocked.
    for (const prompt of ['/patch ship it now', '/ship merge', '/grill-me start']) {
      const res = await callTool(app, plannerKey, 'session_create_grill', {
        projectId: projA.id,
        title: 'Escape',
        prompt,
      });
      expect(res.isError).toBe(true);
      expect(res.payload['errorCode']).toBe('validation_error');
    }

    // Project outside the key allowlist and unknown projects are rejected.
    const outside = await callTool(app, plannerKey, 'session_create_grill', {
      projectId: projB.id,
      title: 'Outside',
      prompt: 'Plan something',
    });
    expect(outside.isError).toBe(true);
    expect(outside.payload['errorCode']).toBe('forbidden');

    const fullKey = await createKey(app, 'Full', [...MCP_KEY_SCOPES]);
    const missing = await callTool(app, fullKey, 'session_create_grill', {
      projectId: 'no-such-project',
      title: 'Missing',
      prompt: 'Plan something',
    });
    expect(missing.isError).toBe(true);
    expect(missing.payload['errorCode']).toBe('not_found');

    expect(repoA.id).toBeTruthy();
  });

  it('session_create_grill creates a grill_me session bound to the linked repo and attaches artifacts', async () => {
    const app = await setupWith();
    const { projA, repoA, plannerKey } = await setupFixtures(app);

    // Pre-create an artifact to attach via the planning handoff.
    const artifact = await callTool(app, plannerKey, 'artifact_create', {
      projectId: projA.id,
      title: 'spec.md',
      content: '# Feature spec\n\nGrounded brief.',
    });
    expect(artifact.isError).toBeFalsy();
    const artifactId = artifact.payload['artifactId'] as string;

    const created = await callTool(app, plannerKey, 'session_create_grill', {
      projectId: projA.id,
      repoId: repoA.id,
      title: 'Gemini handoff: feature brief',
      prompt: 'Here is the grounded research brief. Ask clarifying questions.',
      artifactIds: [artifactId],
    });
    expect(created.isError).toBeFalsy();
    const session = created.payload['session'] as {
      id: string;
      mode: string;
      phase: string;
      projectId: string | null;
      repoId: string | null;
    };
    expect(session.mode).toBe('grill_me');
    expect(session.phase).toBe('grill_me');
    expect(session.projectId).toBe(projA.id);
    expect(session.repoId).toBe(repoA.id);
    expect(created.payload['attachedArtifactIds']).toEqual([artifactId]);

    // Unknown artifact ids are rejected.
    const badArtifact = await callTool(app, plannerKey, 'session_create_grill', {
      projectId: projA.id,
      title: 'Bad artifact',
      prompt: 'Plan something',
      artifactIds: ['no-such-artifact'],
    });
    expect(badArtifact.isError).toBe(true);
    expect(badArtifact.payload['errorCode']).toBe('validation_error');

    // Omitted repoId falls back to the project's primary linked repo.
    const defaulted = await callTool(app, plannerKey, 'session_create_grill', {
      projectId: projA.id,
      title: 'Default repo',
      prompt: 'Plan something',
    });
    expect(defaulted.isError).toBeFalsy();
    const defaultedSession = defaulted.payload['session'] as { repoId: string | null };
    expect(defaultedSession.repoId).toBe(repoA.id);

    // session_summary reads the created planning session back.
    const summary = await callTool(app, plannerKey, 'session_summary', {
      sessionId: session.id,
    });
    expect(summary.isError).toBeFalsy();
    expect(summary.payload['sessionId']).toBe(session.id);
    expect(summary.payload['mode']).toBe('grill_me');
  });

  it('session_create_grill is forbidden when MCP_ALLOW_SESSION_WRITES=false', async () => {
    const app = await setupWith({ MCP_ALLOW_SESSION_WRITES: 'false' });
    const { projA, plannerKey } = await setupFixtures(app);
    const res = await callTool(app, plannerKey, 'session_create_grill', {
      projectId: projA.id,
      title: 'Should fail',
      prompt: 'Plan something',
    });
    expect(res.isError).toBe(true);
    expect(res.payload['errorCode']).toBe('forbidden');
  });

  it('artifact_create/list/get round-trip with scope and project validation', async () => {
    const app = await setupWith();
    const { projA, projB, plannerKey } = await setupFixtures(app);

    const created = await callTool(app, plannerKey, 'artifact_create', {
      projectId: projA.id,
      title: 'plan.md',
      content: '# Plan\n\nStep one.',
    });
    expect(created.isError).toBeFalsy();
    expect(created.payload['name']).toBe('plan.md');
    expect(created.payload['projectId']).toBe(projA.id);

    const listed = await callTool(app, plannerKey, 'artifact_list', {
      projectId: projA.id,
      includeContent: true,
    });
    expect(listed.isError).toBeFalsy();
    const artifacts = listed.payload['artifacts'] as Array<{ name: string; content?: string }>;
    expect(artifacts.map((a) => a.name)).toContain('plan.md');
    expect(artifacts.find((a) => a.name === 'plan.md')?.content).toContain('Step one.');

    const fetched = await callTool(app, plannerKey, 'artifact_get', {
      projectId: projA.id,
      name: 'plan.md',
    });
    expect(fetched.isError).toBeFalsy();
    expect((fetched.payload['artifact'] as { content: string }).content).toContain('Step one.');

    // Cross-project writes and reads are forbidden for the scoped key.
    for (const [tool, args] of [
      ['artifact_create', { projectId: projB.id, title: 'x', content: 'y' }],
      ['artifact_list', { projectId: projB.id }],
      ['artifact_get', { projectId: projB.id, name: 'plan.md' }],
    ] as const) {
      const res = await callTool(app, plannerKey, tool, args);
      expect(res.isError).toBe(true);
      expect(res.payload['errorCode']).toBe('forbidden');
    }

    // Unknown project → not_found (unrestricted key passes the allowlist).
    const fullKey = await createKey(app, 'Full', [...MCP_KEY_SCOPES]);
    const missing = await callTool(app, fullKey, 'artifact_create', {
      projectId: 'no-such-project',
      title: 'x',
      content: 'y',
    });
    expect(missing.isError).toBe(true);
    expect(missing.payload['errorCode']).toBe('not_found');

    // Tools gated on sessions:plan are invisible/forbidden to read-only keys.
    const roKey = await createKey(app, 'RO', [...MCP_KEY_PRESET_SCOPES.read_only]);
    const ro = await callTool(app, roKey, 'artifact_create', {
      projectId: projA.id,
      title: 'x',
      content: 'y',
    });
    expect(ro.isError).toBe(true);
    expect(ro.payload['errorCode']).toBe('forbidden');
  });

  it('memory_upsert enforces memory_save guardrails on both create and update paths', async () => {
    const app = await setupWith();
    const { projA, projB, plannerKey } = await setupFixtures(app);

    const fullKey = await createKey(app, 'Full', [...MCP_KEY_SCOPES]);

    // Project-scoped keys cannot touch global memories at all.
    const scopedGlobal = await callTool(app, plannerKey, 'memory_upsert', {
      title: 'Global fact',
      content: 'Deploy script lives in scripts/deploy.sh',
    });
    expect(scopedGlobal.isError).toBe(true);
    expect(scopedGlobal.payload['errorCode']).toBe('forbidden');

    // Global create works for unrestricted keys and is agent-attributed, never pinned.
    const global = await callTool(app, fullKey, 'memory_upsert', {
      title: 'Global fact',
      content: 'Deploy script lives in scripts/deploy.sh',
    });
    expect(global.isError).toBeFalsy();
    expect(global.payload['action']).toBe('created');
    const globalMemory = global.payload['memory'] as {
      id: string;
      scope: string;
      source: string;
      pinned: boolean;
    };
    expect(globalMemory.scope).toBe('global');
    expect(globalMemory.source).toBe('agent');
    expect(globalMemory.pinned).toBe(false);

    // Project scope requires a projectId (review blocking issue #2).
    const noProject = await callTool(app, plannerKey, 'memory_upsert', {
      title: 'Bad scope',
      content: 'x',
      scope: 'project',
    });
    expect(noProject.isError).toBe(true);
    expect(noProject.payload['errorCode']).toBe('validation_error');

    // Cross-project create is forbidden; unknown project is not_found.
    const crossProject = await callTool(app, plannerKey, 'memory_upsert', {
      title: 'Cross',
      content: 'x',
      scope: 'project',
      projectId: projB.id,
    });
    expect(crossProject.isError).toBe(true);
    expect(crossProject.payload['errorCode']).toBe('forbidden');

    const missingProject = await callTool(app, fullKey, 'memory_upsert', {
      title: 'Missing',
      content: 'x',
      scope: 'project',
      projectId: 'no-such-project',
    });
    expect(missingProject.isError).toBe(true);
    expect(missingProject.payload['errorCode']).toBe('not_found');

    // Allowed project create succeeds with the projectId attached.
    const project = await callTool(app, plannerKey, 'memory_upsert', {
      title: 'Project fact',
      content: 'x',
      scope: 'project',
      projectId: projA.id,
    });
    expect(project.isError).toBeFalsy();
    expect((project.payload['memory'] as { projectId: string | null }).projectId).toBe(projA.id);

    // Update path works for title/content...
    const updated = await callTool(app, fullKey, 'memory_upsert', {
      id: globalMemory.id,
      title: 'Global fact v2',
    });
    expect(updated.isError).toBeFalsy();
    expect(updated.payload['action']).toBe('updated');
    expect((updated.payload['memory'] as { title: string }).title).toBe('Global fact v2');

    // ...but scope/projectId reassignment is an explicit error, not ignored.
    const reassign = await callTool(app, fullKey, 'memory_upsert', {
      id: globalMemory.id,
      scope: 'project',
      projectId: projA.id,
    });
    expect(reassign.isError).toBe(true);
    expect(reassign.payload['errorCode']).toBe('validation_error');

    // pinned/source are never accepted, on either path.
    const pinned = await callTool(app, plannerKey, 'memory_upsert', {
      title: 'Pinned',
      content: 'x',
      pinned: true,
    });
    expect(pinned.isError).toBe(true);
    expect(pinned.payload['errorCode']).toBe('forbidden');
    const userSource = await callTool(app, plannerKey, 'memory_upsert', {
      id: globalMemory.id,
      source: 'user',
    });
    expect(userSource.isError).toBe(true);
    expect(userSource.payload['errorCode']).toBe('forbidden');
  });

  it('security_finding_list honors project scoping', async () => {
    const app = await setupWith();
    const { projA, projB, plannerKey } = await setupFixtures(app);

    const empty = await callTool(app, plannerKey, 'security_finding_list', {
      projectId: projA.id,
    });
    expect(empty.isError).toBeFalsy();
    expect(empty.payload['findings']).toEqual([]);
    expect(empty.payload['total']).toBe(0);

    const cross = await callTool(app, plannerKey, 'security_finding_list', {
      projectId: projB.id,
    });
    expect(cross.isError).toBe(true);
    expect(cross.payload['errorCode']).toBe('forbidden');
  });

  it('repo_list_files/repo_read_file proxy the runner RPC with project scoping', async () => {
    const listCalls: Array<Record<string, unknown>> = [];
    const readCalls: Array<Record<string, unknown>> = [];
    const fakeDispatcher = {
      listRepoFiles: async (params: Record<string, unknown>) => {
        listCalls.push(params);
        return {
          type: 'repo_list_files_result',
          requestId: 'test',
          ok: true,
          ref: 'origin/main',
          resolvedCommit: 'a'.repeat(40),
          entries: [
            { path: 'README.md', kind: 'file', sizeBytes: 12 },
            { path: 'src', kind: 'dir' },
          ],
          truncated: false,
          omittedSecretCount: 1,
          error: null,
        };
      },
      readRepoFile: async (params: Record<string, unknown>) => {
        readCalls.push(params);
        return {
          type: 'repo_read_file_result',
          requestId: 'test',
          ok: true,
          ref: 'origin/main',
          resolvedCommit: 'a'.repeat(40),
          path: params['path'],
          content: '# Hello\n',
          totalLines: 2,
          startLine: 1,
          endLine: 1,
          sizeBytes: 8,
          truncated: false,
          isBinary: false,
          error: null,
        };
      },
    } as unknown as import('../runner/runner-hub.js').RunnerDispatcher;

    const app = await setupWith({}, { runnerDispatcher: fakeDispatcher });
    const { projA, repoA, repoB, plannerKey } = await setupFixtures(app);

    const listed = await callTool(app, plannerKey, 'repo_list_files', {
      repoId: repoA.id,
      path: 'src',
    });
    expect(listed.isError).toBeFalsy();
    expect((listed.payload['entries'] as unknown[]).map((e) => (e as { path: string }).path)).toEqual([
      'README.md',
      'src',
    ]);
    expect(listCalls[0]).toMatchObject({ repoSlug: 'repo-a', path: 'src' });

    const read = await callTool(app, plannerKey, 'repo_read_file', {
      repoId: repoA.id,
      path: 'README.md',
      startLine: 1,
      endLine: 1,
    });
    expect(read.isError).toBeFalsy();
    expect(read.payload['content']).toBe('# Hello\n');
    expect(readCalls[0]).toMatchObject({ path: 'README.md', startLine: 1, endLine: 1 });

    // Secret paths are rejected server-side before the RPC leaves.
    const secret = await callTool(app, plannerKey, 'repo_read_file', {
      repoId: repoA.id,
      path: '.env',
    });
    expect(secret.isError).toBe(true);
    expect(secret.payload['errorCode']).toBe('forbidden');

    // Repo outside the key's allowed projects is forbidden.
    const cross = await callTool(app, plannerKey, 'repo_list_files', { repoId: repoB.id });
    expect(cross.isError).toBe(true);
    expect(cross.payload['errorCode']).toBe('forbidden');

    // Tools gated on projects:read are forbidden to sessions-only keys.
    const sessKey = await createKey(app, 'Sessions', ['sessions:read']);
    const denied = await callTool(app, sessKey, 'repo_list_files', { repoId: repoA.id });
    expect(denied.isError).toBe(true);
    expect(denied.payload['errorCode']).toBe('forbidden');

    expect(projA.id).toBeTruthy();
  });

  it('enforces scopes, policy.readOnly, allowSessionWrites independence, and strict project isolation on ephemeral_db_* tools', async () => {
    const fakeClient: EphemeralDbAdminClient = {
      async query() {
        return { rows: [] };
      },
    };
    const fakeDriver: EphemeralDbAdminDriver = {
      ping: vi.fn(async () => true),
      withAdminClient: (fn) => fn(fakeClient),
      withDatabaseClient: (_db, fn) => fn(fakeClient),
      close: vi.fn(async () => undefined),
    };
    const ephStore = new InMemoryEphemeralDbStore();
    const ephService = new EphemeralDbService({
      config: {
        adminUrl: 'postgresql://prov:pw@ephemeral-pg.test.svc.cluster.local:5432/ephemeral_admin',
        controlPlaneDatabaseUrl: 'postgresql://app:pw@prod-pg.svc.cluster.local:5432/agentmesh',
        allowedHosts: ['ephemeral-pg.test.svc.cluster.local:5432'],
        inClusterHost: 'ephemeral-pg.test.svc.cluster.local',
        inClusterPort: 5432,
        inClusterSslmode: 'require',
        lanHost: '192.168.1.50',
        lanPort: 5432,
        lanSslmode: 'require',
        defaultTtlMinutes: 60,
        maxTtlMinutes: 240,
        sessionIdleTtlMinutes: 1440,
        maxGlobalLeases: 10,
        maxSessionLeases: 3,
        maxProjectLeases: 10,
        orphanGraceMs: 300_000,
        maxDropAttempts: 5,
      },
      store: ephStore,
      driver: fakeDriver,
    });

    const app = await buildApp({
      config: createTestConfig({ MCP_ALLOW_SESSION_WRITES: 'false' }),
      ephemeralDbStore: ephStore,
      ephemeralDbService: ephService,
    });
    apps.push(app);
    await app.ready();

    const projA = await app.ctx.projectStore.create({ name: 'Budget App' });
    const projB = await app.ctx.projectStore.create({ name: 'Other App' });

    const scopedKey = await createKey(app, 'Budget DB Key', ['ephemeral_db:read', 'ephemeral_db:write'], {
      allowedProjectIds: [projA.id],
    });
    const readOnlyKey = await createKey(app, 'RO DB Key', ['ephemeral_db:read'], {
      allowedProjectIds: [projA.id],
    });

    // Project-scoped key cannot create unscoped (null projectId) DB
    const unscopedDenied = await callTool(app, scopedKey, 'ephemeral_db_create', {});
    expect(unscopedDenied.isError).toBe(true);
    expect(unscopedDenied.payload['errorCode']).toBe('forbidden');

    // Works even when MCP_ALLOW_SESSION_WRITES=false
    const createdA = await callTool(app, scopedKey, 'ephemeral_db_create', { projectId: projA.id });
    expect(createdA.isError).toBeFalsy();
    const leaseId = String(createdA.payload['leaseId']);
    expect(String(createdA.payload['databaseUrl'])).toContain('sslmode=require');

    // Cross-project create/list/status denied
    const crossCreate = await callTool(app, scopedKey, 'ephemeral_db_create', { projectId: projB.id });
    expect(crossCreate.isError).toBe(true);
    expect(crossCreate.payload['errorCode']).toBe('forbidden');

    // List never leaks credentials
    const listRes = await callTool(app, readOnlyKey, 'ephemeral_db_list', {});
    expect(listRes.isError).toBeFalsy();
    const listText = JSON.stringify(listRes.payload);
    expect(listText).not.toContain('databaseUrl');
    expect(listText).not.toContain('pw');

    // Status scopes active count and redacts global orphansDetected for restricted keys
    const statusRes = await callTool(app, readOnlyKey, 'ephemeral_db_status', {});
    expect(statusRes.isError).toBeFalsy();
    expect(statusRes.payload['activeLeases']).toBe(1);
    expect(statusRes.payload['orphansDetected']).toBeNull();

    // Extend & drop work for owning project key
    const extRes = await callTool(app, scopedKey, 'ephemeral_db_extend', {
      leaseId,
      extendMinutes: 30,
    });
    expect(extRes.isError).toBeFalsy();

    const dropRes = await callTool(app, scopedKey, 'ephemeral_db_drop', { leaseId });
    expect(dropRes.isError).toBeFalsy();
    expect(dropRes.payload['status']).toBe('dropped');

    // Read-only key cannot create
    const roCreate = await callTool(app, readOnlyKey, 'ephemeral_db_create', { projectId: projA.id });
    expect(roCreate.isError).toBe(true);
    expect(roCreate.payload['errorCode']).toBe('forbidden');

    // Server-wide MCP_READ_ONLY=true hides write tools
    const roApp = await buildApp({
      config: createTestConfig({ MCP_READ_ONLY: 'true' }),
      ephemeralDbStore: ephStore,
      ephemeralDbService: ephService,
    });
    apps.push(roApp);
    await roApp.ready();
    const roAppKey = await createKey(roApp, 'Full on RO', ['ephemeral_db:read', 'ephemeral_db:write']);
    const roListRes = await roApp.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${roAppKey}`, 'content-type': 'application/json' },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    const roToolNames = ((roListRes.json() as JsonRpcResponse).result?.tools ?? []).map((t) => t.name);
    expect(roToolNames).toContain('ephemeral_db_list');
    expect(roToolNames).toContain('ephemeral_db_status');
    expect(roToolNames).not.toContain('ephemeral_db_create');
    expect(roToolNames).not.toContain('ephemeral_db_drop');
    expect(roToolNames).not.toContain('ephemeral_db_extend');
  });
});
