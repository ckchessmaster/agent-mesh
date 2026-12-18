import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryProviderAccountStore } from '../routing/provider-store.js';
import type { RunnerHub } from '../runner/runner-hub.js';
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

  const setup = async (opts: { makeRunnerHub?: (tokenId: string) => RunnerHub } = {}) => {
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
      ...(opts.makeRunnerHub ? { runnerHub: opts.makeRunnerHub(created.runnerToken.id) } : {}),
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

  it('auto-disables Strata providers bound to a connected runner whose runnerId differs from the token when the token is deleted', async () => {
    // Simulates the real RunnerHub: disconnectByTokenId synchronously removes
    // the runner, so provider sync must collect runner IDs beforehand.
    const runners: Array<{ runnerId: string; authTokenId: string }> = [];
    const makeRunnerHub = (tokenId: string): RunnerHub => {
      runners.push({ runnerId: 'gpu-node-01', authTokenId: tokenId });
      return {
        listRunners: () => runners.slice(),
        disconnectByTokenId: (id: string) => {
          let count = 0;
          for (let i = runners.length - 1; i >= 0; i -= 1) {
            if (runners[i].authTokenId === id) {
              runners.splice(i, 1);
              count += 1;
            }
          }
          return count;
        },
      } as unknown as RunnerHub;
    };
    const { app, providerStore, tokenId } = await setup({ makeRunnerHub });
    await providerStore.create({
      id: 'strata-gpu',
      name: 'Strata GPU Node',
      kind: 'strata',
      harnessType: 'claude',
      modelId: 'qwen4-35b',
      commandPrefix: [],
      strataRunnerId: 'gpu-node-01',
      strataInstanceId: 'default',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/runner-tokens/${tokenId}`,
    });
    expect(res.statusCode).toBe(204);
    // Runner already disconnected from the hub, but its runnerId was captured
    // before the disconnect, so this provider is still auto-disabled.
    expect((await providerStore.getById('strata-gpu'))?.enabled).toBe(false);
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