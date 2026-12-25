import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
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
    // +session_summary, repo_list_files, repo_read_file, artifact_list,
    // artifact_get, security_finding_list (all projects:read/sessions:read).
    expect(roTools).toHaveLength(16);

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
    // +6 read-scope tools +memory_upsert (memories:write); no sessions:plan tools.
    expect(agentTools).not.toContain('session_create_grill');
    expect(agentTools).not.toContain('artifact_create');
    expect(agentTools).toHaveLength(23);

    const full = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: await headersFor([...MCP_KEY_SCOPES], 'Full'),
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    // Full preset holds every scope, including sessions:plan (session_create_grill,
    // artifact_create) — 31 tools total.
    expect(((full.json() as JsonRpcResponse).result?.tools ?? [])).toHaveLength(31);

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