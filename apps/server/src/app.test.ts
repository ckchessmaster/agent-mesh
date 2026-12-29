import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { RunnerToServerMessage, ServerToRunnerMessage } from '@agentmesh/shared';
import { describe, expect, it, vi } from 'vitest';
import type { WebSocket } from 'ws';
import {
  buildApp,
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  redactSensitiveUrl,
} from './app.js';
import { loadConfig } from './config.js';
import { InMemoryPushSubscriptionStore, WebPushService } from './notifications/webpush.js';
import { InMemorySystemSettingsStore } from './settings/system-settings-store.js';

describe('redactSensitiveUrl', () => {
  it('redacts OIDC JWT query tokens while preserving path and non-sensitive query params', () => {
    expect(
      redactSensitiveUrl('/api/sessions/abc-123/stream?token=eyJhbGciOiJSUzI1NiJ9.payload.sig&lastEventId=42'),
    ).toBe('/api/sessions/abc-123/stream?token=[REDACTED]&lastEventId=42');
    expect(
      redactSensitiveUrl('/api/providers/status?refreshBalance=true&api_key=secret123'),
    ).toBe('/api/providers/status?refreshBalance=true&api_key=[REDACTED]');
    expect(redactSensitiveUrl('/api/sessions/abc-123')).toBe('/api/sessions/abc-123');
  });
});

class MockRunnerSocket extends EventEmitter {
  readyState = 1;
  readonly sent: ServerToRunnerMessage[] = [];
  private readonly onServerMessage?: (msg: ServerToRunnerMessage, sock: MockRunnerSocket) => void;

  constructor(onServerMessage?: (msg: ServerToRunnerMessage, sock: MockRunnerSocket) => void) {
    super();
    this.onServerMessage = onServerMessage;
  }

  send(data: string): void {
    const parsed = JSON.parse(data) as ServerToRunnerMessage;
    this.sent.push(parsed);
    this.onServerMessage?.(parsed, this);
  }

  emitFromRunner(msg: RunnerToServerMessage): void {
    this.emit('message', JSON.stringify(msg));
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}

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

    const key = randomBytes(32).toString('hex');
    expect(() =>
      loadConfig({ NODE_ENV: 'production', MASTER_ENCRYPTION_KEY: key }, { warn: () => {} }),
    ).toThrow(/OIDC_ISSUER or STATIC_API_KEY/);

    expect(() =>
      loadConfig(
        {
          NODE_ENV: 'production',
          MASTER_ENCRYPTION_KEY: key,
          STATIC_API_KEY: 'prod-api-key',
        },
        { warn: () => {} },
      ),
    ).toThrow(/RUNNER_SHARED_SECRET or RUNNER_TOKENS/);

    const allowedProd = loadConfig(
      {
        NODE_ENV: 'production',
        MASTER_ENCRYPTION_KEY: key,
        STATIC_API_KEY: 'prod-api-key',
        RUNNER_SHARED_SECRET: 'prod-runner-secret',
      },
      { warn: () => {} },
    );
    expect(allowedProd.allowInsecureDevAuth).toBe(false);
    expect(allowedProd.corsOrigins).toBeUndefined();

    const bypassedProd = loadConfig(
      {
        NODE_ENV: 'production',
        MASTER_ENCRYPTION_KEY: key,
        ALLOW_INSECURE_DEV_AUTH: 'true',
      },
      { warn: () => {} },
    );
    expect(bypassedProd.allowInsecureDevAuth).toBe(true);
  });

  it('enforces strict CORS defaults in production and redacts sensitive query params', async () => {
    const key = randomBytes(32).toString('hex');
    const prodApp = await buildApp({
      config: loadConfig(
        {
          NODE_ENV: 'production',
          MASTER_ENCRYPTION_KEY: key,
          STATIC_API_KEY: 'prod-key',
          RUNNER_SHARED_SECRET: 'prod-runner-secret',
        },
        { warn: () => {} },
      ),
      logger: false,
    });
    const noCors = await prodApp.inject({
      method: 'OPTIONS',
      url: '/api/auth/config',
      headers: {
        origin: 'https://evil.example.com',
        'access-control-request-method': 'GET',
      },
    });
    expect(noCors.headers['access-control-allow-origin']).toBeUndefined();
    await prodApp.close();

    const allowCorsApp = await buildApp({
      config: loadConfig(
        {
          NODE_ENV: 'production',
          MASTER_ENCRYPTION_KEY: key,
          STATIC_API_KEY: 'prod-key',
          RUNNER_SHARED_SECRET: 'prod-runner-secret',
          CORS_ORIGIN: 'https://a.example.com, https://b.example.com',
        },
        { warn: () => {} },
      ),
      logger: false,
    });
    const allowed = await allowCorsApp.inject({
      method: 'OPTIONS',
      url: '/api/auth/config',
      headers: {
        origin: 'https://b.example.com',
        'access-control-request-method': 'GET',
      },
    });
    expect(allowed.headers['access-control-allow-origin']).toBe('https://b.example.com');
    const denied = await allowCorsApp.inject({
      method: 'OPTIONS',
      url: '/api/auth/config',
      headers: {
        origin: 'https://evil.example.com',
        'access-control-request-method': 'GET',
      },
    });
    expect(denied.headers['access-control-allow-origin']).toBeUndefined();
    await allowCorsApp.close();

    const { redactSensitiveUrl } = await import('./app.js');
    const redacted = redactSensitiveUrl(
      '/ws/runner?secret=s1&key=k1&code=c1&id_token=i1&refresh_token=r1&token=t1&ok=1',
    );
    expect(redacted).toBe(
      '/ws/runner?secret=[REDACTED]&key=[REDACTED]&code=[REDACTED]&id_token=[REDACTED]&refresh_token=[REDACTED]&token=[REDACTED]&ok=1',
    );
  });

  it('sanitizes /readyz storage detail from unauthenticated responses', async () => {
    const app = await buildApp({
      config: createTestConfig(),
      attachmentStorage: {
        mode: 's3',
        putObject: async () => ({ storageKey: 'k', sizeBytes: 0, sha256: 'x' }),
        getObject: async () => null,
        deleteObject: async () => {},
        healthCheck: async () => ({
          ok: false,
          mode: 's3',
          detail: 'ECONNREFUSED http://internal-seaweedfs:8333 secret-bucket-error',
        }),
      } as never,
    });
    const res = await app.inject({ method: 'GET', url: '/readyz' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({
      status: 'not_ready',
      checks: {
        database: { ok: true, mode: 'in_memory' },
        storage: { ok: false, mode: 's3' },
      },
    });
    expect(JSON.stringify(res.json())).not.toContain('ECONNREFUSED');
    await app.close();
  });

  it('sets headersTimeout above keepAliveTimeout on the underlying HTTP server', async () => {
    const app = await buildApp({ config: createTestConfig() });
    expect(app.server.keepAliveTimeout).toBe(HTTP_KEEP_ALIVE_TIMEOUT_MS);
    expect(app.server.headersTimeout).toBe(HTTP_HEADERS_TIMEOUT_MS);
    expect(app.server.headersTimeout!).toBeGreaterThan(app.server.keepAliveTimeout);
    await app.close();
  });

  it('maps @agentmesh/shared ZodError instances to 400 validation_error (single hoisted zod)', async () => {
    const { CreateProjectInputSchema } = await import('@agentmesh/shared');
    const app = await buildApp({ config: createTestConfig() });
    app.post('/__test/shared-zod', async (request) => {
      CreateProjectInputSchema.parse(request.body);
      return { ok: true };
    });

    const res = await app.inject({
      method: 'POST',
      url: '/__test/shared-zod',
      headers: { authorization: 'Bearer test-api-key' },
      payload: { name: '' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('validation_error');
    await app.close();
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

  it('supports global /api/github-pats CRUD, single default, and per-repo PAT resolution', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { authorization: 'Bearer test-api-key' };

    // Create two global PATs; second marked default
    const pat1Res = await app.inject({
      method: 'POST',
      url: '/api/github-pats',
      headers,
      payload: {
        name: 'Personal',
        token: 'ghp_personal_token',
        isDefault: true,
      },
    });
    expect(pat1Res.statusCode).toBe(201);
    const pat1 = pat1Res.json().githubPat;
    expect(pat1.isDefault).toBe(true);
    expect(JSON.stringify(pat1)).not.toContain('ghp_personal_token');

    const pat2Res = await app.inject({
      method: 'POST',
      url: '/api/github-pats',
      headers,
      payload: {
        name: 'Work Org',
        token: 'ghp_work_token',
        isDefault: true,
      },
    });
    expect(pat2Res.statusCode).toBe(201);
    const pat2 = pat2Res.json().githubPat;
    expect(pat2.isDefault).toBe(true);

    // Duplicate name -> 409
    const dupPatRes = await app.inject({
      method: 'POST',
      url: '/api/github-pats',
      headers,
      payload: { name: 'Work Org', token: 'ghp_other' },
    });
    expect(dupPatRes.statusCode).toBe(409);

    // Only Work Org should remain default
    const listPatsRes = await app.inject({ method: 'GET', url: '/api/github-pats', headers });
    expect(listPatsRes.statusCode).toBe(200);
    const listedPats = listPatsRes.json().githubPats as Array<{ id: string; isDefault: boolean }>;
    expect(listedPats.find((p) => p.id === pat1.id)?.isDefault).toBe(false);
    expect(listedPats.find((p) => p.id === pat2.id)?.isDefault).toBe(true);

    // Repo with default mode resolves to default PAT (Work Org)
    const defaultRepoRes = await app.inject({
      method: 'POST',
      url: '/api/repos',
      headers,
      payload: {
        name: 'DefaultRepo',
        cloneUrl: 'https://github.com/ckingdon/default-repo.git',
      },
    });
    expect(defaultRepoRes.statusCode).toBe(201);
    const defaultRepo = defaultRepoRes.json().repo;
    expect(defaultRepo.githubPatMode).toBe('default');
    expect(defaultRepo.githubPatId).toBeNull();
    expect(defaultRepo.hasGithubPat).toBe(true);
    expect(await app.ctx.repoStore.getDecryptedGithubPat(defaultRepo.id)).toBe('ghp_work_token');

    // Repo with specific PAT (Personal)
    const specificRepoRes = await app.inject({
      method: 'POST',
      url: '/api/repos',
      headers,
      payload: {
        name: 'PersonalRepo',
        cloneUrl: 'https://github.com/ckingdon/personal-repo.git',
        githubPatId: pat1.id,
      },
    });
    expect(specificRepoRes.statusCode).toBe(201);
    const specificRepo = specificRepoRes.json().repo;
    expect(specificRepo.githubPatMode).toBe('specific');
    expect(specificRepo.githubPatId).toBe(pat1.id);
    expect(specificRepo.hasGithubPat).toBe(true);
    expect(await app.ctx.repoStore.getDecryptedGithubPat(specificRepo.id)).toBe('ghp_personal_token');

    // Invalid githubPatId -> 400
    const badRepoRes = await app.inject({
      method: 'POST',
      url: '/api/repos',
      headers,
      payload: {
        name: 'BadRepo',
        cloneUrl: 'https://github.com/ckingdon/bad-repo.git',
        githubPatMode: 'specific',
        githubPatId: 'non-existent-pat',
      },
    });
    expect(badRepoRes.statusCode).toBe(400);

    // Switch specificRepo to 'none' -> resolves null even though default PAT exists
    const nonePatchRes = await app.inject({
      method: 'PATCH',
      url: `/api/repos/${specificRepo.id}`,
      headers,
      payload: { githubPatMode: 'none' },
    });
    expect(nonePatchRes.statusCode).toBe(200);
    expect(nonePatchRes.json().repo.hasGithubPat).toBe(false);
    expect(await app.ctx.repoStore.getDecryptedGithubPat(specificRepo.id)).toBeNull();

    // Switch specificRepo back to Personal and rotate Personal token
    await app.inject({
      method: 'PATCH',
      url: `/api/repos/${specificRepo.id}`,
      headers,
      payload: { githubPatMode: 'specific', githubPatId: pat1.id },
    });
    const rotateRes = await app.inject({
      method: 'PATCH',
      url: `/api/github-pats/${pat1.id}`,
      headers,
      payload: { token: 'ghp_personal_rotated' },
    });
    expect(rotateRes.statusCode).toBe(200);
    expect(await app.ctx.repoStore.getDecryptedGithubPat(specificRepo.id)).toBe(
      'ghp_personal_rotated',
    );

    // Deleting Personal clears specificRepo's resolved PAT
    const delPatRes = await app.inject({
      method: 'DELETE',
      url: `/api/github-pats/${pat1.id}`,
      headers,
    });
    expect(delPatRes.statusCode).toBe(204);
    const reloadedSpecific = await app.inject({
      method: 'GET',
      url: `/api/repos/${specificRepo.id}`,
      headers,
    });
    expect(reloadedSpecific.json().repo.githubPatId).toBeNull();
    expect(reloadedSpecific.json().repo.hasGithubPat).toBe(false);
    expect(await app.ctx.repoStore.getDecryptedGithubPat(specificRepo.id)).toBeNull();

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

    // Verify FormData upload matching browser ApiClient.uploadAttachment (query + field + File)
    const addr = await app.listen({ port: 0, host: '127.0.0.1' });
    const form = new FormData();
    form.append('sessionId', 'sess-browser-1');
    form.append('file', new File([pngBytes], 'image.png', { type: 'image/png' }), 'image.png');
    const browserRes = await fetch(
      `${addr}/api/attachments?sessionId=${encodeURIComponent('sess-browser-1')}`,
      {
        method: 'POST',
        headers,
        body: form,
      },
    );
    expect(browserRes.status).toBe(201);
    const browserJson = (await browserRes.json()) as {
      attachment: { sessionId: string; filename: string; mimeType: string; sizeBytes: number };
    };
    expect(browserJson.attachment.sessionId).toBe('sess-browser-1');
    expect(browserJson.attachment.filename).toBe('image.png');
    expect(browserJson.attachment.mimeType).toBe('image/png');
    expect(browserJson.attachment.sizeBytes).toBe(pngBytes.byteLength);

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

  it('serves /api/providers/cli-auth-status and /api/providers/discover-models with offline fallback and accountId credentials', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { authorization: 'Bearer test-api-key' };

    // 1. Offline runner returns HTTP 200 gracefully
    const offlineAuth = await app.inject({
      method: 'GET',
      url: '/api/providers/cli-auth-status',
      headers,
    });
    expect(offlineAuth.statusCode).toBe(200);
    expect(offlineAuth.json()).toEqual({
      runnerOnline: false,
      statuses: [],
      companions: [],
      error: 'No online runner connected',
    });

    const offlineDiscover = await app.inject({
      method: 'POST',
      url: '/api/providers/discover-models',
      headers,
      payload: { harnessType: 'claude' },
    });
    expect(offlineDiscover.statusCode).toBe(200);
    expect(offlineDiscover.json()).toEqual({
      runnerOnline: false,
      harness: 'claude',
      models: [],
      requiresAuth: false,
      detail: 'No online runner connected',
    });

    // Create a stored provider account with encrypted API key & cliProfile
    const createdProvider = await app.ctx.providerStore.create({
      id: 'openrouter-saved',
      name: 'OpenRouter Saved',
      harnessType: 'codex',
      baseUrl: 'https://openrouter.ai/api/v1',
      modelId: 'openai/gpt-5',
      credentials: {
        apiKey: 'sk-or-secret-123',
        cliProfile: 'work-profile',
      },
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });

    // Attach mock runner over RunnerHub
    const mockRunner = new MockRunnerSocket((msg, sock) => {
      if (msg.type === 'cli_auth_status_request') {
        sock.emitFromRunner({
          type: 'cli_auth_status_result',
          requestId: msg.requestId,
          statuses: [
            {
              harness: 'claude',
              available: true,
              authenticated: true,
              authMethod: 'oauth',
              cliProfile: msg.cliProfile ?? null,
            },
          ],
          error: null,
        });
      } else if (msg.type === 'discover_models_request') {
        sock.emitFromRunner({
          type: 'discover_models_result',
          requestId: msg.requestId,
          harness: msg.harness,
          models: [
            { id: 'openai/gpt-5', displayName: 'GPT-5', source: 'api' },
          ],
          requiresAuth: false,
          detail: `Discovered via ${msg.baseUrl ?? 'cli'}`,
          error: null,
        });
      }
    });

    app.ctx.runnerHub.attachSocket(mockRunner as unknown as WebSocket);
    mockRunner.emitFromRunner({
      type: 'runner_hello',
      runnerId: 'runner-test-1',
      hostname: 'test-host',
      platform: 'linux',
      version: '3.0.0',
      capabilities: [
        { harness: 'claude', available: true },
        { harness: 'codex', available: true },
      ],
      activeTurnIds: [],
      timestamp: new Date().toISOString(),
    });

    // 2. Online runner CLI auth status
    const onlineAuth = await app.inject({
      method: 'GET',
      url: '/api/providers/cli-auth-status?cliProfile=personal',
      headers,
    });
    expect(onlineAuth.statusCode).toBe(200);
    expect(onlineAuth.json()).toEqual({
      runnerOnline: true,
      runnerId: 'runner-test-1',
      statuses: [
        {
          harness: 'claude',
          available: true,
          authenticated: true,
          authMethod: 'oauth',
          cliProfile: 'personal',
        },
      ],
      companions: [],
      error: null,
    });

    // 3. Online runner discover-models with accountId fills baseUrl, apiKey, and cliProfile from store
    const discoverRes = await app.inject({
      method: 'POST',
      url: '/api/providers/discover-models',
      headers,
      payload: {
        harnessType: 'codex',
        accountId: createdProvider.id,
      },
    });
    expect(discoverRes.statusCode).toBe(200);
    expect(discoverRes.json()).toEqual({
      runnerOnline: true,
      harness: 'codex',
      models: [{ id: 'openai/gpt-5', displayName: 'GPT-5', source: 'api' }],
      requiresAuth: false,
      detail: 'Discovered via https://openrouter.ai/api/v1',
      error: null,
    });

    const discoverReq = mockRunner.sent.find((m) => m.type === 'discover_models_request');
    expect(discoverReq).toMatchObject({
      type: 'discover_models_request',
      harness: 'codex',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-secret-123',
      cliProfile: 'work-profile',
    });

    // 4. Strata provider model discovery uses runner strataInstances[].availableModels without CLI fallthrough
    const strataProvider = await app.ctx.providerStore.create({
      id: 'strata-chris',
      name: 'CHRIS-DESKTOP',
      kind: 'strata',
      harnessType: 'codex',
      modelId: 'qwen4-35b-a3b-gsq-rco-iq2_s',
      strataRunnerId: 'runner-strata-1',
      strataInstanceId: 'default',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });

    const strataSocket = new MockRunnerSocket();
    app.ctx.runnerHub.attachSocket(strataSocket as unknown as WebSocket);
    strataSocket.emitFromRunner({
      type: 'runner_hello',
      runnerId: 'runner-strata-1',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.18.0',
      capabilities: [{ harness: 'codex', available: true }],
      activeTurnIds: [],
      strataInstances: [
        {
          instanceId: 'default',
          installed: true,
          state: 'running',
          preset: '256k',
          availablePresets: ['128k', '256k'],
          expectedAccess: 'local',
          configuredAccess: 'local',
          port: 8080,
          lanAddresses: [],
          endpoints: [],
          bindStatus: 'loopback_only',
          bindOk: true,
          listenAddresses: ['127.0.0.1:8080'],
          healthOk: true,
          modelsOk: true,
          modelId: 'qwen4-35b-a3b-gsq-rco-iq2_s',
          availableModels: ['qwen4-35b-a3b-gsq-rco-iq2_s', 'qwen4-14b-iq4'],
          configuredModel: null,
          contextTokens: 262144,
          expectedContextTokens: 262144,
          configuredContextTokens: null,
          freeMemoryMb: 32000,
          firewallRuleOk: true,
          autoStartEnabled: true,
          idleStopMinutes: 15,
          warnings: [],
          lastError: null,
          checkedAt: new Date().toISOString(),
        },
      ],
      timestamp: new Date().toISOString(),
    });

    const strataDiscoverRes = await app.inject({
      method: 'POST',
      url: '/api/providers/discover-models',
      headers,
      payload: {
        harnessType: 'codex',
        accountId: strataProvider.id,
      },
    });
    expect(strataDiscoverRes.statusCode).toBe(200);
    expect(strataDiscoverRes.json()).toMatchObject({
      runnerOnline: true,
      harness: 'codex',
      requiresAuth: false,
      models: [
        { id: 'qwen4-35b-a3b-gsq-rco-iq2_s', source: 'api', contextWindowTokens: 262144 },
        { id: 'qwen4-14b-iq4', source: 'api' },
      ],
    });
    expect([...mockRunner.sent, ...strataSocket.sent].filter((m) => m.type === 'discover_models_request')).toHaveLength(1);

    await app.close();
  });

  it('authenticates /ws/cli-login via ?token= query param and proxies interactive PTY login traffic', async () => {
    const app = await buildApp({ config: createTestConfig() });

    let openedTerminal: { terminalId: string; sessionId: string } | null = null;
    const mockRunner = new MockRunnerSocket((msg) => {
      if (msg.type === 'terminal_open') {
        openedTerminal = { terminalId: msg.terminalId, sessionId: msg.sessionId };
      }
    });

    app.ctx.runnerHub.attachSocket(mockRunner as unknown as WebSocket);
    mockRunner.emitFromRunner({
      type: 'runner_hello',
      runnerId: 'runner-ws-1',
      hostname: 'test-host',
      platform: 'linux',
      version: '3.0.0',
      capabilities: [{ harness: 'copilot', available: true }],
      activeTurnIds: [],
      timestamp: new Date().toISOString(),
    });

    // Unauthenticated upgrade request is rejected with 401
    const unauthRes = await app.inject({
      method: 'GET',
      url: '/ws/cli-login?harness=copilot',
    });
    expect(unauthRes.statusCode).toBe(401);

    // Authenticated WS connection via ?token=
    const ws = await app.injectWS(
      '/ws/cli-login?token=test-api-key&harness=copilot&cliProfile=work&cols=100&rows=30',
    );

    const openReq = mockRunner.sent.find((m) => m.type === 'terminal_open');
    expect(openReq).toMatchObject({
      type: 'terminal_open',
      pty: true,
      cliLoginHarness: 'copilot',
      cliProfile: 'work',
      cols: 100,
      rows: 30,
    });
    expect(openedTerminal).not.toBeNull();
    expect(openedTerminal!.terminalId).toMatch(/^cli-login-/);

    const firstMsgPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS output')), 2000);
      ws.once('message', (data) => {
        clearTimeout(timer);
        resolve(JSON.parse(data.toString('utf8')) as Record<string, unknown>);
      });
    });

    mockRunner.emitFromRunner({
      type: 'terminal_output',
      terminalId: openedTerminal!.terminalId,
      sessionId: openedTerminal!.sessionId,
      data: 'Open https://example.com/device and enter ABCD-1234\r\n',
    });

    const firstMsg = await firstMsgPromise;
    expect(firstMsg).toEqual({
      type: 'output',
      data: 'Open https://example.com/device and enter ABCD-1234\r\n',
    });

    // Forward browser input -> runner terminal_input
    ws.send(JSON.stringify({ type: 'input', data: '\r' }));
    await new Promise((r) => setTimeout(r, 30));

    const inputReq = mockRunner.sent.find((m) => m.type === 'terminal_input');
    expect(inputReq).toMatchObject({
      type: 'terminal_input',
      terminalId: openedTerminal!.terminalId,
      data: '\r',
    });

    // Closing browser WS sends terminal_close to runner to prevent orphan process
    ws.terminate();
    await new Promise((r) => setTimeout(r, 30));

    const closeReq = mockRunner.sent.find((m) => m.type === 'terminal_close');
    expect(closeReq).toMatchObject({
      type: 'terminal_close',
      terminalId: openedTerminal!.terminalId,
    });

    await app.close();
  });

  it('keeps /api/providers/status returning 200 when credential decryption or per-provider evaluation fails', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { 'x-api-key': 'test-api-key' };

    // Create one healthy provider and one OpenRouter provider
    const copilotRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'copilot-work',
        name: 'GitHub Copilot',
        harnessType: 'copilot',
        modelId: 'claude-sonnet-4.5',
      },
    });
    expect(copilotRes.statusCode).toBe(201);

    const openRouterRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'openrouter-main',
        name: 'OpenRouter Main',
        harnessType: 'claude',
        baseUrl: 'https://openrouter.ai/api/v1',
        modelId: 'anthropic/claude-sonnet-4.5',
        credentials: { apiKey: 'sk-or-secret' },
        quotaConfigJson: { openRouterKeyCheck: true },
      },
    });
    expect(openRouterRes.statusCode).toBe(201);

    // Reject invalid IANA timezone at write time
    const badTzRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'bad-tz',
        name: 'Bad TZ',
        harnessType: 'codex',
        modelId: 'gpt-5',
        scheduleJson: [
          {
            daysOfWeek: [1, 2, 3, 4, 5],
            startHour: 8,
            endHour: 17,
            timezone: 'Not/A_Timezone',
          },
        ],
      },
    });
    expect(badTzRes.statusCode).toBe(400);

    // Simulate rotated MASTER_ENCRYPTION_KEY / corrupted ciphertext on OpenRouter
    const origGetCreds = app.ctx.providerStore.getDecryptedCredentials.bind(app.ctx.providerStore);
    vi.spyOn(app.ctx.providerStore, 'getDecryptedCredentials').mockImplementation(async (id) => {
      if (id === 'openrouter-main') {
        throw new Error('Unsupported state or unable to authenticate data');
      }
      return origGetCreds(id);
    });

    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/providers/status',
      headers,
    });
    expect(statusRes.statusCode).toBe(200);
    const body = statusRes.json();
    expect(body.providers).toHaveLength(2);
    const orEntry = body.providers.find((p: any) => p.provider.id === 'openrouter-main');
    expect(orEntry.openRouterBalance?.error).toContain('Failed to decrypt OpenRouter credentials');

    // Simulate an unexpected per-provider evaluation failure and verify isolation
    vi.spyOn(app.ctx.openRouterPoller, 'getAccountBalance').mockImplementationOnce(async () => {
      throw new Error('Unexpected poller crash');
    });
    const isolatedRes = await app.inject({
      method: 'GET',
      url: '/api/providers/status',
      headers,
    });
    expect(isolatedRes.statusCode).toBe(200);
    expect(isolatedRes.json().providers).toHaveLength(2);

    await app.close();
  });

  it('supports maxConcurrentTurns on provider create/update and exposes live concurrency in /api/providers/status', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { authorization: 'Bearer test-api-key' };

    // Create with a concurrency cap
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'friend-qwen',
        name: "Friend's Qwen Server",
        harnessType: 'claude',
        baseUrl: 'http://friend.local:8080/v1',
        modelId: 'qwen3-coder-32b',
        maxConcurrentTurns: 2,
      },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.json().provider.maxConcurrentTurns).toBe(2);

    // Reject out-of-range caps at write time
    const badRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'bad-cap',
        name: 'Bad Cap',
        harnessType: 'codex',
        modelId: 'gpt-5',
        maxConcurrentTurns: 0,
      },
    });
    expect(badRes.statusCode).toBe(400);

    // Update: raise the cap, then clear it
    const raiseRes = await app.inject({
      method: 'PATCH',
      url: '/api/providers/friend-qwen',
      headers,
      payload: { maxConcurrentTurns: 4 },
    });
    expect(raiseRes.statusCode).toBe(200);
    expect(raiseRes.json().provider.maxConcurrentTurns).toBe(4);

    const clearRes = await app.inject({
      method: 'PATCH',
      url: '/api/providers/friend-qwen',
      headers,
      payload: { maxConcurrentTurns: null },
    });
    expect(clearRes.statusCode).toBe(200);
    expect(clearRes.json().provider.maxConcurrentTurns).toBeNull();

    // Status endpoint exposes live concurrency stats (zeroed when idle)
    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/providers/status',
      headers,
    });
    expect(statusRes.statusCode).toBe(200);
    const qwenEntry = statusRes
      .json()
      .providers.find((p: { provider: { id: string } }) => p.provider.id === 'friend-qwen');
    expect(qwenEntry.concurrency).toEqual({
      activeTurns: 0,
      maxConcurrentTurns: null,
      queuedTurns: 0,
    });

    // Simulate an active turn and verify the snapshot reflects it
    const lease = app.ctx.providerConcurrency.tryAcquire('friend-qwen', null, 'turn-status-1');
    expect(lease).not.toBeNull();
    const busyRes = await app.inject({
      method: 'GET',
      url: '/api/providers/status',
      headers,
    });
    const busyEntry = busyRes
      .json()
      .providers.find((p: { provider: { id: string } }) => p.provider.id === 'friend-qwen');
    expect(busyEntry.concurrency.activeTurns).toBe(1);
    lease!.release();

    await app.close();
  });

  it('supports /api/companions CRUD, runner sync, install RPC, and provider companionId linkage', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { authorization: 'Bearer test-api-key' };

    const mockRunner = new MockRunnerSocket((msg, sock) => {
      if (msg.type === 'install_companion') {
        sock.emitFromRunner({
          type: 'install_companion_result',
          requestId: msg.requestId,
          companionId: msg.companionId,
          ok: true,
          exitCode: 0,
          output: `installed ${msg.binary}`,
        });
      } else if (msg.type === 'discover_models_request') {
        sock.emitFromRunner({
          type: 'discover_models_result',
          requestId: msg.requestId,
          harness: msg.harness,
          models: [
            { id: 'spence-model-1', displayName: 'Spence Model 1', source: 'cli' },
          ],
          requiresAuth: false,
          detail: `Discovered via ${msg.companionName ?? 'cli'}`,
          error: null,
        });
      }
    });
    app.ctx.runnerHub.attachSocket(mockRunner as unknown as WebSocket);
    mockRunner.emitFromRunner({
      type: 'runner_hello',
      runnerId: 'runner-comp-1',
      hostname: 'test-host',
      platform: 'linux',
      version: '3.0.0',
      capabilities: [],
      activeTurnIds: [],
      timestamp: new Date().toISOString(),
    });

    // Create companion
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/companions',
      headers,
      payload: {
        name: 'AIP',
        binary: 'aip',
        installCommand: 'curl -fsSL https://example.com/install.sh | sh',
        loginCommand: 'aip login',
        authCheckCommand: 'aip status',
        modelsCommand: 'aip models',
        healthCheckCommand: 'aip status',
        stateDirs: ['.aip'],
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().companion;
    expect(created).toMatchObject({
      name: 'AIP',
      binary: 'aip',
      loginCommand: 'aip login',
      authCheckCommand: 'aip status',
      modelsCommand: 'aip models',
      healthCheckCommand: 'aip status',
      stateDirs: ['.aip'],
      enabled: true,
    });

    // Reject unsafe binary / stateDirs / duplicate name
    const badBinaryRes = await app.inject({
      method: 'POST',
      url: '/api/companions',
      headers,
      payload: { name: 'Bad', binary: 'aip;rm' },
    });
    expect(badBinaryRes.statusCode).toBe(400);

    const dupRes = await app.inject({
      method: 'POST',
      url: '/api/companions',
      headers,
      payload: { name: 'AIP', binary: 'aip' },
    });
    expect(dupRes.statusCode).toBe(409);

    // Runner received sync_companions
    expect(mockRunner.sent.some((m) => m.type === 'sync_companions')).toBe(true);

    // Install companion via runner RPC
    const installRes = await app.inject({
      method: 'POST',
      url: `/api/companions/${created.id}/install`,
      headers,
    });
    expect(installRes.statusCode).toBe(200);
    expect(installRes.json()).toMatchObject({
      companionId: created.id,
      ok: true,
      exitCode: 0,
      output: 'installed aip',
    });

    // Link provider to companion
    const providerRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'aip-codex',
        name: 'AIP Codex',
        harnessType: 'codex',
        modelId: 'gpt-5.3-codex',
        companionId: created.id,
      },
    });
    expect(providerRes.statusCode).toBe(201);
    expect(providerRes.json().provider.companionId).toBe(created.id);

    const probeAfterCreate = mockRunner.sent
      .filter((m) => m.type === 'sync_provider_probes')
      .at(-1);
    expect(probeAfterCreate).toMatchObject({
      type: 'sync_provider_probes',
      targets: expect.arrayContaining([
        expect.objectContaining({
          accountId: 'aip-codex',
          baseUrl: null,
          healthCheckCommand: ['aip', 'status'],
        }),
      ]),
    });

    // Update companion commands and verify sync_provider_probes re-syncs
    const patchCompRes = await app.inject({
      method: 'PATCH',
      url: `/api/companions/${created.id}`,
      headers,
      payload: {
        modelsCommand: 'aip list-models',
        healthCheckCommand: 'aip health',
      },
    });
    expect(patchCompRes.statusCode).toBe(200);
    expect(patchCompRes.json().companion).toMatchObject({
      modelsCommand: 'aip list-models',
      healthCheckCommand: 'aip health',
    });

    const probeAfterPatch = mockRunner.sent
      .filter((m) => m.type === 'sync_provider_probes')
      .at(-1);
    expect(probeAfterPatch).toMatchObject({
      type: 'sync_provider_probes',
      targets: expect.arrayContaining([
        expect.objectContaining({
          accountId: 'aip-codex',
          baseUrl: null,
          healthCheckCommand: ['aip', 'health'],
        }),
      ]),
    });

    // Discover models by companionId
    const discoverByCompanionRes = await app.inject({
      method: 'POST',
      url: '/api/providers/discover-models',
      headers,
      payload: {
        harnessType: 'codex',
        companionId: created.id,
      },
    });
    expect(discoverByCompanionRes.statusCode).toBe(200);
    const discoverByCompReq = mockRunner.sent
      .filter((m) => m.type === 'discover_models_request')
      .at(-1);
    expect(discoverByCompReq).toMatchObject({
      type: 'discover_models_request',
      harness: 'codex',
      companionLinked: true,
      companionName: 'AIP',
      modelsCommand: ['aip', 'list-models'],
    });

    // Discover models by linked accountId
    const discoverByAccountRes = await app.inject({
      method: 'POST',
      url: '/api/providers/discover-models',
      headers,
      payload: {
        harnessType: 'codex',
        accountId: 'aip-codex',
      },
    });
    expect(discoverByAccountRes.statusCode).toBe(200);
    const discoverByAcctReq = mockRunner.sent
      .filter((m) => m.type === 'discover_models_request')
      .at(-1);
    expect(discoverByAcctReq).toMatchObject({
      type: 'discover_models_request',
      harness: 'codex',
      companionLinked: true,
      companionName: 'AIP',
      modelsCommand: ['aip', 'list-models'],
    });

    // Delete companion
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/companions/${created.id}`,
      headers,
    });
    expect(delRes.statusCode).toBe(204);

    // Multi-runner + Windows command + requiredRunnerLabels companion install
    const vpnWinRunner = new MockRunnerSocket((msg, sock) => {
      if (msg.type === 'install_companion') {
        sock.emitFromRunner({
          type: 'install_companion_result',
          requestId: msg.requestId,
          runnerId: 'runner-win-vpn',
          companionId: msg.companionId,
          ok: true,
          exitCode: 0,
          output: `ps installed ${msg.binary}`,
        });
      }
    });
    const plainLinuxRunner = new MockRunnerSocket();
    app.ctx.runnerHub.attachSocket(vpnWinRunner as unknown as WebSocket);
    app.ctx.runnerHub.attachSocket(plainLinuxRunner as unknown as WebSocket);
    vpnWinRunner.emitFromRunner({
      type: 'runner_hello',
      runnerId: 'runner-win-vpn',
      hostname: 'win-vpn',
      platform: 'win32',
      version: '3.23.5',
      labels: ['tailscale'],
      capabilities: [],
      activeTurnIds: [],
      timestamp: new Date().toISOString(),
    });
    plainLinuxRunner.emitFromRunner({
      type: 'runner_hello',
      runnerId: 'runner-linux-plain',
      hostname: 'linux-plain',
      platform: 'linux',
      version: '3.23.5',
      labels: [],
      capabilities: [],
      activeTurnIds: [],
      timestamp: new Date().toISOString(),
    });

    const winCompRes = await app.inject({
      method: 'POST',
      url: '/api/companions',
      headers,
      payload: {
        name: 'WinAIP',
        binary: 'aip',
        installCommandWindows: 'irm https://internal.corp/aip/install.ps1 | iex',
        requiredRunnerLabels: ['tailscale'],
      },
    });
    expect(winCompRes.statusCode).toBe(201);
    const winComp = winCompRes.json().companion;
    expect(winComp.installCommandWindows).toContain('install.ps1');
    expect(winComp.requiredRunnerLabels).toEqual(['tailscale']);

    const fleetInstallRes = await app.inject({
      method: 'POST',
      url: `/api/companions/${winComp.id}/install`,
      headers,
      payload: { allRunners: true },
    });
    expect(fleetInstallRes.statusCode).toBe(200);
    const fleetBody = fleetInstallRes.json();
    expect(fleetBody.ok).toBe(true);
    expect(fleetBody.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ runnerId: 'runner-win-vpn', ok: true, skipped: false }),
        expect.objectContaining({ runnerId: 'runner-comp-1', ok: false, skipped: true }),
        expect.objectContaining({ runnerId: 'runner-linux-plain', ok: false, skipped: true }),
      ]),
    );
    expect(plainLinuxRunner.sent.some((m) => m.type === 'install_companion')).toBe(false);

    await app.close();
  });

  it('serves /api/skills combining AgentMesh built-ins and runner-discovered CLI skills', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { authorization: 'Bearer test-api-key' };

    // 1. Offline runner still returns AgentMesh built-in skills gracefully
    const offlineRes = await app.inject({
      method: 'GET',
      url: '/api/skills',
      headers,
    });
    expect(offlineRes.statusCode).toBe(200);
    const offlineBody = offlineRes.json();
    expect(offlineBody.runnerOnline).toBe(false);
    expect(offlineBody.skills.some((s: any) => s.id === 'agentmesh:grill-me')).toBe(true);
    expect(offlineBody.skills.some((s: any) => s.id === 'agentmesh:ship')).toBe(true);

    // 2. Online runner appends discovered CLI skills
    const mockRunner = new MockRunnerSocket((msg, sock) => {
      if (msg.type === 'list_skills_request') {
        sock.emitFromRunner({
          type: 'list_skills_result',
          requestId: msg.requestId,
          skills: [
            {
              id: 'copilot:pr-stack',
              name: 'pr-stack',
              description: 'Manage stacked PRs',
              source: 'copilot',
              sourceLabel: 'Copilot CLI',
              scope: 'builtin',
              filePath: '/root/.cache/copilot/pr-stack/SKILL.md',
              slashCommand: null,
              content: '# PR Stack',
            },
          ],
          error: null,
        });
      }
    });

    app.ctx.runnerHub.attachSocket(mockRunner as unknown as WebSocket);
    mockRunner.emitFromRunner({
      type: 'runner_hello',
      runnerId: 'runner-skills-1',
      hostname: 'test-host',
      platform: 'linux',
      version: '3.0.0',
      capabilities: [{ harness: 'copilot', available: true }],
      activeTurnIds: [],
      timestamp: new Date().toISOString(),
    });

    const onlineRes = await app.inject({
      method: 'GET',
      url: '/api/skills',
      headers,
    });
    expect(onlineRes.statusCode).toBe(200);
    const onlineBody = onlineRes.json();
    expect(onlineBody.runnerOnline).toBe(true);
    expect(onlineBody.skills.some((s: any) => s.id === 'agentmesh:grill-me')).toBe(true);
    expect(onlineBody.skills.some((s: any) => s.id === 'copilot:pr-stack')).toBe(true);

    await app.close();
  });

  it('supports provider commandPrefix, envKeys visibility, and partial credential merge', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { 'x-api-key': 'test-api-key' };

    // Reject shell metacharacters / path traversal in commandPrefix
    const badPrefixRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'bad-wrapper',
        name: 'Bad Wrapper',
        harnessType: 'codex',
        modelId: 'gpt-5',
        commandPrefix: ['aip;rm'],
      },
    });
    expect(badPrefixRes.statusCode).toBe(400);

    const badTraversalRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'bad-traversal',
        name: 'Bad Traversal',
        harnessType: 'codex',
        modelId: 'gpt-5',
        commandPrefix: ['../aip'],
      },
    });
    expect(badTraversalRes.statusCode).toBe(400);

    // Create provider with commandPrefix + apiKey + cliProfile + env
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'aip-codex',
        name: 'AIP Codex',
        harnessType: 'codex',
        modelId: 'gpt-5',
        commandPrefix: ['aip'],
        credentials: {
          apiKey: 'sk-initial',
          cliProfile: 'work',
          env: {
            AIP_ENDPOINT: 'https://aip.ts.net',
            CUSTOM_FLAG: '1',
          },
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().provider;
    expect(created.commandPrefix).toEqual(['aip']);
    expect(created.hasCredentials).toBe(true);
    expect(created.envKeys).toEqual(['AIP_ENDPOINT', 'CUSTOM_FLAG']);
    expect(JSON.stringify(created)).not.toContain('sk-initial');
    expect(JSON.stringify(created)).not.toContain('https://aip.ts.net');

    // Partial credential update: add one env key and remove CUSTOM_FLAG without wiping apiKey/cliProfile
    const patchRes = await app.inject({
      method: 'PATCH',
      url: '/api/providers/aip-codex',
      headers,
      payload: {
        commandPrefix: ['aip', '--profile=dev'],
        credentials: {
          env: {
            NEW_VAR: 'hello',
            CUSTOM_FLAG: null,
          },
        },
      },
    });
    expect(patchRes.statusCode).toBe(200);
    const patched = patchRes.json().provider;
    expect(patched.commandPrefix).toEqual(['aip', '--profile=dev']);
    expect(patched.envKeys).toEqual(['AIP_ENDPOINT', 'NEW_VAR']);

    const decrypted = await app.ctx.providerStore.getDecryptedCredentials('aip-codex');
    expect(decrypted).toEqual({
      apiKey: 'sk-initial',
      cliProfile: 'work',
      env: {
        AIP_ENDPOINT: 'https://aip.ts.net',
        NEW_VAR: 'hello',
      },
    });

    // Reject out-of-range maxAutopilotContinues
    const badContinuesRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'bad-continues',
        name: 'Bad Continues',
        harnessType: 'copilot',
        modelId: 'gpt-5',
        maxAutopilotContinues: 0,
      },
    });
    expect(badContinuesRes.statusCode).toBe(400);

    // Create, update, and clear maxAutopilotContinues on a copilot provider
    const copilotCreateRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'copilot-long',
        name: 'Copilot Long Run',
        harnessType: 'copilot',
        modelId: 'gpt-5',
        maxAutopilotContinues: 25,
      },
    });
    expect(copilotCreateRes.statusCode).toBe(201);
    expect(copilotCreateRes.json().provider.maxAutopilotContinues).toBe(25);

    const copilotClearRes = await app.inject({
      method: 'PATCH',
      url: '/api/providers/copilot-long',
      headers,
      payload: {
        maxAutopilotContinues: null,
      },
    });
    expect(copilotClearRes.statusCode).toBe(200);
    expect(copilotClearRes.json().provider.maxAutopilotContinues).toBeNull();

    await app.close();
  });

  it('forwards companion auth status and supports /ws/cli-login?target=companion', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { 'x-api-key': 'test-api-key' };

    const mockRunner = new MockRunnerSocket((msg, sock) => {
      if (msg.type === 'cli_auth_status_request') {
        sock.emitFromRunner({
          type: 'cli_auth_status_result',
          requestId: msg.requestId,
          statuses: [{ harness: 'codex', available: true, authenticated: false }],
          companion: {
            configured: true,
            name: 'aip',
            available: true,
            authenticated: null,
            detail: 'Companion login configured',
          },
        });
      }
    });

    app.ctx.runnerHub.attachSocket(mockRunner as unknown as WebSocket);
    mockRunner.emitFromRunner({
      type: 'runner_hello',
      runnerId: 'runner-companion-1',
      hostname: 'test-host',
      platform: 'linux',
      version: '3.0.0',
      capabilities: [{ harness: 'codex', available: true }],
      activeTurnIds: [],
      timestamp: new Date().toISOString(),
    });

    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/providers/cli-auth-status',
      headers,
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().companion).toEqual({
      configured: true,
      name: 'aip',
      available: true,
      authenticated: null,
      detail: 'Companion login configured',
    });

    const ws = await app.injectWS(
      '/ws/cli-login?token=test-api-key&target=companion&cols=110&rows=34',
    );
    const openReq = mockRunner.sent.find((m) => m.type === 'terminal_open');
    expect(openReq).toMatchObject({
      type: 'terminal_open',
      pty: true,
      cliLoginCompanion: true,
      cols: 110,
      rows: 34,
    });
    expect((openReq as Record<string, unknown>)['cliLoginHarness']).toBeUndefined();

    ws.terminate();
    await new Promise((r) => setTimeout(r, 20));
    await app.close();
  });

  it('supports CRUD lifecycle for custom skills, conflict/validation guards, and project-scoped /api/skills', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { 'x-api-key': 'test-api-key' };

    const projA = await app.ctx.projectStore.create({ name: 'Project Alpha' });
    const projB = await app.ctx.projectStore.create({ name: 'Project Beta' });

    // Reject reserved slash command
    const reservedRes = await app.inject({
      method: 'POST',
      url: '/api/skills/custom',
      headers,
      payload: {
        name: 'Bad Ship',
        slashCommand: '/ship',
        content: 'Do not allow',
      },
    });
    expect(reservedRes.statusCode).toBe(400);

    // Reject unknown projectId
    const missingProjRes = await app.inject({
      method: 'POST',
      url: '/api/skills/custom',
      headers,
      payload: {
        name: 'Orphan Skill',
        projectId: 'nonexistent-proj',
        content: 'Instructions',
      },
    });
    expect(missingProjRes.statusCode).toBe(404);

    // Create global custom skill
    const globalCreateRes = await app.inject({
      method: 'POST',
      url: '/api/skills/custom',
      headers,
      payload: {
        name: 'Security Audit',
        description: 'Audit auth checks',
        slashCommand: 'sec-audit',
        modeHint: 'grill_me',
        autoInject: true,
        content: '# Audit\nInspect every route.',
      },
    });
    expect(globalCreateRes.statusCode).toBe(201);
    const globalSkill = globalCreateRes.json().skill;
    expect(globalSkill.slashCommand).toBe('/sec-audit');
    expect(globalSkill.projectId).toBeNull();
    expect(globalCreateRes.json().skillInfo).toMatchObject({
      id: `custom:${globalSkill.id}`,
      scope: 'custom',
      editable: true,
      customSkillId: globalSkill.id,
      slashCommand: '/sec-audit',
      modeHint: 'grill_me',
      autoInject: true,
    });

    // Reject duplicate name or slash command in global scope (409)
    const dupGlobalRes = await app.inject({
      method: 'POST',
      url: '/api/skills/custom',
      headers,
      payload: {
        name: 'Another Name',
        slashCommand: '/sec-audit',
        content: 'Conflict',
      },
    });
    expect(dupGlobalRes.statusCode).toBe(409);

    // Same slash command IS allowed in a distinct project scope
    const projACreateRes = await app.inject({
      method: 'POST',
      url: '/api/skills/custom',
      headers,
      payload: {
        name: 'Alpha Audit',
        projectId: projA.id,
        slashCommand: '/sec-audit',
        content: 'Project Alpha specific audit',
      },
    });
    expect(projACreateRes.statusCode).toBe(201);

    const projBCreateRes = await app.inject({
      method: 'POST',
      url: '/api/skills/custom',
      headers,
      payload: {
        name: 'Beta Only',
        projectId: projB.id,
        slashCommand: '/beta-check',
        content: 'Project Beta check',
      },
    });
    expect(projBCreateRes.statusCode).toBe(201);

    // Offline runner still returns built-ins + custom skills in GET /api/skills
    const allSkillsRes = await app.inject({
      method: 'GET',
      url: '/api/skills',
      headers,
    });
    expect(allSkillsRes.statusCode).toBe(200);
    const allIds = (allSkillsRes.json().skills as Array<{ id: string }>).map((s) => s.id);
    expect(allIds).toContain('agentmesh:grill-me');
    expect(allIds).toContain(`custom:${globalSkill.id}`);
    expect(allIds).toContain(`custom:${projACreateRes.json().skill.id}`);
    expect(allIds).toContain(`custom:${projBCreateRes.json().skill.id}`);

    // Filtering GET /api/skills?projectId=... includes global + projA but excludes projB
    const projASkillsRes = await app.inject({
      method: 'GET',
      url: `/api/skills?projectId=${encodeURIComponent(projA.id)}`,
      headers,
    });
    expect(projASkillsRes.statusCode).toBe(200);
    const projAIds = (projASkillsRes.json().skills as Array<{ id: string }>).map((s) => s.id);
    expect(projAIds).toContain(`custom:${globalSkill.id}`);
    expect(projAIds).toContain(`custom:${projACreateRes.json().skill.id}`);
    expect(projAIds).not.toContain(`custom:${projBCreateRes.json().skill.id}`);

    // GET /api/skills/custom
    const customListRes = await app.inject({
      method: 'GET',
      url: `/api/skills/custom?projectId=${encodeURIComponent(projA.id)}&includeGlobal=false`,
      headers,
    });
    expect(customListRes.statusCode).toBe(200);
    expect(customListRes.json().skills).toHaveLength(1);
    expect(customListRes.json().skills[0].name).toBe('Alpha Audit');

    // PATCH update
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/skills/custom/${globalSkill.id}`,
      headers,
      payload: {
        description: 'Updated description',
        enabled: false,
      },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().skill.description).toBe('Updated description');
    expect(patchRes.json().skill.enabled).toBe(false);

    // PATCH missing -> 404
    const missingPatchRes = await app.inject({
      method: 'PATCH',
      url: '/api/skills/custom/does-not-exist',
      headers,
      payload: { name: 'Nope' },
    });
    expect(missingPatchRes.statusCode).toBe(404);

    // DELETE
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/skills/custom/${globalSkill.id}`,
      headers,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);

    const delMissingRes = await app.inject({
      method: 'DELETE',
      url: `/api/skills/custom/${globalSkill.id}`,
      headers,
    });
    expect(delMissingRes.statusCode).toBe(404);

    await app.close();
  });

  it('validates provider httpTimeoutMs bounds and prevents self/multi-node cycles on fallbackProviderId', async () => {
    const app = await buildApp({ config: createTestConfig() });
    const headers = { authorization: 'Bearer test-api-key' };

    // Out-of-range httpTimeoutMs rejected (400)
    const tooLowRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'bad-timeout-low',
        name: 'Bad Timeout Low',
        harnessType: 'codex',
        modelId: 'local-model',
        httpTimeoutMs: 4_000,
      },
    });
    expect(tooLowRes.statusCode).toBe(400);

    const tooHighRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'bad-timeout-high',
        name: 'Bad Timeout High',
        harnessType: 'codex',
        modelId: 'local-model',
        httpTimeoutMs: 700_000,
      },
    });
    expect(tooHighRes.statusCode).toBe(400);

    // Self-cycle on create rejected (400 INVALID_FALLBACK_PROVIDER)
    const selfCycleRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'prov-self',
        name: 'Self Cycle',
        harnessType: 'codex',
        modelId: 'local-model',
        fallbackProviderId: 'prov-self',
      },
    });
    expect(selfCycleRes.statusCode).toBe(400);
    expect(selfCycleRes.json().code).toBe('INVALID_FALLBACK_PROVIDER');

    // Unknown fallback target rejected
    const unknownFbRes = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'prov-unknown-fb',
        name: 'Unknown FB',
        harnessType: 'codex',
        modelId: 'local-model',
        fallbackProviderId: 'does-not-exist',
      },
    });
    expect(unknownFbRes.statusCode).toBe(400);
    expect(unknownFbRes.json().code).toBe('INVALID_FALLBACK_PROVIDER');

    // Create chain C -> null, B -> C, A -> B with valid httpTimeoutMs
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/providers',
          headers,
          payload: {
            id: 'prov-c',
            name: 'Cloud C',
            kind: 'openrouter',
            harnessType: 'claude',
            modelId: 'anthropic/claude-sonnet-4.5',
          },
        })
      ).statusCode,
    ).toBe(201);

    const createB = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'prov-b',
        name: 'Backup B',
        kind: 'custom',
        harnessType: 'claude',
        baseUrl: 'http://backup:8080',
        modelId: 'local-model',
        httpTimeoutMs: 120_000,
        fallbackProviderId: 'prov-c',
      },
    });
    expect(createB.statusCode).toBe(201);
    expect(createB.json().provider.httpTimeoutMs).toBe(120_000);
    expect(createB.json().provider.fallbackProviderId).toBe('prov-c');

    const createA = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers,
      payload: {
        id: 'prov-a',
        name: 'Workstation A',
        kind: 'custom',
        harnessType: 'codex',
        baseUrl: 'http://my-workstation:8080/v1',
        modelId: 'local-model',
        httpTimeoutMs: 180_000,
        fallbackProviderId: 'prov-b',
      },
    });
    expect(createA.statusCode).toBe(201);
    expect(createA.json().provider.httpTimeoutMs).toBe(180_000);
    expect(createA.json().provider.fallbackProviderId).toBe('prov-b');

    // 2-node cycle rejected: B -> A when A -> B
    const cycle2Res = await app.inject({
      method: 'PATCH',
      url: '/api/providers/prov-b',
      headers,
      payload: { fallbackProviderId: 'prov-a' },
    });
    expect(cycle2Res.statusCode).toBe(400);
    expect(cycle2Res.json().code).toBe('INVALID_FALLBACK_PROVIDER');

    // 3-node cycle rejected: C -> A when A -> B -> C
    const cycle3Res = await app.inject({
      method: 'PATCH',
      url: '/api/providers/prov-c',
      headers,
      payload: { fallbackProviderId: 'prov-a' },
    });
    expect(cycle3Res.statusCode).toBe(400);
    expect(cycle3Res.json().code).toBe('INVALID_FALLBACK_PROVIDER');

    // Deleting prov-b clears fallbackProviderId on prov-a (ON DELETE SET NULL parity)
    const delB = await app.inject({
      method: 'DELETE',
      url: '/api/providers/prov-b',
      headers,
    });
    expect(delB.statusCode).toBe(204);

    const getA = await app.inject({
      method: 'GET',
      url: '/api/providers/prov-a',
      headers,
    });
    expect(getA.statusCode).toBe(200);
    expect(getA.json().provider.fallbackProviderId).toBeNull();

    // Clearing httpTimeoutMs with null works
    const clearTimeoutRes = await app.inject({
      method: 'PATCH',
      url: '/api/providers/prov-a',
      headers,
      payload: { httpTimeoutMs: null },
    });
    expect(clearTimeoutRes.statusCode).toBe(200);
    expect(clearTimeoutRes.json().provider.httpTimeoutMs).toBeNull();

    await app.close();
  });
});

describe('System settings boot + live wiring', () => {
  const authHeaders = { authorization: 'Bearer test-api-key' };

  it('applies DB-persisted overrides at boot (authentik flows, release repo, delegated MCP, auth-fail limiter)', async () => {
    const store = new InMemorySystemSettingsStore();
    await store.patchOverrides(
      {
        authentikAuthorizationFlowSlug: 'custom-auth-flow',
        authentikInvalidationFlowSlug: 'custom-inval-flow',
        runnerUpdateGithubRepo: 'acme/runner-updates',
        mcpDelegatedDiscoveryTimeoutMs: 15_000,
        mcpDelegatedCallTimeoutMs: 45_000,
        mcpDelegatedMaxResponseBytes: 4_194_304,
        mcpDelegatedCacheTtlMs: 60_000,
        // The Web/REST auth-fail limiter is configured independently from the
        // MCP endpoint's `mcpAuthFailRateLimitMax` budget.
        apiAuthFailRateLimitMax: 2,
        mcpAuthFailRateLimitMax: 15,
        shipMaxCiFixAttempts: 7,
        shipMaxReviewFixAttempts: 6,
      },
      'tester',
    );
    const app = await buildApp({
      config: createTestConfig(),
      systemSettingsStore: store,
    });

    // Authentik flow defaults come from the settings store, not boot config.
    expect(app.ctx.authentikAdmin.getFlowDefaults()).toMatchObject({
      authorizationFlowSlug: 'custom-auth-flow',
      invalidationFlowSlug: 'custom-inval-flow',
    });
    // Runner release resolver repo is settings-backed from first boot.
    expect(app.ctx.runnerReleaseResolver.getRepo()).toBe('acme/runner-updates');
    // Delegated MCP client timeouts/size caps are settings-backed from boot.
    expect(app.ctx.delegatedMcpClient.getRuntimeConfig()).toEqual({
      discoveryTimeoutMs: 15_000,
      callTimeoutMs: 45_000,
      maxResponseBytes: 4_194_304,
      cacheTtlMs: 60_000,
    });
    // Ship runner retry limits are settings-backed from boot.
    expect(app.ctx.shipRunner.getRuntimeConfig()).toMatchObject({
      maxCiFixAttempts: 7,
      maxReviewFixAttempts: 6,
    });

    // Web API auth-fail limiter honours the boot override: with max=2 the
    // third failed-auth request within the window is locked out with 429
    // (the code default of 60 would still return 401).
    const bad = { authorization: 'Bearer definitely-not-a-valid-key' };
    const r1 = await app.inject({ method: 'GET', url: '/api/settings', headers: bad });
    const r2 = await app.inject({ method: 'GET', url: '/api/settings', headers: bad });
    const r3 = await app.inject({ method: 'GET', url: '/api/settings', headers: bad });
    expect(r1.statusCode).toBe(401);
    expect(r2.statusCode).toBe(401);
    expect(r3.statusCode).toBe(429);

    await app.close();
  });

  it('keeps mcpAuthFailRateLimitMax independent from the Web API auth-fail limiter', async () => {
    const store = new InMemorySystemSettingsStore();
    await store.patchOverrides({ mcpAuthFailRateLimitMax: 2 }, 'tester');
    const app = await buildApp({
      config: createTestConfig(),
      systemSettingsStore: store,
    });

    // With only the MCP limit set low, the Web/REST limiter keeps its own
    // default budget (60): repeated bad credentials stay 401, never 429.
    const bad = { authorization: 'Bearer definitely-not-a-valid-key' };
    for (let i = 0; i < 5; i += 1) {
      const res = await app.inject({ method: 'GET', url: '/api/settings', headers: bad });
      expect(res.statusCode).toBe(401);
    }

    await app.close();
  });

  it('applies apiAuthFailRateLimitMax live via PATCH without a restart', async () => {
    const app = await buildApp({ config: createTestConfig() });

    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders,
      payload: { apiAuthFailRateLimitMax: 2 },
    });
    expect(patch.statusCode).toBe(200);

    // The live limiter now locks out after 2 failed auths in the window.
    const bad = { authorization: 'Bearer definitely-not-a-valid-key' };
    const r1 = await app.inject({ method: 'GET', url: '/api/settings', headers: bad });
    const r2 = await app.inject({ method: 'GET', url: '/api/settings', headers: bad });
    const r3 = await app.inject({ method: 'GET', url: '/api/settings', headers: bad });
    expect(r1.statusCode).toBe(401);
    expect(r2.statusCode).toBe(401);
    expect(r3.statusCode).toBe(429);

    await app.close();
  });

  it('propagates live setting changes to the release resolver, delegated client, and authentik admin', async () => {
    const app = await buildApp({ config: createTestConfig() });

    // Boot defaults (no overrides, no matching env vars).
    expect(app.ctx.runnerReleaseResolver.getRepo()).toBe('ckchessmaster/agent-mesh');
    expect(app.ctx.delegatedMcpClient.getRuntimeConfig().callTimeoutMs).toBe(30_000);

    const res = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders,
      payload: {
        runnerUpdateGithubRepo: 'acme/live-updates',
        mcpDelegatedCallTimeoutMs: 90_000,
        authentikAuthorizationFlowSlug: 'live-auth-flow',
        shipMaxCiFixAttempts: 8,
        shipMaxReviewFixAttempts: 1,
      },
    });
    expect(res.statusCode).toBe(200);

    // onChange wiring pushes each subsystem live.
    expect(app.ctx.runnerReleaseResolver.getRepo()).toBe('acme/live-updates');
    expect(app.ctx.delegatedMcpClient.getRuntimeConfig().callTimeoutMs).toBe(90_000);
    expect(app.ctx.authentikAdmin.getFlowDefaults().authorizationFlowSlug).toBe('live-auth-flow');
    expect(app.ctx.shipRunner.getRuntimeConfig()).toMatchObject({
      maxCiFixAttempts: 8,
      maxReviewFixAttempts: 1,
    });

    // Clearing the repo override restores the code default through onChange.
    const reset = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders,
      payload: { runnerUpdateGithubRepo: null },
    });
    expect(reset.statusCode).toBe(200);
    expect(app.ctx.runnerReleaseResolver.getRepo()).toBe('ckchessmaster/agent-mesh');

    // Resetting the ship retry limits (null) restores the code defaults live.
    const shipReset = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders,
      payload: { shipMaxCiFixAttempts: null, shipMaxReviewFixAttempts: null },
    });
    expect(shipReset.statusCode).toBe(200);
    expect(app.ctx.shipRunner.getRuntimeConfig()).toMatchObject({
      maxCiFixAttempts: 3,
      maxReviewFixAttempts: 2,
    });

    // Fleet defaults: a DB override enters the centrally managed set pushed
    // to runners; resetting it drops the key (runners revert it to boot).
    const fleetPatch = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders,
      payload: { runnerWorktreeTtlHours: 12 },
    });
    expect(fleetPatch.statusCode).toBe(200);
    expect(app.ctx.runnerHub.getFleetDefaults()).toEqual({ worktreeTtlHours: 12 });

    const fleetReset = await app.inject({
      method: 'PATCH',
      url: '/api/settings',
      headers: authHeaders,
      payload: { runnerWorktreeTtlHours: null },
    });
    expect(fleetReset.statusCode).toBe(200);
    expect(app.ctx.runnerHub.getFleetDefaults()).toEqual({});

    await app.close();
  });
});
