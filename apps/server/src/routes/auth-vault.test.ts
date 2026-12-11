import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';

describe('/api/auth-vault routes', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function createTestApp() {
    const config = loadConfig({
      NODE_ENV: 'test',
      ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      RUNNER_SHARED_SECRET: 'test-runner-secret',
    });
    const app = await buildApp({ config });
    cleanups.push(() => app.close());
    return app;
  }

  it('lists metadata without secrets, returns 503 on capture when no runner is online, syncs, and deletes bundles', async () => {
    const app = await createTestApp();

    await app.ctx.cliAuthVaultStore.upsertBundle({
      scopeType: 'harness',
      scopeKey: 'claude',
      cliProfile: '',
      contentHash: 'hash-1',
      accountHint: 'chris@example.com',
      sourceRunnerId: 'k8s-runner',
      sourcePlatform: 'linux',
      files: [{ relativePath: '.credentials.json', contentBase64: 'c2VjcmV0' }],
    });

    const listRes = await app.inject({ method: 'GET', url: '/api/auth-vault' });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json() as {
      bundles: Array<Record<string, unknown>>;
      runners: unknown[];
    };
    expect(listBody.bundles).toHaveLength(1);
    expect(listBody.bundles[0]).toMatchObject({
      scopeType: 'harness',
      scopeKey: 'claude',
      accountHint: 'chris@example.com',
      version: 1,
    });
    expect(listBody.bundles[0]?.files).toBeUndefined();
    expect(listBody.bundles[0]?.encryptedBundle).toBeUndefined();

    // Capture with no online runners -> 503
    const capRes = await app.inject({ method: 'POST', url: '/api/auth-vault/capture', payload: {} });
    expect(capRes.statusCode).toBe(503);

    // Sync with no online runners -> 200 with empty runnerIds
    const syncRes = await app.inject({ method: 'POST', url: '/api/auth-vault/sync', payload: {} });
    expect(syncRes.statusCode).toBe(200);
    expect(syncRes.json()).toEqual({ runnerIds: [], bundleCount: 1 });

    // Delete bundle -> 200, then 404
    const id = String(listBody.bundles[0]?.id);
    const delRes = await app.inject({ method: 'DELETE', url: `/api/auth-vault/${id}` });
    expect(delRes.statusCode).toBe(200);
    const del404 = await app.inject({ method: 'DELETE', url: `/api/auth-vault/${id}` });
    expect(del404.statusCode).toBe(404);
  });
});
