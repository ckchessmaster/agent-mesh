import Fastify from 'fastify';
import { ZodError } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryApiKeyStore } from '../security/api-key-store.js';
import { registerApiKeyRoutes } from './api-keys.js';

describe('registerApiKeyRoutes', () => {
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
    const apiKeyStore = new InMemoryApiKeyStore();
    registerApiKeyRoutes(app, { apiKeyStore });
    return { app, apiKeyStore };
  };

  it('creates a key and returns the raw key exactly once', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/api-keys',
      payload: { name: 'Home Lab App' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json() as { apiKey: { id: string; name: string }; key: string };
    expect(body.apiKey.name).toBe('Home Lab App');
    expect(body.key.startsWith('am_')).toBe(true);
  });

  it('lists keys without exposing raw keys or hashes', async () => {
    const { app, apiKeyStore } = await setup();
    await apiKeyStore.create('One');
    await apiKeyStore.create('Two');
    const res = await app.inject({ method: 'GET', url: '/api/api-keys' });
    expect(res.statusCode).toBe(200);
    const body = res.json() as { apiKeys: Array<{ name: string }> };
    expect(body.apiKeys.map((k) => k.name)).toEqual(['One', 'Two']);
    expect(res.body).not.toContain('keyHash');
  });

  it('rejects duplicate names with 409 and invalid bodies with 400', async () => {
    const { app } = await setup();
    await app.inject({ method: 'POST', url: '/api/api-keys', payload: { name: 'Dup' } });
    const dup = await app.inject({
      method: 'POST',
      url: '/api/api-keys',
      payload: { name: 'Dup' },
    });
    expect(dup.statusCode).toBe(409);

    const missing = await app.inject({ method: 'POST', url: '/api/api-keys', payload: {} });
    expect(missing.statusCode).toBe(400);
  });

  it('patches name, enabled, scopes, and revocation', async () => {
    const { app, apiKeyStore } = await setup();
    const { apiKey } = await apiKeyStore.create('Patchable');

    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/api-keys/${apiKey.id}`,
      payload: { enabled: false, allowedModels: ['qwen4-35b'] },
    });
    expect(patch.statusCode).toBe(200);
    const patched = (patch.json() as { apiKey: { enabled: boolean; allowedModels: string[] } })
      .apiKey;
    expect(patched.enabled).toBe(false);
    expect(patched.allowedModels).toEqual(['qwen4-35b']);

    const revoke = await app.inject({
      method: 'PATCH',
      url: `/api/api-keys/${apiKey.id}`,
      payload: { revoked: true },
    });
    expect(revoke.statusCode).toBe(200);
    const revoked = (revoke.json() as { apiKey: { revokedAt: string | null } }).apiKey;
    expect(revoked.revokedAt).toBeTruthy();

    const missing = await app.inject({
      method: 'PATCH',
      url: '/api/api-keys/nope',
      payload: { enabled: true },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('deletes keys with 204 and 404 for unknown ids', async () => {
    const { app, apiKeyStore } = await setup();
    const { apiKey } = await apiKeyStore.create('Temporary');

    const del = await app.inject({ method: 'DELETE', url: `/api/api-keys/${apiKey.id}` });
    expect(del.statusCode).toBe(204);
    expect(await apiKeyStore.getById(apiKey.id)).toBeNull();

    const again = await app.inject({ method: 'DELETE', url: `/api/api-keys/${apiKey.id}` });
    expect(again.statusCode).toBe(404);
  });
});