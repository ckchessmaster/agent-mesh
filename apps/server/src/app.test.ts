import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { InMemoryPushSubscriptionStore, WebPushService } from './notifications/webpush.js';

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

function buildMultipartBody(
  boundary: string,
  fields: Record<string, string>,
  file: { fieldName: string; filename: string; contentType: string; content: Buffer },
): Buffer {
  const parts: Buffer[] = [];
  for (const [key, value] of Object.entries(fields)) {
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`,
        'utf8',
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${file.fieldName}"; filename="${file.filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
      'utf8',
    ),
  );
  parts.push(file.content);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'));
  return Buffer.concat(parts);
}

describe('Config & Fastify App Factory', () => {
  it('validates config defaults, dev fallback warning, and production key requirement', () => {
    const warnings: string[] = [];
    const devCfg = loadConfig({ NODE_ENV: 'development' }, { warn: (m) => warnings.push(m) });
    expect(devCfg.port).toBe(5000);
    expect(devCfg.s3Region).toBe('us-east-1');
    expect(devCfg.defaultTimezone).toBe('America/New_York');
    expect(devCfg.usingDevFallbackKey).toBe(true);
    expect(warnings.length).toBe(1);

    expect(() => loadConfig({ NODE_ENV: 'production' }, { warn: () => {} })).toThrow(
      /MASTER_ENCRYPTION_KEY is required/,
    );
  });

  it('serves /healthz, /readyz, and /api/auth/config publicly', async () => {
    const app = await buildApp({
      config: createTestConfig({
        OIDC_ISSUER: 'https://auth.homelab.local/application/o/agentmesh/',
        OIDC_CLIENT_ID: 'agentmesh-spa',
      }),
    });

    const healthz = await app.inject({ method: 'GET', url: '/healthz' });
    expect(healthz.statusCode).toBe(200);
    expect(healthz.json().status).toBe('ok');

    const readyz = await app.inject({ method: 'GET', url: '/readyz' });
    expect(readyz.statusCode).toBe(200);
    expect(readyz.json().status).toBe('ready');

    const authConfig = await app.inject({ method: 'GET', url: '/api/auth/config' });
    expect(authConfig.statusCode).toBe(200);
    expect(authConfig.json()).toEqual({
      authEnabled: true,
      oidcEnabled: true,
      oidcAuthority: 'https://auth.homelab.local/application/o/agentmesh/',
      oidcClientId: 'agentmesh-spa',
      staticApiKeyEnabled: true,
      devBypass: false,
    });

    await app.close();
  });

  it('supports full /api/repos CRUD with encrypted GitHub PATs', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { authorization: 'Bearer test-api-key' };

    // Create repo with PAT
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/repos',
      headers,
      payload: {
        name: 'AgentMesh',
        cloneUrl: 'https://github.com/ckingdon/agent-mesh.git',
        githubPat: 'ghp_secret_pat_value',
        homelabNamespaces: ['agentmesh', 'homelab'],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().repo;
    expect(created.slug).toBe('agentmesh');
    expect(created.hasGithubPat).toBe(true);
    expect(JSON.stringify(created)).not.toContain('ghp_secret_pat_value');

    // Stored PAT decrypts cleanly for runner/ship-loop use
    expect(await app.ctx.repoStore.getDecryptedGithubPat(created.id)).toBe('ghp_secret_pat_value');

    // Duplicate slug -> 409
    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/repos',
      headers,
      payload: {
        slug: 'agentmesh',
        name: 'Duplicate',
        cloneUrl: 'https://github.com/ckingdon/other.git',
      },
    });
    expect(dupRes.statusCode).toBe(409);

    // List & Get
    const listRes = await app.inject({ method: 'GET', url: '/api/repos', headers });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().repos).toHaveLength(1);

    const getRes = await app.inject({ method: 'GET', url: `/api/repos/${created.id}`, headers });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().repo.id).toBe(created.id);

    // Patch & clear PAT
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/repos/${created.id}`,
      headers,
      payload: { defaultBranch: 'develop', githubPat: null },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().repo.defaultBranch).toBe('develop');
    expect(patchRes.json().repo.hasGithubPat).toBe(false);
    expect(await app.ctx.repoStore.getDecryptedGithubPat(created.id)).toBeNull();

    // Delete
    const delRes = await app.inject({ method: 'DELETE', url: `/api/repos/${created.id}`, headers });
    expect(delRes.statusCode).toBe(204);

    const missingRes = await app.inject({
      method: 'GET',
      url: `/api/repos/${created.id}`,
      headers,
    });
    expect(missingRes.statusCode).toBe(404);

    await app.close();
  });

  it('handles multipart attachment upload and streaming download', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { authorization: 'Bearer test-api-key' };

    const boundary = '----AgentMeshTestBoundary7MA4YWxkTrZu0gW';
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const body = buildMultipartBody(
      boundary,
      { sessionId: 'sess-ui-1' },
      {
        fieldName: 'file',
        filename: 'pasted screenshot.png',
        contentType: 'image/png',
        content: pngBytes,
      },
    );

    const uploadRes = await app.inject({
      method: 'POST',
      url: '/api/attachments',
      headers: {
        ...headers,
        'content-type': `multipart/form-data; boundary=${boundary}`,
      },
      payload: body,
    });

    expect(uploadRes.statusCode).toBe(201);
    const { attachment } = uploadRes.json();
    expect(attachment.sessionId).toBe('sess-ui-1');
    expect(attachment.mimeType).toBe('image/png');
    expect(attachment.sizeBytes).toBe(pngBytes.byteLength);

    const downloadRes = await app.inject({
      method: 'GET',
      url: attachment.url,
      headers,
    });
    expect(downloadRes.statusCode).toBe(200);
    expect(downloadRes.headers['content-type']).toBe('image/png');
    expect(downloadRes.rawPayload.equals(pngBytes)).toBe(true);

    await app.close();
  });

  it('registers push subscriptions and removes expired 410 subscriptions on send', async () => {
    const store = new InMemoryPushSubscriptionStore();
    const sendFn = vi
      .fn()
      .mockResolvedValueOnce({ statusCode: 201 })
      .mockRejectedValueOnce({ statusCode: 410 });

    const webPushService = new WebPushService({
      vapidPublicKey: 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U',
      vapidPrivateKey: 'UUxI4O8-FbRouAevSmBQ6o18hgE4nSG3qwvJTfKc-ls',
      vapidSubject: 'mailto:test@agentmesh.local',
      store,
      sendFn: sendFn as unknown as typeof import('web-push').default.sendNotification,
    });

    const app = await buildApp({
      config: createTestConfig(),
      pushSubscriptionStore: store,
      webPushService,
    });
    const headers = { authorization: 'Bearer test-api-key' };

    const sub1 = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers,
      payload: {
        endpoint: 'https://push.example.com/sub-1',
        keys: { p256dh: 'key1', auth: 'auth1' },
      },
    });
    expect(sub1.statusCode).toBe(201);

    const sub2 = await app.inject({
      method: 'POST',
      url: '/api/push/subscribe',
      headers,
      payload: {
        endpoint: 'https://push.example.com/sub-stale',
        keys: { p256dh: 'key2', auth: 'auth2' },
      },
    });
    expect(sub2.statusCode).toBe(201);

    const sendResult = await webPushService.sendNotification({
      title: 'PR Merged',
      body: 'Your session shipped cleanly',
    });
    expect(sendResult).toEqual({ sent: 1, failed: 1, removed: 1 });
    expect(await store.list()).toHaveLength(1);

    await app.close();
  });

  it('allows downstream feature plugins to register routes with full AppContext', async () => {
    const app = await buildApp({
      config: createTestConfig(),
      plugins: [
        (instance, ctx) => {
          instance.get('/api/custom-plugin', async () => ({
            timezone: ctx.config.defaultTimezone,
            hasStorage: Boolean(ctx.attachmentStorage),
          }));
        },
      ],
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/custom-plugin',
      headers: { authorization: 'Bearer test-api-key' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      timezone: 'America/New_York',
      hasStorage: true,
    });

    await app.close();
  });
});
