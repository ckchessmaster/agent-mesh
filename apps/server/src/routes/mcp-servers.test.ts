import { randomBytes } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import {
  InMemoryMcpServerStore,
  McpServerConflictError,
} from '../mcp/mcp-server-store.js';
import { RunnerRpcTimeoutError, RunnerUnavailableError } from '../runner/runner-hub.js';
import { registerMcpServerRoutes } from './mcp-servers.js';

function makeApp(runnerHub?: unknown): FastifyInstance {
  const app = Fastify();
  // Mirror buildApp's Zod validation error mapping.
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({
        error: 'validation_error',
        message: 'Request validation failed',
        issues: err.issues,
      });
    }
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === 'number' ? err.statusCode : 500;
    return reply.code(statusCode).send({ error: 'request_error', message: err.message });
  });
  registerMcpServerRoutes(app, {
    mcpServerStore: new InMemoryMcpServerStore(randomBytes(32)),
    runnerHub: runnerHub as never,
  });
  return app;
}

describe('MCP server routes', () => {
  it('lists, creates, reads back masked, updates, and deletes servers', async () => {
    const app = makeApp();

    const empty = await app.inject({ method: 'GET', url: '/api/mcp-servers' });
    expect(empty.statusCode).toBe(200);
    expect(empty.json().servers).toEqual([]);

    const created = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: {
        name: 'github-mcp',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: [{ kind: 'env', key: 'GITHUB_TOKEN', value: 'tok-secret', isSecret: true }],
      },
    });
    expect(created.statusCode).toBe(201);
    const server = created.json().server;
    expect(server.name).toBe('github-mcp');
    expect(server.env[0].value).toBeNull();
    expect(server.env[0].hasValue).toBe(true);
    expect(server.env[0].isSecret).toBe(true);

    const listed = await app.inject({ method: 'GET', url: '/api/mcp-servers' });
    expect(listed.json().servers).toHaveLength(1);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/mcp-servers/${server.id}`,
      payload: { enabled: false, allowInPlanMode: true },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().server.enabled).toBe(false);
    expect(patched.json().server.allowInPlanMode).toBe(true);
    // Secret entry survives the patch untouched.
    expect(patched.json().server.env[0].value).toBeNull();

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/mcp-servers/${server.id}`,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toEqual({ deleted: true });

    const missing = await app.inject({
      method: 'DELETE',
      url: `/api/mcp-servers/${server.id}`,
    });
    expect(missing.statusCode).toBe(404);

    await app.close();
  });

  it('rejects reserved names (400) and duplicate names (409)', async () => {
    const app = makeApp();

    const reserved = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: { name: 'playwright', transport: 'stdio', command: 'npx' },
    });
    expect(reserved.statusCode).toBe(400);

    const first = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: { name: 'dup-tools', transport: 'stdio', command: 'npx' },
    });
    expect(first.statusCode).toBe(201);

    const dup = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: { name: 'dup-tools', transport: 'stdio', command: 'npx' },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toBe('mcp_server_conflict');

    // Invalid transport combination is a validation error.
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: { name: 'bad-combo', transport: 'stdio', url: 'https://example.com' },
    });
    expect(invalid.statusCode).toBe(400);

    await app.close();
  });

  it('filters list by projectId and returns project + global servers', async () => {
    const app = makeApp();
    await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: { scope: 'global', name: 'g-tools', transport: 'stdio', command: 'npx' },
    });
    await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: {
        scope: 'project',
        projectId: 'proj-1',
        name: 'p-tools',
        transport: 'http',
        url: 'https://mcp.example.com/mcp',
        headers: [{ kind: 'header', key: 'Authorization', value: 'Bearer x', isSecret: true }],
      },
    });

    const forProject = await app.inject({
      method: 'GET',
      url: '/api/mcp-servers?projectId=proj-1',
    });
    expect(forProject.statusCode).toBe(200);
    const names = forProject.json().servers.map((s: { name: string }) => s.name).sort();
    expect(names).toEqual(['g-tools', 'p-tools']);
    const projectEntry = forProject
      .json()
      .servers.find((s: { name: string }) => s.name === 'p-tools');
    expect(projectEntry.headers[0].value).toBeNull();
    expect(projectEntry.headers[0].hasValue).toBe(true);

    await app.close();
  });

  it('lists servers across all projects with ?all=true and defaults to global-only', async () => {
    const app = makeApp();
    await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: {
        scope: 'global',
        name: 'g-deleg',
        transport: 'http',
        url: 'https://mcp.example.com/global',
        allowDelegation: true,
        delegatedAllowedTools: [{ name: 'ping', access: 'read' }],
      },
    });
    await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: {
        scope: 'project',
        projectId: 'proj-7',
        name: 'p-deleg',
        transport: 'http',
        url: 'https://mcp.example.com/project',
        allowDelegation: true,
        delegatedAllowedTools: [{ name: 'ping', access: 'read' }],
      },
    });

    // Default (no query params) stays global-only for backwards compatibility.
    const def = await app.inject({ method: 'GET', url: '/api/mcp-servers' });
    expect(def.statusCode).toBe(200);
    expect(def.json().servers.map((s: { name: string }) => s.name)).toEqual(['g-deleg']);

    // ?all=true exposes project-scoped servers for admin delegation pickers.
    const all = await app.inject({ method: 'GET', url: '/api/mcp-servers?all=true' });
    expect(all.statusCode).toBe(200);
    expect(all.json().servers.map((s: { name: string }) => s.name).sort()).toEqual([
      'g-deleg',
      'p-deleg',
    ]);

    await app.close();
  });

  it('runs the test-connection RPC through the runner hub', async () => {
    const app = makeApp({
      testMcpServer: vi.fn(async () => ({
        type: 'test_mcp_server_result',
        requestId: 'req-1',
        ok: true,
        latencyMs: 42,
        toolCount: 2,
        tools: [{ name: 'tool_a', description: '' }, { name: 'tool_b', description: 'B' }],
        error: null,
      })),
    });

    const created = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: { name: 'testable', transport: 'stdio', command: 'npx' },
    });
    const id = created.json().server.id;

    const tested = await app.inject({
      method: 'POST',
      url: `/api/mcp-servers/${id}/test`,
      payload: {},
    });
    expect(tested.statusCode).toBe(200);
    expect(tested.json().result).toEqual({
      ok: true,
      latencyMs: 42,
      toolCount: 2,
      tools: [
        { name: 'tool_a', description: '' },
        { name: 'tool_b', description: 'B' },
      ],
      error: null,
    });

    // Unknown server -> 404 before touching the runner.
    const missing = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers/nope/test',
      payload: {},
    });
    expect(missing.statusCode).toBe(404);

    await app.close();
  });

  it('maps runner unavailability and timeouts to 503/504', async () => {
    const unavailableApp = makeApp({
      testMcpServer: vi.fn(async () => {
        throw new RunnerUnavailableError('No online runner available');
      }),
    });
    const created = await unavailableApp.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: { name: 'svc', transport: 'stdio', command: 'npx' },
    });
    const id = created.json().server.id;
    const unavailable = await unavailableApp.inject({
      method: 'POST',
      url: `/api/mcp-servers/${id}/test`,
      payload: {},
    });
    expect(unavailable.statusCode).toBe(503);
    await unavailableApp.close();

    const timeoutApp = makeApp({
      testMcpServer: vi.fn(async () => {
        throw new RunnerRpcTimeoutError('MCP connection test timed out');
      }),
    });
    const created2 = await timeoutApp.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: { name: 'svc2', transport: 'stdio', command: 'npx' },
    });
    const timedOut = await timeoutApp.inject({
      method: 'POST',
      url: `/api/mcp-servers/${created2.json().server.id}/test`,
      payload: {},
    });
    expect(timedOut.statusCode).toBe(504);
    await timeoutApp.close();
  });

  it('preserves stored secrets when an update omits entry values', async () => {
    const store = new InMemoryMcpServerStore(randomBytes(32));
    const app = Fastify();
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof ZodError) {
        return reply.code(400).send({ error: 'validation_error', message: err.message });
      }
      if (err instanceof McpServerConflictError) {
        return reply.code(409).send({ error: 'mcp_server_conflict', message: err.message });
      }
      return reply.code(500).send({ error: 'internal', message: err.message });
    });
    registerMcpServerRoutes(app, { mcpServerStore: store });

    const created = await app.inject({
      method: 'POST',
      url: '/api/mcp-servers',
      payload: {
        name: 'preserve-me',
        transport: 'stdio',
        command: 'npx',
        env: [{ kind: 'env', key: 'TOKEN', value: 'original', isSecret: true }],
      },
    });
    const id = created.json().server.id;

    // Omit the value: the stored ciphertext must be preserved.
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/mcp-servers/${id}`,
      payload: {
        description: 'updated',
        env: [{ kind: 'env', key: 'TOKEN', isSecret: true }],
      },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().server.description).toBe('updated');
    expect(patched.json().server.env[0].value).toBeNull();

    const spec = await store.resolveSpecForTest(id);
    expect(spec?.env?.TOKEN).toBe('original');

    await app.close();
  });
});