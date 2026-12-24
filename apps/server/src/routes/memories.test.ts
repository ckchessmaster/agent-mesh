import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../config.js';
import { loadConfig } from '../config.js';
import { buildApp } from '../app.js';
import { createMemoryTurnToken } from '../memories/memory-token.js';
import { deriveSubkey } from '../security/crypto.js';
import type { FastifyInstance } from 'fastify';

function createTestConfig(overrides: Partial<NodeJS.ProcessEnv> = {}): AppConfig {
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

const API_KEY_HEADER = { 'X-Api-Key': 'test-api-key' };

async function buildTestApp(): Promise<{ app: FastifyInstance; config: AppConfig }> {
  const config = createTestConfig();
  const app = await buildApp({ config });
  return { app, config };
}

function makeTurnToken(
  config: AppConfig,
  overrides: { sessionId?: string; projectId?: string | null; turnId?: string; ttlMs?: number } = {},
): string {
  return createMemoryTurnToken(
    deriveSubkey(config.masterEncryptionKey, 'agentmesh-memory-turn-token-v1'),
    {
      sessionId: overrides.sessionId ?? 'sess-runner-1',
      projectId: overrides.projectId === undefined ? 'proj-1' : overrides.projectId,
      turnId: overrides.turnId ?? 'turn-1',
    },
    overrides.ttlMs !== undefined ? { ttlMs: overrides.ttlMs } : {},
  );
}

async function seedMemory(
  app: FastifyInstance,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/memories',
    headers: API_KEY_HEADER,
    payload: body,
  });
  expect(res.statusCode).toBe(201);
  return res.json().memory as Record<string, unknown>;
}

async function seedProject(app: FastifyInstance, name: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: API_KEY_HEADER,
    payload: { name },
  });
  expect(res.statusCode).toBe(201);
  return (res.json() as { project: { id: string } }).project.id;
}

describe('Memory routes', () => {
  it('requires API auth for user management routes', async () => {
    const { app } = await buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/api/memories' });
    expect(res.statusCode).toBe(401);
    await app.close();
  });

  it('supports user CRUD with scope filters, tags, and search', async () => {
    const { app } = await buildTestApp();
    const proj1 = await seedProject(app, 'Project One');

    const globalMem = await seedMemory(app, {
      scope: 'global',
      title: 'Prefers pnpm',
      content: 'This repo uses pnpm workspaces, not npm.',
      category: 'preference',
      tags: ['node', 'package-manager'],
    });
    const projectMem = await seedMemory(app, {
      scope: 'project',
      projectId: proj1,
      title: 'Deploy with helm',
      content: 'Run helm upgrade -i agentmesh deploy/helm/agent-mesh.',
      category: 'workflow',
      tags: ['deploy'],
    });

    // List all
    const list = await app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: API_KEY_HEADER,
    });
    expect(list.statusCode).toBe(200);
    const listBody = list.json() as { memories: unknown[]; total: number };
    expect(listBody.total).toBe(2);

    // Scope filter
    const globalOnly = await app.inject({
      method: 'GET',
      url: '/api/memories?scope=global',
      headers: API_KEY_HEADER,
    });
    expect((globalOnly.json() as { memories: unknown[] }).memories).toHaveLength(1);

    // Project-scoped query includes global + that project
    const projScoped = await app.inject({
      method: 'GET',
      url: `/api/memories?projectId=${proj1}`,
      headers: API_KEY_HEADER,
    });
    expect((projScoped.json() as { memories: unknown[] }).memories).toHaveLength(2);

    // Tag filter
    const tagged = await app.inject({
      method: 'GET',
      url: '/api/memories?tag=deploy',
      headers: API_KEY_HEADER,
    });
    const taggedBody = tagged.json() as { memories: Array<{ id: string }> };
    expect(taggedBody.memories.map((m) => m.id)).toEqual([projectMem['id']]);

    // Pinned filter
    await app.inject({
      method: 'PATCH',
      url: `/api/memories/${globalMem['id']}`,
      headers: API_KEY_HEADER,
      payload: { pinned: true },
    });
    const pinnedOnly = await app.inject({
      method: 'GET',
      url: '/api/memories?pinned=true',
      headers: API_KEY_HEADER,
    });
    expect((pinnedOnly.json() as { memories: unknown[] }).memories).toHaveLength(1);

    // Full-text search (in-memory fallback path)
    const search = await app.inject({
      method: 'GET',
      url: `/api/memories?q=${encodeURIComponent('helm upgrade')}`,
      headers: API_KEY_HEADER,
    });
    const searchBody = search.json() as { memories: Array<{ id: string }> };
    expect(searchBody.memories.map((m) => m.id)).toEqual([projectMem['id']]);

    // Get by id
    const one = await app.inject({
      method: 'GET',
      url: `/api/memories/${projectMem['id']}`,
      headers: API_KEY_HEADER,
    });
    expect(one.statusCode).toBe(200);
    expect((one.json() as { memory: { id: string } }).memory.id).toBe(projectMem['id']);

    // User-created memories are always source=user
    expect(globalMem['source']).toBe('user');

    // Delete
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/memories/${projectMem['id']}`,
      headers: API_KEY_HEADER,
    });
    expect(del.statusCode).toBe(200);
    const gone = await app.inject({
      method: 'GET',
      url: `/api/memories/${projectMem['id']}`,
      headers: API_KEY_HEADER,
    });
    expect(gone.statusCode).toBe(404);

    await app.close();
  });

  it('rejects invalid memory scope combinations', async () => {
    const { app } = await buildTestApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/memories',
      headers: API_KEY_HEADER,
      payload: { scope: 'project', title: 'Missing project', content: 'x' },
    });
    expect(res.statusCode).toBe(400);
    await app.close();
  });

  it('requires a turn token on runner memory routes', async () => {
    const { app } = await buildTestApp();

    const noToken = await app.inject({ method: 'GET', url: '/api/runner/memories/search' });
    expect(noToken.statusCode).toBe(401);

    const badToken = await app.inject({
      method: 'GET',
      url: '/api/runner/memories/search',
      headers: { Authorization: 'Bearer not-a-real-token' },
    });
    expect(badToken.statusCode).toBe(401);

    await app.close();
  });

  it('scopes runner search to the turn token project + global memories', async () => {
    const { app, config } = await buildTestApp();
    const proj1 = await seedProject(app, 'Project One');
    const proj2 = await seedProject(app, 'Project Two');

    await seedMemory(app, { scope: 'global', title: 'Global fact', content: 'applies everywhere' });
    await seedMemory(app, {
      scope: 'project',
      projectId: proj1,
      title: 'Proj 1 fact',
      content: 'only for project one',
    });
    await seedMemory(app, {
      scope: 'project',
      projectId: proj2,
      title: 'Proj 2 secret-ish',
      content: 'only for project two',
    });

    const token = makeTurnToken(config, { projectId: proj1 });
    const res = await app.inject({
      method: 'GET',
      url: '/api/runner/memories/search',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { memories: Array<{ title: string; projectId: string | null }> };
    const titles = body.memories.map((m) => m.title).sort();
    expect(titles).toEqual(['Global fact', 'Proj 1 fact']);

    // Global-only scope
    const globalRes = await app.inject({
      method: 'GET',
      url: '/api/runner/memories/search?scope=global',
      headers: { Authorization: `Bearer ${token}` },
    });
    const globalBody = globalRes.json() as { memories: Array<{ title: string }> };
    expect(globalBody.memories.map((m) => m.title)).toEqual(['Global fact']);

    // Cannot read another project's memory by id
    const all = await app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: API_KEY_HEADER,
    });
    const otherProjectMem = (
      all.json() as { memories: Array<{ id: string; projectId: string | null }> }
    ).memories.find((m) => m.projectId === proj2);
    expect(otherProjectMem).toBeDefined();
    const crossProject = await app.inject({
      method: 'GET',
      url: `/api/runner/memories/${otherProjectMem!.id}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(crossProject.statusCode).toBe(403);

    await app.close();
  });

  it('lets agents save memories attributed to the turn session', async () => {
    const { app, config } = await buildTestApp();

    const token = makeTurnToken(config, {
      sessionId: 'sess-agent-42',
      projectId: 'proj-1',
    });
    const save = await app.inject({
      method: 'POST',
      url: '/api/runner/memories',
      headers: { Authorization: `Bearer ${token}` },
      payload: {
        title: 'Learned convention',
        content: 'Agents should run npm run typecheck first.',
        category: 'convention',
        tags: ['quality'],
      },
    });
    expect(save.statusCode).toBe(201);
    const saved = save.json().memory as {
      id: string;
      scope: string;
      projectId: string | null;
      source: string;
      sourceSessionId: string | null;
      category: string;
      tags: string[];
    };
    expect(saved.scope).toBe('project');
    expect(saved.projectId).toBe('proj-1');
    expect(saved.source).toBe('agent');
    expect(saved.sourceSessionId).toBe('sess-agent-42');
    expect(saved.category).toBe('convention');
    expect(saved.tags).toEqual(['quality']);

    // Explicit global scope save
    const globalSave = await app.inject({
      method: 'POST',
      url: '/api/runner/memories',
      headers: { Authorization: `Bearer ${token}` },
      payload: { title: 'Global lesson', content: 'x', scope: 'global' },
    });
    expect(globalSave.statusCode).toBe(201);
    expect((globalSave.json() as { memory: { scope: string; projectId: string | null } }).memory)
      .toMatchObject({ scope: 'global', projectId: null });

    // Project mismatch is rejected
    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/runner/memories',
      headers: { Authorization: `Bearer ${token}` },
      payload: { title: 'Nope', content: 'x', scope: 'project', projectId: 'proj-2' },
    });
    expect(mismatch.statusCode).toBe(403);

    await app.close();
  });

  it('rejects project-scope saves when the turn has no project', async () => {
    const { app, config } = await buildTestApp();
    const token = makeTurnToken(config, { projectId: null });

    const res = await app.inject({
      method: 'POST',
      url: '/api/runner/memories',
      headers: { Authorization: `Bearer ${token}` },
      payload: { title: 'x', content: 'y', scope: 'project' },
    });
    expect(res.statusCode).toBe(400);

    // Defaults to global when the session has no project
    const defaulted = await app.inject({
      method: 'POST',
      url: '/api/runner/memories',
      headers: { Authorization: `Bearer ${token}` },
      payload: { title: 'Global default', content: 'y' },
    });
    expect(defaulted.statusCode).toBe(201);
    expect((defaulted.json() as { memory: { scope: string } }).memory.scope).toBe('global');

    await app.close();
  });

  it('enforces model write guardrails on patch and delete', async () => {
    const { app, config } = await buildTestApp();
    const proj1 = await seedProject(app, 'Project One');
    const token = makeTurnToken(config, { projectId: proj1 });
    const auth = { Authorization: `Bearer ${token}` };

    // Seed via user API: a pinned memory and a user-created project memory
    const pinned = await seedMemory(app, {
      scope: 'project',
      projectId: proj1,
      title: 'Pinned rule',
      content: 'Always be careful.',
      pinned: true,
    });
    const userMem = await seedMemory(app, {
      scope: 'project',
      projectId: proj1,
      title: 'User note',
      content: 'Written by the human.',
    });

    // Agent CANNOT edit pinned or user-created memories.
    const editPinned = await app.inject({
      method: 'PATCH',
      url: `/api/runner/memories/${pinned['id']}`,
      headers: auth,
      payload: { content: 'Always be careful. (refined by agent)' },
    });
    expect(editPinned.statusCode).toBe(403);
    expect(editPinned.json().message).toMatch(/pinned/i);

    const editUser = await app.inject({
      method: 'PATCH',
      url: `/api/runner/memories/${userMem['id']}`,
      headers: auth,
      payload: { content: 'Attempted overwrite of user memory' },
    });
    expect(editUser.statusCode).toBe(403);
    expect(editUser.json().message).toMatch(/user-created/i);

    // Agent CAN edit its own non-pinned memories...
    const agentMem = await app.inject({
      method: 'POST',
      url: '/api/runner/memories',
      headers: auth,
      payload: { title: 'Agent note', content: 'saved by the model' },
    });
    expect(agentMem.statusCode).toBe(201);
    const agentId = (agentMem.json() as { memory: { id: string } }).memory.id;

    const editAgent = await app.inject({
      method: 'PATCH',
      url: `/api/runner/memories/${agentId}`,
      headers: auth,
      payload: { content: 'updated by the model' },
    });
    expect(editAgent.statusCode).toBe(200);

    // ...but cannot unpin
    const unpin = await app.inject({
      method: 'PATCH',
      url: `/api/runner/memories/${agentId}`,
      headers: auth,
      payload: { pinned: true },
    });
    expect(unpin.statusCode).toBe(403);

    // cannot change source
    const changeSource = await app.inject({
      method: 'PATCH',
      url: `/api/runner/memories/${agentId}`,
      headers: auth,
      payload: { source: 'user' },
    });
    expect(changeSource.statusCode).toBe(403);

    // cannot move scope
    const moveScope = await app.inject({
      method: 'PATCH',
      url: `/api/runner/memories/${agentId}`,
      headers: auth,
      payload: { scope: 'global' },
    });
    expect(moveScope.statusCode).toBe(403);

    // cannot delete pinned or user-created memories
    const delPinned = await app.inject({
      method: 'DELETE',
      url: `/api/runner/memories/${pinned['id']}`,
      headers: auth,
    });
    expect(delPinned.statusCode).toBe(403);
    expect(delPinned.json().message).toMatch(/pinned/i);

    const delUser = await app.inject({
      method: 'DELETE',
      url: `/api/runner/memories/${userMem['id']}`,
      headers: auth,
    });
    expect(delUser.statusCode).toBe(403);
    expect(delUser.json().message).toMatch(/user-created/i);

    // Agent CAN delete its own non-pinned memories
    const delAgent = await app.inject({
      method: 'DELETE',
      url: `/api/runner/memories/${agentId}`,
      headers: auth,
    });
    expect(delAgent.statusCode).toBe(200);

    await app.close();
  });

  it('rejects expired turn tokens on runner routes', async () => {
    const { app, config } = await buildTestApp();
    const expired = createMemoryTurnToken(
      deriveSubkey(config.masterEncryptionKey, 'agentmesh-memory-turn-token-v1'),
      { sessionId: 'sess-1', projectId: 'proj-1', turnId: 'turn-1' },
      { nowMs: Date.now() - 10_000, ttlMs: 1_000 },
    );
    const res = await app.inject({
      method: 'GET',
      url: '/api/runner/memories/search',
      headers: { Authorization: `Bearer ${expired}` },
    });
    expect(res.statusCode).toBe(401);
    await app.close();
  });
});