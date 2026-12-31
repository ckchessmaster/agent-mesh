import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryTurnToken } from '../memories/memory-token.js';
import {
  EphemeralDbService,
  InMemoryEphemeralDbStore,
  type EphemeralDbAdminClient,
  type EphemeralDbAdminDriver,
} from '../ephemeral-db/index.js';
import { registerEphemeralDbRunnerRoutes } from './ephemeral-dbs.js';

function createFakeDriver(): EphemeralDbAdminDriver {
  const client: EphemeralDbAdminClient = {
    async query() {
      return { rows: [] };
    },
  };
  return {
    ping: vi.fn(async () => true),
    withAdminClient: (fn) => fn(client),
    withDatabaseClient: (_db, fn) => fn(client),
    close: vi.fn(async () => undefined),
  };
}

describe('Runner ephemeral DB routes (/api/runner/ephemeral-dbs)', () => {
  it('enforces HMAC turn token auth and strict session isolation', async () => {
    const secret = Buffer.alloc(32, 7);
    const store = new InMemoryEphemeralDbStore();
    const svc = new EphemeralDbService({
      config: {
        adminUrl: 'postgresql://prov:pw@ephemeral-pg.test.svc.cluster.local:5432/ephemeral_admin',
        controlPlaneDatabaseUrl: 'postgresql://app:pw@prod-pg.svc.cluster.local:5432/agentmesh',
        allowedHosts: ['ephemeral-pg.test.svc.cluster.local:5432'],
        inClusterHost: 'ephemeral-pg.test.svc.cluster.local',
        inClusterPort: 5432,
        inClusterSslmode: 'require',
        lanHost: '192.168.1.50',
        lanPort: 5432,
        lanSslmode: 'require',
        defaultTtlMinutes: 60,
        maxTtlMinutes: 240,
        sessionIdleTtlMinutes: 1440,
        maxGlobalLeases: 10,
        maxSessionLeases: 3,
        maxProjectLeases: 10,
        orphanGraceMs: 300_000,
        maxDropAttempts: 5,
      },
      store,
      driver: createFakeDriver(),
    });

    const app = Fastify();
    registerEphemeralDbRunnerRoutes(app, {
      ephemeralDbService: svc,
      turnTokenSecret: secret,
    });
    await app.ready();

    const unauth = await app.inject({ method: 'GET', url: '/api/runner/ephemeral-dbs' });
    expect(unauth.statusCode).toBe(401);

    const tokenA = createMemoryTurnToken(secret, {
      sessionId: 'sess-a',
      projectId: 'proj-a',
      turnId: 'turn-1',
    });
    const tokenB = createMemoryTurnToken(secret, {
      sessionId: 'sess-b',
      projectId: 'proj-a',
      turnId: 'turn-2',
    });

    const createdRes = await app.inject({
      method: 'POST',
      url: '/api/runner/ephemeral-dbs',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {},
    });
    expect(createdRes.statusCode).toBe(201);
    const created = createdRes.json() as { leaseId: string; dbName: string };

    // Session B cannot list or drop Session A's database
    const listB = await app.inject({
      method: 'GET',
      url: '/api/runner/ephemeral-dbs',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(listB.statusCode).toBe(200);
    expect(listB.json().leases).toEqual([]);

    const dropB = await app.inject({
      method: 'DELETE',
      url: `/api/runner/ephemeral-dbs/${created.leaseId}`,
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(dropB.statusCode).toBe(403);

    // Session A can drop its own database
    const dropA = await app.inject({
      method: 'DELETE',
      url: `/api/runner/ephemeral-dbs/${created.leaseId}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(dropA.statusCode).toBe(200);
    expect(dropA.json().status).toBe('dropped');

    await app.close();
  });

  it('DELETE /api/sessions/:id snapshots leases before sessionStore.delete() clears session_id', async () => {
    const { registerSessionRoutes } = await import('./sessions.js');
    const { InMemorySessionStore } = await import('../sessions/session-store.js');
    const { SessionEventBus } = await import('../sessions/event-bus.js');

    const callOrder: string[] = [];
    const sessionStore = new InMemorySessionStore();
    const created = await sessionStore.create({
      id: 'sess-delete-order',
      title: 'To delete',
      mode: 'autopilot',
      phase: 'implement',
      status: 'idle',
    });
    const origDelete = sessionStore.delete.bind(sessionStore);
    sessionStore.delete = async (id: string) => {
      callOrder.push(`delete:${id}`);
      return origDelete(id);
    };

    const fakeLease = { id: 'lease-1', dbName: 'agentmesh_test_0123456789abcdef' };
    const droppedWith: unknown[] = [];
    const app = Fastify();
    registerSessionRoutes(app, {
      sessionStore,
      orchestrator: {} as never,
      eventBus: new SessionEventBus(),
      ephemeralDbService: {
        async listSessionLeases(sessionId: string) {
          callOrder.push(`list:${sessionId}`);
          return sessionId === created.id ? [fakeLease] : [];
        },
        async dropSessionLeases(sessionId: string, preloadedLeases?: unknown[]) {
          callOrder.push(`drop:${sessionId}`);
          droppedWith.push(preloadedLeases);
        },
      },
    });
    await app.ready();

    // 404 delete must not call dropSessionLeases
    const missing = await app.inject({ method: 'DELETE', url: '/api/sessions/nonexistent' });
    expect(missing.statusCode).toBe(404);
    expect(droppedWith).toHaveLength(0);

    // 204 delete must list BEFORE delete and pass captured leases to dropSessionLeases
    callOrder.length = 0;
    const ok = await app.inject({ method: 'DELETE', url: `/api/sessions/${created.id}` });
    expect(ok.statusCode).toBe(204);
    expect(callOrder.slice(0, 3)).toEqual([
      `list:${created.id}`,
      `delete:${created.id}`,
      `drop:${created.id}`,
    ]);
    expect(droppedWith[0]).toEqual([fakeLease]);

    await app.close();
  });
});
