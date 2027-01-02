import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import type { EphemeralDbEndpointType } from '../db/schema.js';
import type { EphemeralDbLeaseDto, EphemeralDbStore } from './ephemeral-db-store.js';
import { K8sServiceEndpointResolver } from './k8s-service-lookup.js';

const { Pool, Client } = pg;

export const EPHEMERAL_DB_NAME_PREFIX = 'agentmesh_test_';
export const EPHEMERAL_ROLE_NAME_PREFIX = 'agentmesh_test_u_';
export const EPHEMERAL_DB_NAME_RE = /^agentmesh_test_[a-z0-9]{12,20}$/;
export const EPHEMERAL_ROLE_NAME_RE = /^agentmesh_test_u_[a-z0-9]{12,20}$/;

export interface EphemeralDbLogger {
  info?: (obj: unknown, msg?: string) => void;
  warn?: (obj: unknown, msg?: string) => void;
  error?: (obj: unknown, msg?: string) => void;
}

export interface EphemeralDbRunnerLookup {
  listRunners(): Array<{ runnerId: string; role: 'pooled' | 'local' }>;
}

export interface EphemeralDbAdminClient {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: R[] }>;
}

export interface EphemeralDbAdminDriver {
  ping(): Promise<boolean>;
  withAdminClient<T>(fn: (client: EphemeralDbAdminClient) => Promise<T>): Promise<T>;
  withDatabaseClient<T>(
    dbName: string,
    fn: (client: EphemeralDbAdminClient) => Promise<T>,
  ): Promise<T>;
  close(): Promise<void>;
}

export interface EphemeralDbConfig {
  adminUrl?: string;
  sslCaFile?: string;
  controlPlaneDatabaseUrl?: string;
  allowedHosts: string[];
  inClusterHost?: string;
  inClusterPort: number;
  inClusterSslmode: string;
  lanHost?: string;
  lanServiceName?: string;
  lanServiceNamespace?: string;
  lanPort: number;
  lanSslmode: string;
  defaultTtlMinutes: number;
  maxTtlMinutes: number;
  sessionIdleTtlMinutes: number;
  maxGlobalLeases: number;
  maxSessionLeases: number;
  maxProjectLeases: number;
  orphanGraceMs: number;
  maxDropAttempts: number;
}

export interface CreateEphemeralDbInput {
  sessionId?: string | null;
  projectId?: string | null;
  runnerId?: string | null;
  ttlMinutes?: number;
  forceNew?: boolean;
}

export interface CreatedEphemeralDbResult {
  leaseId: string;
  dbName: string;
  roleName: string;
  host: string;
  port: number;
  sslMode: string;
  databaseUrl: string;
  envHint: string;
  expiresAt: string;
  endpointType: EphemeralDbEndpointType;
  reused: boolean;
}

export interface DropEphemeralDbResult {
  leaseId: string;
  dbName: string;
  status: 'dropped' | 'already_dropped' | 'drop_failed';
  droppedAt: string | null;
  lastError: string | null;
}

export interface EphemeralDbStatusResult {
  configured: boolean;
  reachable: boolean;
  activeLeases: number;
  maxGlobalLeases: number;
  dropFailures: number;
  orphansDetected: number | null;
  lastReapAt: string | null;
  endpoints: {
    inCluster: { host: string | null; port: number; sslMode: string };
    lan: { host: string | null; port: number; sslMode: string; error?: string };
  };
  error?: string;
}

export class EphemeralDbError extends Error {
  constructor(
    readonly code:
      | 'not_configured'
      | 'unsafe_target'
      | 'invalid_identifier'
      | 'capacity_exceeded'
      | 'not_found'
      | 'validation_error'
      | 'provision_failed',
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'EphemeralDbError';
  }
}

export function sanitizePgError(err: unknown, secrets: string[] = []): string {
  let msg = err instanceof Error ? err.message : String(err);
  // Strip any URI credentials (postgres://user:pass@host)
  msg = msg.replace(/(postgres(?:ql)?:\/\/)[^@\s]+@/gi, '$1[REDACTED]@');
  msg = msg.replace(/(PASSWORD\s+)'[^']*'/gi, "$1'[REDACTED]'");
  for (const s of secrets) {
    if (s && s.length >= 6) {
      msg = msg.split(s).join('[REDACTED]');
    }
  }
  return msg.slice(0, 500);
}

export function assertValidDbName(dbName: string): void {
  if (!EPHEMERAL_DB_NAME_RE.test(dbName)) {
    throw new EphemeralDbError(
      'invalid_identifier',
      `Refusing to operate on non-ephemeral database identifier: "${dbName}"`,
      400,
    );
  }
}

export function assertValidRoleName(roleName: string): void {
  if (!EPHEMERAL_ROLE_NAME_RE.test(roleName)) {
    throw new EphemeralDbError(
      'invalid_identifier',
      `Refusing to operate on non-ephemeral role identifier: "${roleName}"`,
      400,
    );
  }
}

export function parseHostPort(rawUrl: string): { host: string; port: number; hostname: string } {
  const parsed = new URL(rawUrl);
  const hostname = parsed.hostname.toLowerCase();
  const port = parsed.port ? Number(parsed.port) : 5432;
  return { hostname, port, host: `${hostname}:${port}` };
}

/**
 * Normalizes Kubernetes service DNS names so short CNPG URIs
 * (`svc.ns`) and FQDNs (`svc.ns.svc.cluster.local`) compare equal
 * during control-plane DATABASE_URL collision checks.
 */
export function normalizeK8sHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/\.svc\.cluster\.local$/, '')
    .replace(/\.svc$/, '');
}

export function escapePgIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

export function escapePgLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function buildConnectionUrl(params: {
  roleName: string;
  password: string;
  host: string;
  port: number;
  dbName: string;
  sslMode: string;
}): string {
  const url = new URL(`postgresql://placeholder:${params.port}/${params.dbName}`);
  url.username = params.roleName;
  url.password = params.password;
  url.hostname = params.host;
  url.port = String(params.port);
  url.pathname = `/${params.dbName}`;
  url.searchParams.set('sslmode', params.sslMode);
  return url.toString();
}

export interface ResolvedPgConnectionConfig {
  connectionString: string;
  ssl?: {
    ca: string;
    rejectUnauthorized: boolean;
    checkServerIdentity?: () => undefined;
  };
}

// Cache successfully-read CA bundles so we only touch the filesystem once per
// pod lifetime. ENOENT misses are intentionally NOT cached: the optional Helm
// secret mount may materialize after boot (CNPG still provisioning the
// <clusterName>-ca Secret), and the next attempt should pick it up.
const sslCaPemCache = new Map<string, string>();
const warnedSslCaFiles = new Set<string>();

/**
 * Resolves a postgres connection URL into `pg` Pool/Client options, optionally
 * layering in a TLS CA bundle so `node-postgres` can verify CNPG's self-signed
 * cluster certificate (pg enforces full chain verification on `sslmode=require`,
 * unlike libpq's `require`).
 */
export function resolvePgConnectionConfig(
  rawUrl: string,
  sslCaFile?: string,
  onWarn?: (message: string) => void,
): ResolvedPgConnectionConfig {
  if (!sslCaFile) {
    return { connectionString: rawUrl };
  }

  let sslmode = '';
  try {
    sslmode = (new URL(rawUrl).searchParams.get('sslmode') ?? '').toLowerCase();
  } catch {
    return { connectionString: rawUrl };
  }
  // Never upgrade an explicitly plaintext connection to TLS.
  if (sslmode === 'disable') {
    return { connectionString: rawUrl };
  }

  let ca = sslCaPemCache.get(sslCaFile);
  if (ca === undefined) {
    try {
      ca = readFileSync(sslCaFile, 'utf8');
      sslCaPemCache.set(sslCaFile, ca);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        if (!warnedSslCaFiles.has(sslCaFile)) {
          warnedSslCaFiles.add(sslCaFile);
          onWarn?.(
            `Ephemeral DB TLS CA file not found at ${sslCaFile}; using default pg SSL verification until the CA Secret materializes`,
          );
        }
        return { connectionString: rawUrl };
      }
      throw err;
    }
  }

  // Strip sslmode from the URL so pg-connection-string does not conflict with
  // the explicit ssl object (pg rejects sslmode alongside ssl options).
  const url = new URL(rawUrl);
  url.searchParams.delete('sslmode');
  return {
    connectionString: url.toString(),
    ssl: {
      ca,
      rejectUnauthorized: true,
      ...(sslmode === 'verify-ca' ? { checkServerIdentity: () => undefined } : {}),
    },
  };
}

export function createPgAdminDriver(
  adminUrl: string,
  options?: { sslCaFile?: string; onWarn?: (message: string) => void },
): EphemeralDbAdminDriver {
  const sslCaFile = options?.sslCaFile;
  const onWarn = options?.onWarn;
  const makePool = (cfg: ResolvedPgConnectionConfig) =>
    new Pool({
      connectionString: cfg.connectionString,
      ssl: cfg.ssl,
      max: 2,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });

  let current = resolvePgConnectionConfig(adminUrl, sslCaFile, onWarn);
  let pool = makePool(current);

  // The optional CA Secret may not exist when the driver is constructed; if it
  // materializes later, rebuild the pool so new connections pick up the CA.
  const refreshPoolIfCaChanged = (): void => {
    const next = resolvePgConnectionConfig(adminUrl, sslCaFile, onWarn);
    if (
      next.connectionString !== current.connectionString ||
      (next.ssl?.ca ?? null) !== (current.ssl?.ca ?? null)
    ) {
      const stale = pool;
      current = next;
      pool = makePool(next);
      void stale.end().catch(() => undefined);
    }
  };

  return {
    async ping() {
      refreshPoolIfCaChanged();
      const client = await pool.connect();
      try {
        await client.query('SELECT 1');
        return true;
      } finally {
        client.release();
      }
    },
    async withAdminClient<T>(fn: (client: EphemeralDbAdminClient) => Promise<T>): Promise<T> {
      refreshPoolIfCaChanged();
      const client = await pool.connect();
      try {
        return await fn(client as unknown as EphemeralDbAdminClient);
      } finally {
        client.release();
      }
    },
    async withDatabaseClient<T>(
      dbName: string,
      fn: (client: EphemeralDbAdminClient) => Promise<T>,
    ): Promise<T> {
      assertValidDbName(dbName);
      const cfg = resolvePgConnectionConfig(adminUrl, sslCaFile, onWarn);
      const targetUrl = new URL(cfg.connectionString);
      targetUrl.pathname = `/${dbName}`;
      const client = new Client({
        connectionString: targetUrl.toString(),
        ssl: cfg.ssl,
        connectionTimeoutMillis: 5_000,
      });
      await client.connect();
      try {
        return await fn(client as unknown as EphemeralDbAdminClient);
      } finally {
        await client.end().catch(() => undefined);
      }
    },
    async close() {
      await pool.end().catch(() => undefined);
    },
  };
}

interface CachedSessionCredential {
  leaseId: string;
  dbName: string;
  roleName: string;
  password: string;
  createdAtMs: number;
}

export interface EphemeralDbServiceDeps {
  config: EphemeralDbConfig;
  store: EphemeralDbStore;
  runnerLookup?: EphemeralDbRunnerLookup;
  driver?: EphemeralDbAdminDriver;
  lanHostResolver?: () => Promise<string>;
  logger?: EphemeralDbLogger;
  now?: () => Date;
}

export class EphemeralDbService {
  private readonly driver: EphemeralDbAdminDriver | null;
  private readonly lanHostResolver: (() => Promise<string>) | null;
  private readonly getNow: () => Date;
  private readonly sessionCreds = new Map<string, CachedSessionCredential>();
  private lastReapAt: string | null = null;
  private lastOrphansDetected = 0;

  constructor(private readonly deps: EphemeralDbServiceDeps) {
    this.getNow = deps.now ?? (() => new Date());
    if (deps.driver) {
      this.driver = deps.driver;
    } else if (deps.config.adminUrl) {
      this.driver = createPgAdminDriver(deps.config.adminUrl, {
        sslCaFile: deps.config.sslCaFile,
        onWarn: (message) => deps.logger?.warn?.({ sslCaFile: deps.config.sslCaFile }, message),
      });
    } else {
      this.driver = null;
    }

    if (deps.lanHostResolver) {
      this.lanHostResolver = deps.lanHostResolver;
    } else if (!deps.config.lanHost && deps.config.lanServiceName) {
      const resolver = new K8sServiceEndpointResolver({
        serviceName: deps.config.lanServiceName,
        namespace: deps.config.lanServiceNamespace,
        now: () => this.getNow().getTime(),
      });
      this.lanHostResolver = () => resolver.resolve();
    } else {
      this.lanHostResolver = null;
    }
  }

  get config(): EphemeralDbConfig {
    return this.deps.config;
  }

  get store(): EphemeralDbStore {
    return this.deps.store;
  }

  isConfigured(): boolean {
    return Boolean(this.deps.config.adminUrl && this.driver);
  }

  recordReapStats(orphansDetected: number): void {
    this.lastReapAt = this.getNow().toISOString();
    this.lastOrphansDetected = orphansDetected;
  }

  /**
   * Defense-in-depth cluster target guard. Fails closed whenever:
   * - admin URL is missing
   * - allowedHosts allowlist is empty
   * - target host/host:port is not in allowedHosts
   * - target shares host:port with AgentMesh's own control-plane DATABASE_URL
   */
  assertSafeTarget(): void {
    const { adminUrl, controlPlaneDatabaseUrl, allowedHosts } = this.deps.config;
    if (!adminUrl || !this.driver) {
      throw new EphemeralDbError(
        'not_configured',
        'Ephemeral test Postgres provisioner is not configured (EPHEMERAL_PG_ADMIN_URL is unset).',
        503,
      );
    }
    if (!allowedHosts || allowedHosts.length === 0) {
      throw new EphemeralDbError(
        'unsafe_target',
        'Refusing to provision ephemeral databases: EPHEMERAL_PG_ALLOWED_HOSTS must be explicitly configured.',
        503,
      );
    }

    let target: { hostname: string; port: number; host: string };
    try {
      target = parseHostPort(adminUrl);
    } catch {
      throw new EphemeralDbError(
        'unsafe_target',
        'EPHEMERAL_PG_ADMIN_URL is not a valid URL.',
        503,
      );
    }

    const allowSet = new Set(allowedHosts.map((h) => h.trim().toLowerCase()).filter(Boolean));
    if (!allowSet.has(target.hostname) && !allowSet.has(target.host)) {
      throw new EphemeralDbError(
        'unsafe_target',
        `Target host "${target.host}" is not in EPHEMERAL_PG_ALLOWED_HOSTS.`,
        403,
      );
    }

    if (controlPlaneDatabaseUrl) {
      try {
        const prod = parseHostPort(controlPlaneDatabaseUrl);
        if (
          normalizeK8sHostname(prod.hostname) === normalizeK8sHostname(target.hostname) &&
          prod.port === target.port
        ) {
          throw new EphemeralDbError(
            'unsafe_target',
            `Refusing to run ephemeral DB DDL against control-plane DATABASE_URL host "${target.host}".`,
            403,
          );
        }
      } catch (err) {
        if (err instanceof EphemeralDbError) throw err;
      }
    }
  }

  private assertEndpointNotControlPlane(endpoint: { host: string; port: number }): void {
    const { controlPlaneDatabaseUrl } = this.deps.config;
    if (!controlPlaneDatabaseUrl) return;
    try {
      const prod = parseHostPort(controlPlaneDatabaseUrl);
      if (
        normalizeK8sHostname(prod.hostname) === normalizeK8sHostname(endpoint.host) &&
        prod.port === endpoint.port
      ) {
        throw new EphemeralDbError(
          'unsafe_target',
          `Refusing to issue ephemeral DB connection string matching control-plane DATABASE_URL host "${endpoint.host}:${endpoint.port}".`,
          403,
        );
      }
    } catch (err) {
      if (err instanceof EphemeralDbError) throw err;
    }
  }

  resolveEndpointType(runnerId?: string | null): EphemeralDbEndpointType {
    if (runnerId && this.deps.runnerLookup) {
      const runners = this.deps.runnerLookup.listRunners();
      const match = runners.find((r) => r.runnerId === runnerId);
      if (match) {
        return match.role === 'pooled' ? 'in_cluster' : 'lan';
      }
      this.deps.logger?.warn?.(
        { runnerId },
        'ephemeral_db_runner_offline_falling_back_to_lan',
      );
      return 'lan';
    }
    this.deps.logger?.warn?.(
      { runnerId: runnerId ?? null },
      'ephemeral_db_runner_unspecified_falling_back_to_lan',
    );
    return 'lan';
  }

  getEndpointDetails(endpointType: EphemeralDbEndpointType): {
    host: string;
    port: number;
    sslMode: string;
  } {
    const cfg = this.deps.config;
    const adminHostname = cfg.adminUrl ? parseHostPort(cfg.adminUrl).hostname : 'localhost';
    if (endpointType === 'in_cluster') {
      return {
        host: cfg.inClusterHost ?? adminHostname,
        port: cfg.inClusterPort,
        sslMode: cfg.inClusterSslmode,
      };
    }
    const lanHost = cfg.lanHost ?? (this.lanHostResolver ? '' : (cfg.inClusterHost ?? adminHostname));
    return {
      host: lanHost,
      port: cfg.lanPort,
      sslMode: cfg.lanSslmode,
    };
  }

  async resolveEndpointDetails(endpointType: EphemeralDbEndpointType): Promise<{
    host: string;
    port: number;
    sslMode: string;
  }> {
    const cfg = this.deps.config;
    if (endpointType === 'in_cluster' || cfg.lanHost || !this.lanHostResolver) {
      return this.getEndpointDetails(endpointType);
    }

    const svcLabel = cfg.lanServiceNamespace
      ? `${cfg.lanServiceNamespace}/${cfg.lanServiceName ?? 'lan'}`
      : cfg.lanServiceName ?? 'lan';

    try {
      const host = (await this.lanHostResolver()).trim();
      if (!host) {
        throw new Error(`Resolved LAN endpoint for Service "${svcLabel}" is empty.`);
      }
      return {
        host,
        port: cfg.lanPort,
        sslMode: cfg.lanSslmode,
      };
    } catch (err) {
      const detail = sanitizePgError(err);
      throw new EphemeralDbError(
        'not_configured',
        `Ephemeral DB LAN endpoint unavailable: ${detail} Wait for LoadBalancer IP assignment on Service "${svcLabel}" or set server.config.ephemeralDb.lanHost.`,
        503,
      );
    }
  }

  async create(input: CreateEphemeralDbInput = {}): Promise<CreatedEphemeralDbResult> {
    this.assertSafeTarget();
    const cfg = this.deps.config;
    const now = this.getNow();
    const nowIso = now.toISOString();
    const sessionId = input.sessionId ?? null;
    const projectId = input.projectId ?? null;
    const endpointType = this.resolveEndpointType(input.runnerId);
    const endpoint = await this.resolveEndpointDetails(endpointType);
    this.assertEndpointNotControlPlane(endpoint);

    // Reuse cached session credential if present and still active
    if (sessionId && !input.forceNew) {
      const cached = this.sessionCreds.get(sessionId);
      if (cached) {
        const lease = await this.deps.store.getById(cached.leaseId);
        if (lease && lease.status === 'active') {
          const nextExpiresAt = new Date(
            now.getTime() + cfg.sessionIdleTtlMinutes * 60_000,
          ).toISOString();
          await this.deps.store.updateExpiry(lease.id, nextExpiresAt, nowIso);
          return {
            leaseId: lease.id,
            dbName: lease.dbName,
            roleName: lease.roleName,
            host: endpoint.host,
            port: endpoint.port,
            sslMode: endpoint.sslMode,
            databaseUrl: buildConnectionUrl({
              roleName: lease.roleName,
              password: cached.password,
              host: endpoint.host,
              port: endpoint.port,
              dbName: lease.dbName,
              sslMode: endpoint.sslMode,
            }),
            envHint: 'TEST_DATABASE_URL',
            expiresAt: nextExpiresAt,
            endpointType,
            reused: true,
          };
        }
        this.sessionCreds.delete(sessionId);
      }
    }

    // Enforce capacity limits
    const globalCount = await this.deps.store.countActive();
    if (globalCount >= cfg.maxGlobalLeases) {
      throw new EphemeralDbError(
        'capacity_exceeded',
        `Global ephemeral database cap reached (${globalCount}/${cfg.maxGlobalLeases}).`,
        429,
      );
    }
    if (sessionId) {
      const sessionCount = await this.deps.store.countActive({ sessionId });
      if (sessionCount >= cfg.maxSessionLeases) {
        throw new EphemeralDbError(
          'capacity_exceeded',
          `Session ephemeral database cap reached (${sessionCount}/${cfg.maxSessionLeases}).`,
          429,
        );
      }
    }
    if (projectId) {
      const projectCount = await this.deps.store.countActive({ projectId });
      if (projectCount >= cfg.maxProjectLeases) {
        throw new EphemeralDbError(
          'capacity_exceeded',
          `Project ephemeral database cap reached (${projectCount}/${cfg.maxProjectLeases}).`,
          429,
        );
      }
    }

    const shortId = randomBytes(8).toString('hex');
    const dbName = `${EPHEMERAL_DB_NAME_PREFIX}${shortId}`;
    const roleName = `${EPHEMERAL_ROLE_NAME_PREFIX}${shortId}`;
    const password = randomBytes(24).toString('hex');

    assertValidDbName(dbName);
    assertValidRoleName(roleName);

    const ttlMinutes = sessionId
      ? cfg.sessionIdleTtlMinutes
      : Math.min(
          Math.max(input.ttlMinutes ?? cfg.defaultTtlMinutes, 1),
          cfg.maxTtlMinutes,
        );
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000).toISOString();

    const driver = this.driver!;
    let roleCreated = false;
    let dbCreated = false;

    try {
      await driver.withAdminClient(async (client) => {
        await client.query(
          `CREATE ROLE ${escapePgIdent(roleName)} WITH LOGIN PASSWORD ${escapePgLiteral(password)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`,
        );
        roleCreated = true;
        // Provisioner retains DB ownership for clean DROP DATABASE on PG17 without SUPERUSER
        await client.query(`CREATE DATABASE ${escapePgIdent(dbName)}`);
        dbCreated = true;
        await client.query(`REVOKE ALL ON DATABASE ${escapePgIdent(dbName)} FROM PUBLIC`);
        await client.query(
          `GRANT CONNECT, CREATE, TEMPORARY ON DATABASE ${escapePgIdent(dbName)} TO ${escapePgIdent(roleName)}`,
        );
      });

      await driver.withDatabaseClient(dbName, async (dbClient) => {
        // Under PG17 non-superuser CREATEROLE without createrole_self_grant,
        // `ALTER DEFAULT PRIVILEGES FOR ROLE <roleName>` fails with permission denied.
        // The scoped role already owns every object it creates (full privileges by default),
        // so granting schema privileges here is both sufficient and PG17-safe.
        await dbClient.query(`GRANT ALL ON SCHEMA public TO ${escapePgIdent(roleName)}`);
      });
    } catch (err) {
      // Best-effort rollback of partially created DB/role
      if (dbCreated || roleCreated) {
        await this.dropRawIdentifiers(dbName, roleName).catch(() => undefined);
      }
      const sanitized = sanitizePgError(err, [password, cfg.adminUrl ?? '']);
      this.deps.logger?.error?.({ dbName, error: sanitized }, 'ephemeral_db_provision_failed');
      throw new EphemeralDbError(
        'provision_failed',
        `Failed to provision ephemeral database: ${sanitized}`,
        500,
      );
    }

    const lease = await this.deps.store.create({
      dbName,
      roleName,
      sessionId,
      projectId,
      runnerId: input.runnerId ?? null,
      endpointType,
      expiresAt,
      now: nowIso,
    });

    if (sessionId) {
      this.sessionCreds.set(sessionId, {
        leaseId: lease.id,
        dbName,
        roleName,
        password,
        createdAtMs: now.getTime(),
      });
    }

    return {
      leaseId: lease.id,
      dbName,
      roleName,
      host: endpoint.host,
      port: endpoint.port,
      sslMode: endpoint.sslMode,
      databaseUrl: buildConnectionUrl({
        roleName,
        password,
        host: endpoint.host,
        port: endpoint.port,
        dbName,
        sslMode: endpoint.sslMode,
      }),
      envHint: 'TEST_DATABASE_URL',
      expiresAt: lease.expiresAt,
      endpointType,
      reused: false,
    };
  }

  /**
   * Returns a cached or newly provisioned DB for auto-provisioned session turns.
   * If control plane restarted and lost the in-memory password for an older lease,
   * rotates cleanly by dropping that stale lease and creating a fresh one.
   */
  async ensureSessionDatabase(params: {
    sessionId: string;
    projectId: string | null;
    runnerId: string | null;
  }): Promise<CreatedEphemeralDbResult> {
    if (this.sessionCreds.has(params.sessionId)) {
      return this.create({
        sessionId: params.sessionId,
        projectId: params.projectId,
        runnerId: params.runnerId,
      });
    }
    const existing = await this.deps.store.listActiveBySession(params.sessionId);
    for (const lease of existing) {
      await this.dropLease(lease).catch(() => undefined);
    }
    return this.create({
      sessionId: params.sessionId,
      projectId: params.projectId,
      runnerId: params.runnerId,
      forceNew: true,
    });
  }

  async refreshSessionLeases(sessionId: string): Promise<number> {
    if (!this.isConfigured()) return 0;
    const now = this.getNow();
    const expiresAt = new Date(
      now.getTime() + this.deps.config.sessionIdleTtlMinutes * 60_000,
    ).toISOString();
    return this.deps.store.refreshSessionLeases(sessionId, expiresAt, now.toISOString());
  }

  async extendLease(
    lease: EphemeralDbLeaseDto,
    extendMinutes: number,
  ): Promise<EphemeralDbLeaseDto> {
    if (lease.status !== 'active') {
      throw new EphemeralDbError(
        'validation_error',
        `Cannot extend lease "${lease.id}" in status "${lease.status}".`,
        409,
      );
    }
    const now = this.getNow();
    const cfg = this.deps.config;
    const baseMs = Math.max(Date.parse(lease.expiresAt), now.getTime());
    let targetMs = baseMs + Math.max(1, extendMinutes) * 60_000;
    if (lease.sessionId) {
      // Session-bound leases use sliding idle TTL
      const maxIdleMs = now.getTime() + cfg.sessionIdleTtlMinutes * 60_000;
      targetMs = Math.min(targetMs, maxIdleMs);
    } else {
      const maxTotalMs = Date.parse(lease.createdAt) + cfg.maxTtlMinutes * 60_000;
      targetMs = Math.min(targetMs, maxTotalMs);
    }
    const updated = await this.deps.store.updateExpiry(
      lease.id,
      new Date(targetMs).toISOString(),
      now.toISOString(),
    );
    if (!updated) {
      throw new EphemeralDbError('not_found', `Lease "${lease.id}" not found.`, 404);
    }
    return updated;
  }

  async dropLease(lease: EphemeralDbLeaseDto): Promise<DropEphemeralDbResult> {
    if (lease.status === 'dropped') {
      return {
        leaseId: lease.id,
        dbName: lease.dbName,
        status: 'already_dropped',
        droppedAt: lease.droppedAt,
        lastError: null,
      };
    }

    this.assertSafeTarget();
    assertValidDbName(lease.dbName);
    assertValidRoleName(lease.roleName);

    if (lease.sessionId) {
      const cached = this.sessionCreds.get(lease.sessionId);
      if (cached && cached.leaseId === lease.id) {
        this.sessionCreds.delete(lease.sessionId);
      }
    }

    await this.deps.store.markDropping(lease.id, this.getNow().toISOString());
    try {
      await this.dropRawIdentifiers(lease.dbName, lease.roleName);
      const droppedAt = this.getNow().toISOString();
      await this.deps.store.markDropped(lease.id, droppedAt);
      return {
        leaseId: lease.id,
        dbName: lease.dbName,
        status: 'dropped',
        droppedAt,
        lastError: null,
      };
    } catch (err) {
      const sanitized = sanitizePgError(err, [this.deps.config.adminUrl ?? '']);
      await this.deps.store.markDropFailed(lease.id, sanitized, this.getNow().toISOString());
      this.deps.logger?.warn?.(
        { leaseId: lease.id, dbName: lease.dbName, error: sanitized },
        'ephemeral_db_drop_failed',
      );
      return {
        leaseId: lease.id,
        dbName: lease.dbName,
        status: 'drop_failed',
        droppedAt: null,
        lastError: sanitized,
      };
    }
  }

  async listSessionLeases(sessionId: string): Promise<EphemeralDbLeaseDto[]> {
    if (!this.isConfigured()) return [];
    return this.deps.store.listActiveBySession(sessionId);
  }

  async dropSessionLeases(
    sessionId: string,
    preloadedLeases?: readonly unknown[],
  ): Promise<void> {
    this.sessionCreds.delete(sessionId);
    if (!this.isConfigured()) return;
    const leases = preloadedLeases
      ? (preloadedLeases as EphemeralDbLeaseDto[])
      : await this.deps.store.listActiveBySession(sessionId);
    for (const lease of leases) {
      await this.dropLease(lease).catch((err) => {
        this.deps.logger?.warn?.(
          { sessionId, leaseId: lease.id, error: sanitizePgError(err) },
          'ephemeral_db_session_cleanup_failed',
        );
      });
    }
  }

  async dropRawIdentifiers(dbName: string, roleName?: string | null): Promise<void> {
    this.assertSafeTarget();
    assertValidDbName(dbName);
    if (roleName) assertValidRoleName(roleName);

    const driver = this.driver!;
    await driver.withAdminClient(async (client) => {
      await client.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await client.query(`DROP DATABASE IF EXISTS ${escapePgIdent(dbName)}`);
      if (roleName) {
        await client.query(`DROP ROLE IF EXISTS ${escapePgIdent(roleName)}`);
      }
    });
  }

  async dropOrphanRole(roleName: string): Promise<void> {
    this.assertSafeTarget();
    assertValidRoleName(roleName);
    await this.driver!.withAdminClient(async (client) => {
      await client.query(`DROP ROLE IF EXISTS ${escapePgIdent(roleName)}`);
    });
  }

  async listPgEphemeralObjects(): Promise<{ dbNames: string[]; roleNames: string[] }> {
    this.assertSafeTarget();
    return this.driver!.withAdminClient(async (client) => {
      const dbRes = await client.query<{ datname: string }>(
        `SELECT datname FROM pg_database WHERE datname LIKE 'agentmesh_test_%'`,
      );
      const roleRes = await client.query<{ rolname: string }>(
        `SELECT rolname FROM pg_roles WHERE rolname LIKE 'agentmesh_test_u_%'`,
      );
      return {
        dbNames: dbRes.rows
          .map((r) => String(r.datname))
          .filter((name) => EPHEMERAL_DB_NAME_RE.test(name)),
        roleNames: roleRes.rows
          .map((r) => String(r.rolname))
          .filter((name) => EPHEMERAL_ROLE_NAME_RE.test(name)),
      };
    });
  }

  async getStatus(options: { allowedProjectIds?: string[] | null } = {}): Promise<EphemeralDbStatusResult> {
    const cfg = this.deps.config;
    const isRestricted = options.allowedProjectIds !== null && options.allowedProjectIds !== undefined;
    const inCluster = this.getEndpointDetails('in_cluster');
    let lanHost: string | null = null;
    let lanError: string | undefined;
    if (cfg.adminUrl) {
      try {
        lanHost = (await this.resolveEndpointDetails('lan')).host || null;
      } catch (err) {
        lanHost = null;
        lanError = sanitizePgError(err);
      }
    }
    const baseEndpoints = {
      inCluster: {
        host: cfg.adminUrl ? inCluster.host : null,
        port: inCluster.port,
        sslMode: inCluster.sslMode,
      },
      lan: {
        host: lanHost,
        port: cfg.lanPort,
        sslMode: cfg.lanSslmode,
        ...(lanError ? { error: lanError } : {}),
      },
    };

    let activeLeases = 0;
    let dropFailures = 0;
    if (isRestricted) {
      const scoped = await this.deps.store.list({
        projectIds: options.allowedProjectIds ?? [],
        status: 'active',
        limit: 200,
      });
      activeLeases = scoped.length;
      dropFailures = await this.deps.store.countDropFailures({
        projectIds: options.allowedProjectIds ?? [],
      });
    } else {
      activeLeases = await this.deps.store.countActive();
      dropFailures = await this.deps.store.countDropFailures();
    }

    if (!this.isConfigured()) {
      return {
        configured: false,
        reachable: false,
        activeLeases,
        maxGlobalLeases: cfg.maxGlobalLeases,
        dropFailures,
        orphansDetected: isRestricted ? null : this.lastOrphansDetected,
        lastReapAt: this.lastReapAt,
        endpoints: baseEndpoints,
      };
    }

    try {
      this.assertSafeTarget();
      const reachable = await this.driver!.ping();
      return {
        configured: true,
        reachable,
        activeLeases,
        maxGlobalLeases: cfg.maxGlobalLeases,
        dropFailures,
        orphansDetected: isRestricted ? null : this.lastOrphansDetected,
        lastReapAt: this.lastReapAt,
        endpoints: baseEndpoints,
      };
    } catch (err) {
      return {
        configured: true,
        reachable: false,
        activeLeases,
        maxGlobalLeases: cfg.maxGlobalLeases,
        dropFailures,
        orphansDetected: isRestricted ? null : this.lastOrphansDetected,
        lastReapAt: this.lastReapAt,
        endpoints: baseEndpoints,
        error: sanitizePgError(err, [cfg.adminUrl ?? '']),
      };
    }
  }

  async close(): Promise<void> {
    this.sessionCreds.clear();
    if (this.driver) {
      await this.driver.close();
    }
  }
}
