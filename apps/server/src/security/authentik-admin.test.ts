import { describe, expect, it, vi } from 'vitest';
import { AuthentikAdminClient, AuthentikAdminError } from './authentik-admin.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('AuthentikAdminClient', () => {
  it('reports unconfigured cleanly and rejects API calls with 503', async () => {
    const client = new AuthentikAdminClient({});
    expect(client.isConfigured()).toBe(false);
    await expect(client.listGroups()).rejects.toThrow(AuthentikAdminError);
  });

  it('provisions provider, application, and group policy bindings', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.includes('/api/v3/flows/instances/?slug=default-provider-authorization')) {
        return jsonResponse({ results: [{ pk: 'flow-auth-1', slug: 'default-provider-authorization-implicit-consent' }] });
      }
      if (url.includes('/api/v3/flows/instances/?slug=default-provider-invalidation')) {
        return jsonResponse({ results: [{ pk: 'flow-inv-1', slug: 'default-provider-invalidation-flow' }] });
      }
      if (url.includes('/api/v3/crypto/certificatekeypairs/')) {
        return jsonResponse({ results: [{ pk: 'cert-1', name: 'self-signed' }] });
      }
      if (url.includes('/api/v3/propertymappings/provider/scope/')) {
        return jsonResponse({ results: [{ pk: 'pm-1', managed: 'goauthentik.io/providers/oauth2/scope-openid' }] });
      }
      if (url.endsWith('/api/v3/providers/oauth2/') && method === 'POST') {
        return jsonResponse({ pk: 42, client_id: 'cid-42', client_secret: 'csecret-42' }, 201);
      }
      if (url.endsWith('/api/v3/core/applications/') && method === 'POST') {
        return jsonResponse({ pk: 'app-pk-1', slug: 'agentmesh-mcp-gemini' }, 201);
      }
      if (url.includes('/api/v3/policies/bindings/?target=app-pk-1')) {
        return jsonResponse({ results: [] });
      }
      if (url.includes('/api/v3/core/groups/')) {
        return jsonResponse({ results: [{ pk: 'grp-1', name: 'mcp-users' }] });
      }
      if (url.endsWith('/api/v3/policies/bindings/') && method === 'POST') {
        return jsonResponse({ pk: 'bind-1' }, 201);
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const client = new AuthentikAdminClient({
      baseUrl: 'https://auth.example.com/',
      apiToken: 'ak-token',
      fetchFn,
    });

    const provisioned = await client.createOAuthClient({
      name: 'Gemini Web',
      slug: 'agentmesh-mcp-gemini',
      redirectUris: ['https://gemini.google.com/callback'],
      allowedGroups: ['mcp-users'],
    });

    expect(provisioned).toEqual({
      providerId: 42,
      appPk: 'app-pk-1',
      clientId: 'cid-42',
      clientSecret: 'csecret-42',
      issuer: 'https://auth.example.com/application/o/agentmesh-mcp-gemini/',
    });
    const providerCreateCall = calls.find(
      (c) => c.url.endsWith('/api/v3/providers/oauth2/') && c.method === 'POST',
    );
    expect(providerCreateCall?.body).toMatchObject({
      client_type: 'confidential',
      grant_types: ['authorization_code', 'refresh_token'],
      property_mappings: ['pm-1'],
    });
    expect(calls.some((c) => c.url.endsWith('/api/v3/policies/bindings/') && c.method === 'POST')).toBe(true);
  });

  it('includes default grant_types when updating an existing provider', async () => {
    let patchedBody: unknown;
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === 'https://auth.example.com/api/v3/providers/oauth2/42/' && method === 'PATCH') {
        patchedBody = JSON.parse(String(init?.body));
        return jsonResponse({ pk: 42 });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const client = new AuthentikAdminClient({
      baseUrl: 'https://auth.example.com',
      apiToken: 'ak-token',
      fetchFn,
    });

    await client.updateOAuthClient({
      providerId: 42,
      appPk: 'app-pk-1',
      redirectUris: ['https://oauth-redirect.googleusercontent.com/r/test'],
    });

    expect(patchedBody).toEqual({
      grant_types: ['authorization_code', 'refresh_token'],
      redirect_uris: [
        { matching_mode: 'strict', url: 'https://oauth-redirect.googleusercontent.com/r/test' },
      ],
    });
  });

  it('rolls back created provider if application creation fails', async () => {
    const deletedUrls: string[] = [];
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/api/v3/flows/instances/')) {
        return jsonResponse({ results: [{ pk: 'flow-1', slug: 'default-provider-authorization-implicit-consent' }] });
      }
      if (url.includes('/api/v3/crypto/certificatekeypairs/')) return jsonResponse({ results: [] });
      if (url.includes('/api/v3/propertymappings/provider/scope/')) return jsonResponse({ results: [] });
      if (url.endsWith('/api/v3/providers/oauth2/') && method === 'POST') {
        return jsonResponse({ pk: 77, client_id: 'cid-77', client_secret: 'csecret-77' }, 201);
      }
      if (url.endsWith('/api/v3/core/applications/') && method === 'POST') {
        return jsonResponse({ detail: 'boom' }, 500);
      }
      if (method === 'DELETE') {
        deletedUrls.push(url);
        return new Response(null, { status: 204 });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const client = new AuthentikAdminClient({
      baseUrl: 'https://auth.example.com',
      apiToken: 'ak-token',
      fetchFn,
    });

    await expect(
      client.createOAuthClient({
        name: 'Broken',
        slug: 'agentmesh-mcp-broken',
        redirectUris: ['https://example.com/cb'],
      }),
    ).rejects.toThrow(AuthentikAdminError);
    expect(deletedUrls).toEqual(['https://auth.example.com/api/v3/providers/oauth2/77/']);
  });

  it('fetches existing client_secret and regenerates it via PATCH', async () => {
    let patchedSecret: string | undefined;
    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === 'https://auth.example.com/api/v3/providers/oauth2/42/' && method === 'GET') {
        return jsonResponse({ pk: 42, client_secret: 'existing-secret' });
      }
      if (url === 'https://auth.example.com/api/v3/providers/oauth2/42/' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { client_secret?: string };
        patchedSecret = body.client_secret;
        return jsonResponse({ pk: 42, client_secret: patchedSecret });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const client = new AuthentikAdminClient({
      baseUrl: 'https://auth.example.com',
      apiToken: 'ak-token',
      fetchFn,
    });

    await expect(client.getOAuthClientSecret(42)).resolves.toBe('existing-secret');
    const regenerated = await client.regenerateOAuthClientSecret(42);
    expect(regenerated).toBe(patchedSecret);
    expect(regenerated.length).toBeGreaterThanOrEqual(48);
    expect(regenerated).not.toBe('existing-secret');
  });
});
