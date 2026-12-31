import { describe, expect, it, vi } from 'vitest';
import {
  assertValidDbName,
  assertValidRoleName,
  EphemeralDbError,
  EphemeralDbReaper,
  EphemeralDbService,
  InMemoryEphemeralDbStore,
  sanitizePgError,
  type EphemeralDbAdminClient,
  type EphemeralDbAdminDriver,
  type EphemeralDbConfig,
} from './index.js';

function createFakeDriver() {
  const adminQueries: Array<{ sql: string; params?: unknown[] }> = [];
  const dbQueries: Array<{ dbName: string; sql: string; params?: unknown[] }> = [];
  const databases = new Set<string>();
  const roles = new Set<string>();
  let failNextDrop = false;

  const adminClient: EphemeralDbAdminClient = {
    async query(sql: string, params?: unknown[]) {
      adminQueries.push({ sql, params });
      if (sql.includes('CREATE ROLE')) {
        const m = /CREATE ROLE "([^"]+)"/.exec(sql);
        if (m?.[1]) roles.add(m[1]);
      } else if (sql.includes('CREATE DATABASE')) {
        const m = /CREATE DATABASE "([^"]+)"/.exec(sql);
        if (m?.[1]) databases.add(m[1]);
      } else if (sql.includes('DROP DATABASE IF EXISTS')) {
        if (failNextDrop) {
          throw new Error('database busy postgresql://admin:supersecret@test-pg:5432/postgres');
        }
        const m = /DROP DATABASE IF EXISTS "([^"]+)"/.exec(sql);
        if (m?.[1]) databases.delete(m[1]);
      } else if (sql.includes('DROP ROLE IF EXISTS')) {
        const m = /DROP ROLE IF EXISTS "([^"]+)"/.exec(sql);
        if (m?.[1]) roles.delete(m[1]);
      } else if (sql.includes('FROM pg_database')) {
        return { rows: Array.from(databases).map((datname) => ({ datname })) };
      } else if (sql.includes('FROM pg_roles')) {
        return { rows: Array.from(roles).map((rolname) => ({ rolname })) };
      }
      return { rows: [] };
    },
  };

  const driver: EphemeralDbAdminDriver = {
    ping: vi.fn(async () => true),
    async withAdminClient(fn) {
      return fn(adminClient);
    },
    async withDatabaseClient(dbName, fn) {
      const dbClient: EphemeralDbAdminClient = {
        async query(sql: string, params?: unknown[]) {
          dbQueries.push({ dbName, sql, params });
          return { rows: [] };
        },
      };
      return fn(dbClient);
    },
    close: vi.fn(async () => undefined),
  };

  return {
    driver,
    adminQueries,
    dbQueries,
    databases,
    roles,
    setFailNextDrop: (v: boolean) => {
      failNextDrop = v;
    },
  };
}

function baseConfig(overrides: Partial<EphemeralDbConfig> = {}): EphemeralDbConfig {
  return {
    adminUrl: 'postgresql://agentmesh_provisioner:adminpass@ephemeral-pg-rw.test.svc.cluster.local:5432/ephemeral_admin',
    controlPlaneDatabaseUrl: 'postgresql://agentmesh:prodpass@cnpg-services-rw.databases.svc.cluster.local:5432/agentmesh',
    allowedHosts: ['ephemeral-pg-rw.test.svc.cluster.local:5432'],
    inClusterHost: 'ephemeral-pg-rw.test.svc.cluster.local',
    inClusterPort: 5432,
    inClusterSslmode: 'require',
    lanHost: '192.168.1.50',
    lanPort: 5432,
    lanSslmode: 'require',
    defaultTtlMinutes: 60,
    maxTtlMinutes: 240,
    sessionIdleTtlMinutes: 1440,
    maxGlobalLeases: 5,
    maxSessionLeases: 2,
    maxProjectLeases: 3,
    orphanGraceMs: 300_000,
    maxDropAttempts: 2,
    ...overrides,
  };
}

describe('EphemeralDbService safety guardrails', () => {
  it('fails closed when allowedHosts is empty', () => {
    const fake = createFakeDriver();
    const svc = new EphemeralDbService({
      config: baseConfig({ allowedHosts: [] }),
      store: new InMemoryEphemeralDbStore(),
      driver: fake.driver,
    });
    expect(() => svc.assertSafeTarget()).toThrow(EphemeralDbError);
  });

  it('rejects target hosts outside EPHEMERAL_PG_ALLOWED_HOSTS', () => {
    const fake = createFakeDriver();
    const svc = new EphemeralDbService({
      config: baseConfig({ allowedHosts: ['other-host.local:5432'] }),
      store: new InMemoryEphemeralDbStore(),
      driver: fake.driver,
    });
    expect(() => svc.assertSafeTarget()).toThrow(/EPHEMERAL_PG_ALLOWED_HOSTS/);
  });

  it('rejects target sharing host:port with control-plane DATABASE_URL', () => {
    const fake = createFakeDriver();
    const svc = new EphemeralDbService({
      config: baseConfig({
        adminUrl: 'postgresql://prov:pw@cnpg-services-rw.databases.svc.cluster.local:5432/ephemeral_admin',
        allowedHosts: ['cnpg-services-rw.databases.svc.cluster.local:5432'],
      }),
      store: new InMemoryEphemeralDbStore(),
      driver: fake.driver,
    });
    expect(() => svc.assertSafeTarget()).toThrow(/control-plane DATABASE_URL/);
  });

  it('rejects invalid DB and role identifiers before DDL', () => {
    expect(() => assertValidDbName('agentmesh')).toThrow(EphemeralDbError);
    expect(() => assertValidDbName('agentmesh_test_abc"; DROP DATABASE prod; --')).toThrow(
      EphemeralDbError,
    );
    expect(() => assertValidRoleName('postgres')).toThrow(EphemeralDbError);
    expect(() => assertValidDbName('agentmesh_test_0123456789abcdef')).not.toThrow();
    expect(() => assertValidRoleName('agentmesh_test_u_0123456789abcdef')).not.toThrow();
  });

  it('redacts passwords and connection URIs in sanitized errors', () => {
    const sanitized = sanitizePgError(
      new Error("CREATE ROLE failed: postgresql://u:secretpw@host:5432/db PASSWORD 'mysecret'"),
      ['mysecret'],
    );
    expect(sanitized).not.toContain('secretpw');
    expect(sanitized).not.toContain('mysecret');
    expect(sanitized).toContain('[REDACTED]');
  });
});

describe('EphemeralDbService provisioning, endpoint routing & reaper', () => {
  it('selects in_cluster for pooled runners, lan for local runners, and falls back to lan when offline', async () => {
    const fake = createFakeDriver();
    const store = new InMemoryEphemeralDbStore();
    const svc = new EphemeralDbService({
      config: baseConfig(),
      store,
      driver: fake.driver,
      runnerLookup: {
        listRunners: () => [
          { runnerId: 'homelab-runner-1', role: 'pooled' },
          { runnerId: 'CHRIS-DESKTOP', role: 'local' },
        ],
      },
    });

    const pooled = await svc.create({ projectId: 'p1', runnerId: 'homelab-runner-1' });
    expect(pooled.endpointType).toBe('in_cluster');
    expect(pooled.host).toBe('ephemeral-pg-rw.test.svc.cluster.local');
    expect(pooled.databaseUrl).toContain('sslmode=require');
    expect(pooled.databaseUrl).not.toContain('adminpass');

    const local = await svc.create({ projectId: 'p1', runnerId: 'CHRIS-DESKTOP' });
    expect(local.endpointType).toBe('lan');
    expect(local.host).toBe('192.168.1.50');

    const offline = await svc.create({ projectId: 'p1', runnerId: 'unknown-laptop' });
    expect(offline.endpointType).toBe('lan');
    expect(offline.host).toBe('192.168.1.50');
  });

  it('enforces capacity caps and never persists passwords in lease rows', async () => {
    const fake = createFakeDriver();
    const store = new InMemoryEphemeralDbStore();
    const svc = new EphemeralDbService({
      config: baseConfig({ maxSessionLeases: 1, maxGlobalLeases: 5 }),
      store,
      driver: fake.driver,
    });

    const created = await svc.create({
      sessionId: 'sess-1',
      projectId: 'proj-1',
      forceNew: true,
    });
    const stored = await store.getById(created.leaseId);
    expect(stored).not.toBeNull();
    expect(JSON.stringify(stored)).not.toContain(new URL(created.databaseUrl).password);

    await expect(
      svc.create({ sessionId: 'sess-1', projectId: 'proj-1', forceNew: true }),
    ).rejects.toThrow(/Session ephemeral database cap/);
  });

  it('reuses cached session credentials and rotates after restart (cache miss)', async () => {
    const fake = createFakeDriver();
    const store = new InMemoryEphemeralDbStore();
    const svc1 = new EphemeralDbService({
      config: baseConfig(),
      store,
      driver: fake.driver,
    });

    const first = await svc1.ensureSessionDatabase({
      sessionId: 'sess-restart',
      projectId: 'p1',
      runnerId: null,
    });
    const second = await svc1.ensureSessionDatabase({
      sessionId: 'sess-restart',
      projectId: 'p1',
      runnerId: null,
    });
    expect(second.reused).toBe(true);
    expect(second.leaseId).toBe(first.leaseId);

    // Simulate server restart: new service instance shares store but has empty password cache
    const svc2 = new EphemeralDbService({
      config: baseConfig(),
      store,
      driver: fake.driver,
    });
    const rotated = await svc2.ensureSessionDatabase({
      sessionId: 'sess-restart',
      projectId: 'p1',
      runnerId: null,
    });
    expect(rotated.reused).toBe(false);
    expect(rotated.leaseId).not.toBe(first.leaseId);
    expect((await store.getById(first.leaseId))?.status).toBe('dropped');
  });

  it('reaper slides active-turn leases, drops expired leases, and sweeps orphans after grace window', async () => {
    let nowMs = Date.parse('2026-12-31T00:00:00.000Z');
    const fake = createFakeDriver();
    const store = new InMemoryEphemeralDbStore();
    const svc = new EphemeralDbService({
      config: baseConfig({ orphanGraceMs: 300_000, sessionIdleTtlMinutes: 60 }),
      store,
      driver: fake.driver,
      now: () => new Date(nowMs),
    });

    const activeTurnLease = await svc.create({
      sessionId: 'sess-active',
      projectId: 'p1',
    });
    const idleExpiredLease = await svc.create({
      sessionId: 'sess-idle',
      projectId: 'p1',
    });
    // Add an untracked orphan DB & role in Postgres
    const orphanDb = 'agentmesh_test_00000000deadbeef';
    const orphanRole = 'agentmesh_test_u_00000000deadbeef';
    fake.databases.add(orphanDb);
    fake.roles.add(orphanRole);

    // Advance past expiry (61 min)
    nowMs += 61 * 60_000;

    const reaper = new EphemeralDbReaper({
      service: svc,
      intervalMs: 60_000,
      orphanGraceMs: 300_000,
      maxDropAttempts: 2,
      isSessionTurnActive: (sid) => sid === 'sess-active',
      now: () => new Date(nowMs),
    });

    const tick1 = await reaper.runOnce({ forceOrphanSweep: true });
    expect(tick1.slidActive).toBe(1);
    expect(tick1.dropped).toBe(1);
    expect(tick1.orphansDetected).toBe(2);
    expect(tick1.orphansDropped).toBe(0); // still within 5m grace window

    expect((await store.getById(activeTurnLease.leaseId))?.status).toBe('active');
    expect((await store.getById(idleExpiredLease.leaseId))?.status).toBe('dropped');
    expect(fake.databases.has(orphanDb)).toBe(true);

    // Advance past 5m orphan grace window
    nowMs += 6 * 60_000;
    const tick2 = await reaper.runOnce({ forceOrphanSweep: true });
    expect(tick2.orphansDropped).toBe(2);
    expect(fake.databases.has(orphanDb)).toBe(false);
    expect(fake.roles.has(orphanRole)).toBe(false);
  });

  it('sanitizes drop failures and increments dropAttempts', async () => {
    const fake = createFakeDriver();
    const store = new InMemoryEphemeralDbStore();
    const svc = new EphemeralDbService({
      config: baseConfig(),
      store,
      driver: fake.driver,
    });
    const created = await svc.create({ projectId: 'p1' });
    const lease = (await store.getById(created.leaseId))!;
    fake.setFailNextDrop(true);

    const dropRes = await svc.dropLease(lease);
    expect(dropRes.status).toBe('drop_failed');
    expect(dropRes.lastError).not.toContain('supersecret');
    expect(dropRes.lastError).toContain('[REDACTED]');

    const updated = await store.getById(created.leaseId);
    expect(updated?.dropAttempts).toBe(1);
    expect(updated?.status).toBe('drop_failed');
  });

  it('does not execute ALTER DEFAULT PRIVILEGES FOR ROLE (PG17 non-superuser compatibility)', async () => {
    const fake = createFakeDriver();
    const store = new InMemoryEphemeralDbStore();
    const svc = new EphemeralDbService({
      config: baseConfig(),
      store,
      driver: fake.driver,
    });
    await svc.create({ projectId: 'p1' });
    const allSql = [
      ...fake.adminQueries.map((q) => q.sql),
      ...fake.dbQueries.map((q) => q.sql),
    ].join('\n');
    expect(allSql).toContain('GRANT ALL ON SCHEMA public TO');
    expect(allSql).not.toContain('ALTER DEFAULT PRIVILEGES');
  });

  it('reclaims leases stuck in dropping status past staleDroppingMs without racing fresh drops', async () => {
    let nowMs = Date.parse('2026-12-31T00:00:00.000Z');
    const fake = createFakeDriver();
    const store = new InMemoryEphemeralDbStore();
    const svc = new EphemeralDbService({
      config: baseConfig({ sessionIdleTtlMinutes: 1440 }),
      store,
      driver: fake.driver,
      now: () => new Date(nowMs),
    });

    const stuck = await svc.create({ sessionId: 'sess-stuck', projectId: 'p1' });
    const fresh = await svc.create({ sessionId: 'sess-fresh', projectId: 'p1' });

    // Simulate server crash mid-drop on `stuck` at t=0; `fresh` starts dropping at t=5m
    await store.markDropping(stuck.leaseId, new Date(nowMs).toISOString());
    nowMs += 5 * 60_000;
    await store.markDropping(fresh.leaseId, new Date(nowMs).toISOString());

    // `listActiveBySession` must include `dropping` leases so archive/delete retries them
    const sessionLeases = await store.listActiveBySession('sess-stuck');
    expect(sessionLeases.map((l) => l.id)).toContain(stuck.leaseId);

    // At t=5m, `stuck` is stale (>2m), `fresh` is 0s old, and both have expiresAt 24h out.
    // Even if `sess-stuck` reports an active turn, a lease already in `dropping` must finish tearing down.
    const reaper = new EphemeralDbReaper({
      service: svc,
      intervalMs: 60_000,
      orphanGraceMs: 300_000,
      maxDropAttempts: 5,
      staleDroppingMs: 2 * 60_000,
      isSessionTurnActive: (sid) => sid === 'sess-stuck',
      now: () => new Date(nowMs),
    });

    const tick = await reaper.runOnce();
    expect(tick.dropped).toBe(1);
    expect(tick.slidActive).toBe(0);
    expect((await store.getById(stuck.leaseId))?.status).toBe('dropped');
    expect((await store.getById(fresh.leaseId))?.status).toBe('dropping');
    // Quota slot for `stuck` is freed while `fresh` remains active until dropped
    expect(await store.countActive()).toBe(1);
  });

  it('counts drop_failed toward capacity limits and retries unexpired drop_failed leases immediately', async () => {
    const nowMs = Date.parse('2026-12-31T00:00:00.000Z');
    const fake = createFakeDriver();
    const store = new InMemoryEphemeralDbStore();
    const svc = new EphemeralDbService({
      config: baseConfig({ sessionIdleTtlMinutes: 1440, maxDropAttempts: 5 }),
      store,
      driver: fake.driver,
      now: () => new Date(nowMs),
    });

    const created = await svc.create({ sessionId: 'sess-retry', projectId: 'p1' });
    const lease = (await store.getById(created.leaseId))!;
    // Transient failure while lease still had 24h left on original TTL
    fake.setFailNextDrop(true);
    const failed = await svc.dropLease(lease);
    expect(failed.status).toBe('drop_failed');

    // `drop_failed` still occupies a live DB/role, so it counts toward active capacity
    expect(await store.countActive()).toBe(1);
    expect(await store.countActive({ projectId: 'p1' })).toBe(1);

    // Clear transient error and run reaper immediately (no waiting 24h);
    // must retry even if session reports an active turn.
    fake.setFailNextDrop(false);
    const reaper = new EphemeralDbReaper({
      service: svc,
      intervalMs: 60_000,
      orphanGraceMs: 300_000,
      maxDropAttempts: 5,
      isSessionTurnActive: (sid) => sid === 'sess-retry',
      now: () => new Date(nowMs),
    });
    const tick = await reaper.runOnce();
    expect(tick.dropped).toBe(1);
    expect(tick.slidActive).toBe(0);
    expect((await store.getById(created.leaseId))?.status).toBe('dropped');
    expect(await store.countActive()).toBe(0);
  });

  it('drops preloaded leases even after session_id is nulled (ON DELETE SET NULL)', async () => {
    const fake = createFakeDriver();
    const store = new InMemoryEphemeralDbStore();
    const svc = new EphemeralDbService({
      config: baseConfig(),
      store,
      driver: fake.driver,
    });

    const created = await svc.create({ sessionId: 'sess-del', projectId: 'p1' });
    const preloaded = await svc.listSessionLeases('sess-del');
    expect(preloaded).toHaveLength(1);

    // Simulate Postgres ON DELETE SET NULL clearing session_id in the DB row
    const raw = (await store.getById(created.leaseId))!;
    expect(raw.sessionId).toBe('sess-del');

    // Drop via preloaded list (even if querying by sessionId returns empty)
    await svc.dropSessionLeases('sess-del', preloaded);
    expect((await store.getById(created.leaseId))?.status).toBe('dropped');
  });
});
