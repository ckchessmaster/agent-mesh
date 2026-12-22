import Fastify from 'fastify';
import { ZodError } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryMcpKeyStore } from '../security/mcp-key-store.js';
import { registerMcpKeyRoutes } from './mcp-keys.js';

describe('registerMcpKeyRoutes', () => {
  const servers: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      if (srv) {
        await srv.close();
      }
    }
  });

  const setup = async () => {
    const app = Fastify();
    servers.push(app);
    // Mirror buildApp's production Zod validation error formatting.
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof ZodError) {
        return reply.code(400).send({
          error: 'validation_error',
          message: 'Request validation failed',
          issues: err.issues,
        });
      }
      throw err;
    });
    const mcpKeyStore = new InMemoryMcpKeyStore();
    registerMcpKeyRoutes(app, { mcpKeyStore });
    return { app, mcpKeyStore };
  };

  it('creates a key and returns the raw key exactly once', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/mcp-keys',
      payload: { name: 'External Agent', scopes: ['memories:read', 'memories:write'] },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { mcpKey: { id: string; name: string; scopes: string[] }; key: string };
    expect(body.mcpKey.name).toBe('External Agent');
    expect(body.mcpKey.scopes).toEqual(['memories:read', 'memories:write']);
    expect(body.key.startsWith('amm_')).toBe(true);
  });

  it('lists keys without exposing raw keys or hashes', async () => {
    const { app, mcpKeyStore } = await setup();
    await mcpKeyStore.create('One', { scopes: ['memories:read'] });
    const created = await mcpKeyStore.create('Two', { scopes: ['skills:read'] });
    const res = await app.inject({ method: 'GET', url: '/api/mcp-keys' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { mcpKeys: Array<{ name: string }> };
    expect(body.mcpKeys.map((k) => k.name)).toEqual(['One', 'Two']);
    expect(res.body).not.toContain('keyHash');
    expect(res.body).not.toContain(created.key);
  });

  it('rejects duplicate names with 409, empty scopes with 400', async () => {
    const { app } = await setup();
    await app.inject({
      method: 'POST',
      url: '/api/mcp-keys',
      payload: { name: 'Dup', scopes: ['memories:read'] },
    });
    const dup = await app.inject({
      method: 'POST',
      url: '/api/mcp-keys',
      payload: { name: 'Dup', scopes: ['memories:read'] },
    });
    expect(dup.statusCode).toBe(409);

    const emptyScopes = await app.inject({
      method: 'POST',
      url: '/api/mcp-keys',
      payload: { name: 'Empty', scopes: [] },
    });
    expect(emptyScopes.statusCode).toBe(400);

    const missing = await app.inject({ method: 'POST', url: '/api/mcp-keys', payload: {} });
    expect(missing.statusCode).toBe(400);
  });

  it('patches name, scopes, project allowlist, expiry, and revocation', async () => {
    const { app, mcpKeyStore } = await setup();
    const { mcpKey } = await mcpKeyStore.create('Patchable', { scopes: ['memories:read'] });

    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/mcp-keys/${mcpKey.id}`,
      payload: {
        enabled: false,
        scopes: ['memories:read', 'sessions:read'],
        allowedProjectIds: ['proj-1'],
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    });
    expect(patch.statusCode).toBe(200);
    const patched = (
      patch.json() as {
        mcpKey: { enabled: boolean; scopes: string[]; allowedProjectIds: string[]; expiresAt: string | null };
      }
    ).mcpKey;
    expect(patched.enabled).toBe(false);
    expect(patched.scopes).toEqual(['memories:read', 'sessions:read']);
    expect(patched.allowedProjectIds).toEqual(['proj-1']);
    expect(patched.expiresAt).toBe('2027-01-01T00:00:00.000Z');

    const revoke = await app.inject({
      method: 'PATCH',
      url: `/api/mcp-keys/${mcpKey.id}`,
      payload: { revoked: true },
    });
    expect(revoke.statusCode).toBe(200);
    const revoked = (revoke.json() as { mcpKey: { revokedAt: string | null } }).mcpKey;
    expect(revoked.revokedAt).toBeTruthy();

    const emptyScopes = await app.inject({
      method: 'PATCH',
      url: `/api/mcp-keys/${mcpKey.id}`,
      payload: { scopes: [] },
    });
    expect(emptyScopes.statusCode).toBe(400);

    const missing = await app.inject({
      method: 'PATCH',
      url: '/api/mcp-keys/nope',
      payload: { enabled: true },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('deletes keys with 204 and 404 for unknown ids', async () => {
    const { app, mcpKeyStore } = await setup();
    const { mcpKey } = await mcpKeyStore.create('Temporary', { scopes: ['memories:read'] });

    const del = await app.inject({ method: 'DELETE', url: `/api/mcp-keys/${mcpKey.id}` });
    expect(del.statusCode).toBe(204);
    expect(await mcpKeyStore.getById(mcpKey.id)).toBeNull();

    const again = await app.inject({ method: 'DELETE', url: `/api/mcp-keys/${mcpKey.id}` });
    expect(again.statusCode).toBe(404);
  });
});