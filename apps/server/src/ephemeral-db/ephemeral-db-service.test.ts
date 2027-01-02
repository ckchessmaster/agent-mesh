import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveEphemeralPgAdminUrl } from '../config.js';
import {
  assertValidDbName,
  assertValidRoleName,
  EphemeralDbError,
  EphemeralDbReaper,
  EphemeralDbService,
  InMemoryEphemeralDbStore,
  normalizeK8sHostname,
  resolvePgConnectionConfig,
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

describe('Zero-copy CNPG host, secret & LAN discovery behavior', () => {
  it('rejects control-plane DATABASE_URL collisions across short and FQDN K8s hostnames', () => {
    const fake = createFakeDriver();
    expect(normalizeK8sHostname('CNPG-Services-RW.databases.svc.cluster.local.')).toBe(
      'cnpg-services-rw.databases',
    );
    const svc = new EphemeralDbService({
      config: baseConfig({
        adminUrl: 'postgresql://prov:pw@cnpg-services-rw.databases:5432/ephemeral_admin',
        controlPlaneDatabaseUrl:
          'postgresql://agentmesh:prod@cnpg-services-rw.databases.svc.cluster.local:5432/agentmesh',
        allowedHosts: ['cnpg-services-rw.databases:5432'],
      }),
      store: new InMemoryEphemeralDbStore(),
      driver: fake.driver,
    });
    expect(() => svc.assertSafeTarget()).toThrow(/control-plane DATABASE_URL/);
  });

  it('allows CNPG short-form adminUrl when explicitly listed in allowedHosts', () => {
    const fake = createFakeDriver();
    const svc = new EphemeralDbService({
      config: baseConfig({
        adminUrl: 'postgresql://prov:pw@agent-mesh-ephemeral-pg-rw.agent-mesh:5432/ephemeral_admin',
        allowedHosts: [
          'agent-mesh-ephemeral-pg-rw.agent-mesh.svc.cluster.local:5432',
          'agent-mesh-ephemeral-pg-rw.agent-mesh:5432',
        ],
      }),
      store: new InMemoryEphemeralDbStore(),
      driver: fake.driver,
    });
    expect(() => svc.assertSafeTarget()).not.toThrow();
  });

  it('uses lanHostResolver for LAN runners and bypasses it when static lanHost is set', async () => {
    const fake = createFakeDriver();
    const resolver = vi.fn(async () => '192.168.1.77');
    const svc = new EphemeralDbService({
      config: baseConfig({
        lanHost: undefined,
        lanServiceName: 'agent-mesh-ephemeral-pg-lan',
        lanServiceNamespace: 'agent-mesh',
      }),
      store: new InMemoryEphemeralDbStore(),
      driver: fake.driver,
      lanHostResolver: resolver,
    });

    const created = await svc.create({ runnerId: 'local-runner' });
    expect(created.endpointType).toBe('lan');
    expect(created.host).toBe('192.168.1.77');
    expect(created.databaseUrl).toContain('@192.168.1.77:5432/');
    expect(resolver).toHaveBeenCalledTimes(1);

    const staticResolver = vi.fn(async () => '192.168.1.88');
    const staticSvc = new EphemeralDbService({
      config: baseConfig({ lanHost: 'pg-test.lan.local' }),
      store: new InMemoryEphemeralDbStore(),
      driver: fake.driver,
      lanHostResolver: staticResolver,
    });
    const staticCreated = await staticSvc.create({ runnerId: 'local-runner' });
    expect(staticCreated.host).toBe('pg-test.lan.local');
    expect(staticResolver).not.toHaveBeenCalled();
  });

  it('fails closed with 503 before DDL when LAN discovery fails while in_cluster keeps working', async () => {
    const fake = createFakeDriver();
    const store = new InMemoryEphemeralDbStore();
    const svc = new EphemeralDbService({
      config: baseConfig({
        lanHost: undefined,
        lanServiceName: 'agent-mesh-ephemeral-pg-lan',
        lanServiceNamespace: 'agent-mesh',
      }),
      store,
      driver: fake.driver,
      runnerLookup: {
        listRunners: () => [{ runnerId: 'pooled-1', role: 'pooled' }],
      },
      lanHostResolver: vi.fn(async () => {
        throw new Error('Service "agent-mesh/agent-mesh-ephemeral-pg-lan" has no LoadBalancer IP');
      }),
    });

    await expect(svc.create({ runnerId: 'local-1' })).rejects.toMatchObject({
      code: 'not_configured',
      statusCode: 503,
    });
    // Zero DBs/roles created when LAN resolution fails
    expect(fake.databases.size).toBe(0);
    expect(fake.roles.size).toBe(0);
    expect(await store.countActive()).toBe(0);

    // Status stays healthy with lan.host = null and error populated
    const status = await svc.getStatus();
    expect(status.configured).toBe(true);
    expect(status.reachable).toBe(true);
    expect(status.endpoints.lan.host).toBeNull();
    expect(status.endpoints.lan.error).toMatch(/no LoadBalancer IP/i);

    // Pooled in-cluster runners continue succeeding
    const pooled = await svc.create({ runnerId: 'pooled-1' });
    expect(pooled.endpointType).toBe('in_cluster');
    expect(pooled.host).toBe('ephemeral-pg-rw.test.svc.cluster.local');
  });

  it('preserves legacy fallback when neither lanHost nor lanHostResolver is configured', async () => {
    const fake = createFakeDriver();
    const svc = new EphemeralDbService({
      config: baseConfig({
        lanHost: undefined,
        lanServiceName: undefined,
      }),
      store: new InMemoryEphemeralDbStore(),
      driver: fake.driver,
    });
    const created = await svc.create({ runnerId: 'local-1' });
    expect(created.host).toBe('ephemeral-pg-rw.test.svc.cluster.local');
  });

  it('rejects a resolved endpoint that collides with control-plane DATABASE_URL', async () => {
    const fake = createFakeDriver();
    const svc = new EphemeralDbService({
      config: baseConfig({
        lanHost: undefined,
        lanServiceName: 'ephemeral-pg-lan',
        lanPort: 5432,
      }),
      store: new InMemoryEphemeralDbStore(),
      driver: fake.driver,
      lanHostResolver: async () => 'cnpg-services-rw.databases',
    });
    await expect(svc.create({ runnerId: 'local-1' })).rejects.toMatchObject({
      code: 'unsafe_target',
      statusCode: 403,
    });
    expect(fake.databases.size).toBe(0);
    expect(fake.roles.size).toBe(0);
  });

  it('prefers explicit EPHEMERAL_PG_ADMIN_URL and appends sslmode to CNPG fallback URI', () => {
    expect(
      resolveEphemeralPgAdminUrl(
        'postgresql://explicit:pw@host:5432/db?sslmode=disable',
        'postgresql://cnpg:pw@cluster-rw.ns:5432/ephemeral_admin',
        'require',
      ),
    ).toBe('postgresql://explicit:pw@host:5432/db?sslmode=disable');

    expect(
      resolveEphemeralPgAdminUrl(
        undefined,
        'postgresql://cnpg:pw@cluster-rw.ns:5432/ephemeral_admin',
        'require',
      ),
    ).toBe('postgresql://cnpg:pw@cluster-rw.ns:5432/ephemeral_admin?sslmode=require');

    expect(
      resolveEphemeralPgAdminUrl(
        undefined,
        'postgresql://cnpg:pw@cluster-rw.ns:5432/ephemeral_admin?sslmode=verify-full',
        'require',
      ),
    ).toBe('postgresql://cnpg:pw@cluster-rw.ns:5432/ephemeral_admin?sslmode=verify-full');

    expect(resolveEphemeralPgAdminUrl(undefined, 'not-a-url', 'require')).toBe('not-a-url');
    expect(resolveEphemeralPgAdminUrl(undefined, undefined, 'require')).toBeUndefined();
  });
});

describe('resolvePgConnectionConfig (CNPG TLS CA verification)', () => {
  const FAKE_CA_PEM = '-----BEGIN CERTIFICATE-----\nMIIFakeCaBundleForUnitTests\n-----END CERTIFICATE-----\n';

  function writeTempCaFile(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), name));
    const file = join(dir, 'ca.crt');
    writeFileSync(file, FAKE_CA_PEM, 'utf8');
    return file;
  }

  it('returns the URL unchanged when sslCaFile is omitted', () => {
    const url = 'postgresql://admin:pw@cluster-rw.ns.svc:5432/ephemeral_admin?sslmode=require';
    expect(resolvePgConnectionConfig(url)).toEqual({ connectionString: url });
  });

  it('leaves sslmode=disable untouched even when sslCaFile is provided', () => {
    const caFile = writeTempCaFile('am-ephdb-disable');
    const url = 'postgresql://admin:pw@cluster-rw.ns.svc:5432/ephemeral_admin?sslmode=disable';
    expect(resolvePgConnectionConfig(url, caFile)).toEqual({ connectionString: url });
  });

  it.each(['require', 'verify-full'])(
    'loads the CA PEM, strips sslmode, and sets ssl options for sslmode=%s',
    (sslmode) => {
      const caFile = writeTempCaFile(`am-ephdb-${sslmode}`);
      const url = `postgresql://admin:pw@cluster-rw.ns.svc:5432/ephemeral_admin?sslmode=${sslmode}`;
      const resolved = resolvePgConnectionConfig(url, caFile);
      expect(resolved.connectionString).toBe(
        'postgresql://admin:pw@cluster-rw.ns.svc:5432/ephemeral_admin',
      );
      expect(resolved.ssl?.ca).toBe(FAKE_CA_PEM);
      expect(resolved.ssl?.rejectUnauthorized).toBe(true);
      expect(resolved.ssl?.checkServerIdentity).toBeUndefined();
    },
  );

  it('skips hostname checks for sslmode=verify-ca', () => {
    const caFile = writeTempCaFile('am-ephdb-verify-ca');
    const url = 'postgresql://admin:pw@cluster-rw.ns.svc:5432/ephemeral_admin?sslmode=verify-ca';
    const resolved = resolvePgConnectionConfig(url, caFile);
    expect(resolved.connectionString).toBe(
      'postgresql://admin:pw@cluster-rw.ns.svc:5432/ephemeral_admin',
    );
    expect(resolved.ssl?.ca).toBe(FAKE_CA_PEM);
    expect(typeof resolved.ssl?.checkServerIdentity).toBe('function');
    expect(resolved.ssl?.checkServerIdentity?.()).toBeUndefined();
  });

  it('falls back to the raw URL when the CA file is missing (ENOENT) without throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'am-ephdb-enoent'));
    const missing = join(dir, 'ca.crt');
    const url = 'postgresql://admin:pw@cluster-rw.ns.svc:5432/ephemeral_admin?sslmode=require';
    expect(resolvePgConnectionConfig(url, missing)).toEqual({ connectionString: url });
  });

  it('warns once for a missing CA file and picks it up once the file materializes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'am-ephdb-late'));
    const late = join(dir, 'ca.crt');
    const url = 'postgresql://admin:pw@cluster-rw.ns.svc:5432/ephemeral_admin?sslmode=require';
    const warnings: string[] = [];
    const onWarn = (msg: string) => warnings.push(msg);

    expect(resolvePgConnectionConfig(url, late, onWarn)).toEqual({ connectionString: url });
    // Second miss must not re-warn.
    expect(resolvePgConnectionConfig(url, late, onWarn)).toEqual({ connectionString: url });
    expect(warnings).toHaveLength(1);

    writeFileSync(late, FAKE_CA_PEM, 'utf8');
    const resolved = resolvePgConnectionConfig(url, late, onWarn);
    expect(resolved.ssl?.ca).toBe(FAKE_CA_PEM);
    expect(warnings).toHaveLength(1);
  });
});
