import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryCliCompanionStore } from '../routing/companion-store.js';
import { InMemoryProviderAccountStore } from '../routing/provider-store.js';
import { registerCompanionRoutes } from './companions.js';

describe('registerCompanionRoutes provider sync', () => {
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
    const companionStore = new InMemoryCliCompanionStore();
    const providerStore = new InMemoryProviderAccountStore(randomBytes(32));
    await companionStore.create({
      id: 'aip',
      name: 'AIP',
      binary: 'aip',
      requiredRunnerLabels: [],
      stateDirs: [],
      enabled: true,
    });
    await providerStore.create({
      id: 'cli-aip',
      name: 'AIP Provider',
      kind: 'cli',
      harnessType: 'claude',
      modelId: '',
      commandPrefix: [],
      companionId: 'aip',
      scheduleJson: [],
      quotaConfigJson: {},
      enabled: true,
    });
    registerCompanionRoutes(app, {
      companionStore,
      providerStore,
    });
    return { app, companionStore, providerStore };
  };

  it('auto-disables providers when the companion is disabled and re-enables when re-enabled', async () => {
    const { app, providerStore } = await setup();

    const offRes = await app.inject({
      method: 'PATCH',
      url: '/api/companions/aip',
      payload: { enabled: false },
    });
    expect(offRes.statusCode).toBe(200);
    expect((await providerStore.getById('cli-aip'))?.enabled).toBe(false);

    const onRes = await app.inject({
      method: 'PATCH',
      url: '/api/companions/aip',
      payload: { enabled: true },
    });
    expect(onRes.statusCode).toBe(200);
    expect((await providerStore.getById('cli-aip'))?.enabled).toBe(true);
  });

  it('leaves providers untouched when the patch does not change enabled', async () => {
    const { app, providerStore } = await setup();
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/companions/aip',
      payload: { name: 'AIP Renamed' },
    });
    expect(res.statusCode).toBe(200);
    expect((await providerStore.getById('cli-aip'))?.enabled).toBe(true);
  });

  it('auto-disables providers when the companion is deleted', async () => {
    const { app, providerStore } = await setup();
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/companions/aip',
    });
    expect(res.statusCode).toBe(204);
    expect((await providerStore.getById('cli-aip'))?.enabled).toBe(false);
  });
});