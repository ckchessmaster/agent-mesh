import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryProviderAccountStore } from '../routing/provider-store.js';
import { InMemoryRunnerTokenStore } from '../runner/runner-token-store.js';
import { registerRunnerTokenRoutes } from './runner-tokens.js';

describe('registerRunnerTokenRoutes provider sync', () => {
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
    const runnerTokenStore = new InMemoryRunnerTokenStore();
    const providerStore = new InMemoryProviderAccountStore(randomBytes(32));
    await providerStore.create({
      id: 'strata-beeline',
      name: 'Strata Beeline Laptop',
      kind: 'strata',
      harnessType: 'claude',
      modelId: 'qwen4-35b',
      commandPrefix: [],
      strataRunnerId: 'beeline-laptop',
      strataInstanceId: 'default',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    await providerStore.create({
      id: 'strata-chris',
      name: 'Strata Chris Desktop',
      kind: 'strata',
      harnessType: 'claude',
      modelId: 'qwen4-35b',
      commandPrefix: [],
      strataRunnerId: 'chris-desktop',
      strataInstanceId: 'default',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    const created = await runnerTokenStore.create('beeline-laptop', {
      gpuInference: true,
    });
    registerRunnerTokenRoutes(app, {
      runnerTokenStore,
      providerStore,
    });
    return { app, runnerTokenStore, providerStore, tokenId: created.runnerToken.id };
  };

  it('auto-disables Strata providers when gpuInference is turned off and re-enables when turned back on', async () => {
    const { app, providerStore, tokenId } = await setup();

    const offRes = await app.inject({
      method: 'PATCH',
      url: `/api/runner-tokens/${tokenId}`,
      payload: { gpuInference: false },
    });
    expect(offRes.statusCode).toBe(200);
    expect((await providerStore.getById('strata-beeline'))?.enabled).toBe(false);
    expect((await providerStore.getById('strata-chris'))?.enabled).toBe(true);

    const onRes = await app.inject({
      method: 'PATCH',
      url: `/api/runner-tokens/${tokenId}`,
      payload: { gpuInference: true },
    });
    expect(onRes.statusCode).toBe(200);
    expect((await providerStore.getById('strata-beeline'))?.enabled).toBe(true);
  });

  it('leaves providers untouched when the patch does not change gpuInference', async () => {
    const { app, providerStore, tokenId } = await setup();
    const res = await app.inject({
      method: 'PATCH',
      url: `/api/runner-tokens/${tokenId}`,
      payload: { priority: 5 },
    });
    expect(res.statusCode).toBe(200);
    expect((await providerStore.getById('strata-beeline'))?.enabled).toBe(true);
  });

  it('auto-disables Strata providers when the token is deleted', async () => {
    const { app, providerStore, tokenId } = await setup();
    const res = await app.inject({
      method: 'DELETE',
      url: `/api/runner-tokens/${tokenId}`,
    });
    expect(res.statusCode).toBe(204);
    expect((await providerStore.getById('strata-beeline'))?.enabled).toBe(false);
    expect((await providerStore.getById('strata-chris'))?.enabled).toBe(true);
  });

  it('returns 404 and leaves providers untouched when the token does not exist', async () => {
    const { app, providerStore } = await setup();
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/runner-tokens/does-not-exist',
    });
    expect(res.statusCode).toBe(404);
    expect((await providerStore.getById('strata-beeline'))?.enabled).toBe(true);
  });
});