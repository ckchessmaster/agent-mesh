import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { AuthentikAdminClient } from '../security/authentik-admin.js';

function createTestConfig() {
  return loadConfig(
    {
      NODE_ENV: 'test',
      MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      STATIC_API_KEY: 'admin-key',
      OIDC_ISSUER: 'https://auth.example.com/application/o/agent-mesh/',
      OIDC_CLIENT_ID: 'web-client-id',
      AUTHENTIK_BASE_URL: 'https://auth.example.com',
      AUTHENTIK_API_TOKEN: 'ak-admin-token',
    },
    { warn: () => {} },
  );
}

describe('/api/mcp-oauth-clients', () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
  });

  it('provisions, lists without secret, disables, revokes, and deletes an OAuth client', async () => {
    const authentikAdmin = new AuthentikAdminClient({
      baseUrl: 'https://auth.example.com',
      apiToken: 'ak-admin-token',
    });
    vi.spyOn(authentikAdmin, 'createOAuthClient').mockResolvedValue({
      providerId: 101,
      appPk: 'app-101',
      clientId: 'gemini-client-id',
      clientSecret: 'super-secret-once',
      issuer: 'https://auth.example.com/application/o/agentmesh-mcp-gemini/',
    });
    const updateSpy = vi.spyOn(authentikAdmin, 'updateOAuthClient').mockResolvedValue();
    const getSecretSpy = vi
      .spyOn(authentikAdmin, 'getOAuthClientSecret')
      .mockResolvedValue('existing-secret-from-authentik');
    const regenSecretSpy = vi
      .spyOn(authentikAdmin, 'regenerateOAuthClientSecret')
      .mockResolvedValue('rotated-secret-from-authentik');
    const deleteSpy = vi.spyOn(authentikAdmin, 'deleteOAuthClient').mockResolvedValue();

    const app = await buildApp({ config: createTestConfig(), authentikAdmin });
    apps.push(app);
    const headers = { authorization: 'Bearer admin-key' };

    const status = await app.inject({ method: 'GET', url: '/api/mcp-oauth-clients/status', headers });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toEqual({
      authentikConfigured: true,
      authentikBaseUrl: 'https://auth.example.com',
    });

    const created = await app.inject({
      method: 'POST',
      url: '/api/mcp-oauth-clients',
      headers,
      payload: {
        name: 'Gemini Web',
        redirectUris: ['https://gemini.google.com/callback'],
        scopes: ['memories:read', 'sessions:read'],
        allowedGroups: ['mcp-users'],
      },
    });
    expect(created.statusCode).toBe(201);
    const createdBody = created.json() as { client: { id: string; clientId: string; slug: string }; clientSecret: string };
    expect(createdBody.clientSecret).toBe('super-secret-once');
    expect(createdBody.client.slug).toBe('agentmesh-mcp-gemini-web');

    const listed = await app.inject({ method: 'GET', url: '/api/mcp-oauth-clients', headers });
    expect(listed.statusCode).toBe(200);
    const listJson = listed.json() as { clients: Array<Record<string, unknown>> };
    expect(listJson.clients).toHaveLength(1);
    expect(listJson.clients[0]!['clientSecret']).toBeUndefined();

    const fetchedSecret = await app.inject({
      method: 'GET',
      url: `/api/mcp-oauth-clients/${createdBody.client.id}/secret`,
      headers,
    });
    expect(fetchedSecret.statusCode).toBe(200);
    expect(fetchedSecret.json()).toEqual({
      clientId: 'gemini-client-id',
      clientSecret: 'existing-secret-from-authentik',
    });
    expect(getSecretSpy).toHaveBeenCalledWith(101);

    const regenSecret = await app.inject({
      method: 'POST',
      url: `/api/mcp-oauth-clients/${createdBody.client.id}/regenerate-secret`,
      headers,
    });
    expect(regenSecret.statusCode).toBe(200);
    expect(regenSecret.json()).toEqual({
      clientId: 'gemini-client-id',
      clientSecret: 'rotated-secret-from-authentik',
    });
    expect(regenSecretSpy).toHaveBeenCalledWith(101);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/mcp-oauth-clients/${createdBody.client.id}`,
      headers,
      payload: {
        redirectUris: ['https://gemini.google.com/callback-v2'],
        enabled: false,
      },
    });
    expect(patched.statusCode).toBe(200);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    const revoked = await app.inject({
      method: 'PATCH',
      url: `/api/mcp-oauth-clients/${createdBody.client.id}`,
      headers,
      payload: { revoked: true },
    });
    expect(revoked.statusCode).toBe(200);
    expect((revoked.json() as { client: { revokedAt: string | null } }).client.revokedAt).not.toBeNull();

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/mcp-oauth-clients/${createdBody.client.id}`,
      headers,
    });
    expect(deleted.statusCode).toBe(204);
    expect(deleteSpy).toHaveBeenCalledWith({
      providerId: 101,
      slug: 'agentmesh-mcp-gemini-web',
    });
  });

  it('rejects unauthenticated requests to /api/mcp-oauth-clients', async () => {
    const app = await buildApp({ config: createTestConfig() });
    apps.push(app);
    const res = await app.inject({ method: 'GET', url: '/api/mcp-oauth-clients' });
    expect(res.statusCode).toBe(401);
  });
});
