import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, lte, or } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import {
  ephemeralDbLeases,
  type EphemeralDbEndpointType,
  type EphemeralDbLeaseStatus,
} from '../db/schema.js';

export interface EphemeralDbLeaseDto {
  id: string;
  dbName: string;
  roleName: string;
  sessionId: string | null;
  projectId: string | null;
  runnerId: string | null;
  endpointType: EphemeralDbEndpointType;
  templateName: string | null;
  status: EphemeralDbLeaseStatus;
  lastError: string | null;
  dropAttempts: number;
  lastUsedAt: string;
  createdAt: string;
  expiresAt: string;
  droppedAt: string | null;
}

export interface CreateEphemeralDbLeaseInput {
  id?: string;
  dbName: string;
  roleName: string;
  sessionId?: string | null;
  projectId?: string | null;
  runnerId?: string | null;
  endpointType: EphemeralDbEndpointType;
  templateName?: string | null;
  expiresAt: string;
  now?: string;
}

export interface ListEphemeralDbLeasesFilter {
  projectId?: string;
  projectIds?: string[];
  sessionId?: string;
  status?: EphemeralDbLeaseStatus | 'all';
  limit?: number;
}

export interface EphemeralDbStore {
  create(input: CreateEphemeralDbLeaseInput): Promise<EphemeralDbLeaseDto>;
  getById(id: string): Promise<EphemeralDbLeaseDto | null>;
  getByDbName(dbName: string): Promise<EphemeralDbLeaseDto | null>;
  list(filter?: ListEphemeralDbLeasesFilter): Promise<EphemeralDbLeaseDto[]>;
  listActiveBySession(sessionId: string): Promise<EphemeralDbLeaseDto[]>;
  listExpiredForReap(nowIso: string, staleDroppingBeforeIso?: string): Promise<EphemeralDbLeaseDto[]>;
  listTrackedNames(): Promise<{ dbNames: Set<string>; roleNames: Set<string> }>;
  countActive(filter?: { sessionId?: string; projectId?: string }): Promise<number>;
  countDropFailures(filter?: { projectIds?: string[] }): Promise<number>;
  updateExpiry(id: string, expiresAtIso: string, lastUsedAtIso?: string): Promise<EphemeralDbLeaseDto | null>;
  refreshSessionLeases(sessionId: string, expiresAtIso: string, nowIso: string): Promise<number>;
  markDropping(id: string, nowIso?: string): Promise<EphemeralDbLeaseDto | null>;
  markDropped(id: string, droppedAtIso: string): Promise<EphemeralDbLeaseDto | null>;
  markDropFailed(
    id: string,
    sanitizedError: string,
    nowIso?: string,
  ): Promise<EphemeralDbLeaseDto | null>;
}

type LeaseRow = typeof ephemeralDbLeases.$inferSelect;

function rowToDto(row: LeaseRow): EphemeralDbLeaseDto {
  return {
    id: row.id,
    dbName: row.dbName,
    roleName: row.roleName,
    sessionId: row.sessionId ?? null,
    projectId: row.projectId ?? null,
    runnerId: row.runnerId ?? null,
    endpointType: row.endpointType,
    templateName: row.templateName ?? null,
    status: row.status,
    lastError: row.lastError ?? null,
    dropAttempts: row.dropAttempts,
    lastUsedAt: row.lastUsedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    droppedAt: row.droppedAt ? row.droppedAt.toISOString() : null,
  };
}

export class DrizzleEphemeralDbStore implements EphemeralDbStore {
  constructor(private readonly db: Database) {}

  async create(input: CreateEphemeralDbLeaseInput): Promise<EphemeralDbLeaseDto> {
    const now = input.now ? new Date(input.now) : new Date();
    const id = input.id ?? randomUUID();
    const [row] = await this.db
      .insert(ephemeralDbLeases)
      .values({
        id,
        dbName: input.dbName,
        roleName: input.roleName,
        sessionId: input.sessionId ?? null,
        projectId: input.projectId ?? null,
        runnerId: input.runnerId ?? null,
        endpointType: input.endpointType,
        templateName: input.templateName ?? null,
        status: 'active',
        lastError: null,
        dropAttempts: 0,
        lastUsedAt: now,
        createdAt: now,
        expiresAt: new Date(input.expiresAt),
        droppedAt: null,
      })
      .returning();
    if (!row) {
      throw new Error('Failed to insert ephemeral DB lease');
    }
    return rowToDto(row);
  }

  async getById(id: string): Promise<EphemeralDbLeaseDto | null> {
    const [row] = await this.db
      .select()
      .from(ephemeralDbLeases)
      .where(eq(ephemeralDbLeases.id, id))
      .limit(1);
    return row ? rowToDto(row) : null;
  }

  async getByDbName(dbName: string): Promise<EphemeralDbLeaseDto | null> {
    const [row] = await this.db
      .select()
      .from(ephemeralDbLeases)
      .where(eq(ephemeralDbLeases.dbName, dbName))
      .limit(1);
    return row ? rowToDto(row) : null;
  }

  async list(filter: ListEphemeralDbLeasesFilter = {}): Promise<EphemeralDbLeaseDto[]> {
    const conditions = [];
    if (filter.status && filter.status !== 'all') {
      conditions.push(eq(ephemeralDbLeases.status, filter.status));
    }
    if (filter.projectId) {
      conditions.push(eq(ephemeralDbLeases.projectId, filter.projectId));
    }
    if (filter.projectIds) {
      if (filter.projectIds.length === 0) return [];
      conditions.push(inArray(ephemeralDbLeases.projectId, filter.projectIds));
    }
    if (filter.sessionId) {
      conditions.push(eq(ephemeralDbLeases.sessionId, filter.sessionId));
    }
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const query = this.db.select().from(ephemeralDbLeases);
    const rows =
      conditions.length > 0
        ? await query
            .where(and(...conditions))
            .orderBy(desc(ephemeralDbLeases.createdAt))
            .limit(limit)
        : await query.orderBy(desc(ephemeralDbLeases.createdAt)).limit(limit);
    return rows.map(rowToDto);
  }

  async listActiveBySession(sessionId: string): Promise<EphemeralDbLeaseDto[]> {
    const rows = await this.db
      .select()
      .from(ephemeralDbLeases)
      .where(
        and(
          eq(ephemeralDbLeases.sessionId, sessionId),
          inArray(ephemeralDbLeases.status, ['active', 'dropping', 'drop_failed']),
        ),
      )
      .orderBy(desc(ephemeralDbLeases.createdAt));
    return rows.map(rowToDto);
  }

  async listExpiredForReap(
    nowIso: string,
    staleDroppingBeforeIso?: string,
  ): Promise<EphemeralDbLeaseDto[]> {
    const nowDate = new Date(nowIso);
    const activeExpired = and(
      eq(ephemeralDbLeases.status, 'active'),
      lte(ephemeralDbLeases.expiresAt, nowDate),
    );
    // `drop_failed` leases are already committed to teardown and must be retried
    // on the reaper schedule immediately rather than waiting for original TTL.
    const dropFailed = eq(ephemeralDbLeases.status, 'drop_failed');
    const whereClause = staleDroppingBeforeIso
      ? or(
          activeExpired,
          dropFailed,
          and(
            eq(ephemeralDbLeases.status, 'dropping'),
            lte(ephemeralDbLeases.lastUsedAt, new Date(staleDroppingBeforeIso)),
          ),
        )
      : or(activeExpired, dropFailed);
    const rows = await this.db
      .select()
      .from(ephemeralDbLeases)
      .where(whereClause)
      .orderBy(ephemeralDbLeases.expiresAt)
      .limit(100);
    return rows.map(rowToDto);
  }

  async listTrackedNames(): Promise<{ dbNames: Set<string>; roleNames: Set<string> }> {
    const rows = await this.db
      .select({
        dbName: ephemeralDbLeases.dbName,
        roleName: ephemeralDbLeases.roleName,
      })
      .from(ephemeralDbLeases)
      .where(inArray(ephemeralDbLeases.status, ['active', 'dropping', 'drop_failed']));
    return {
      dbNames: new Set(rows.map((r) => r.dbName)),
      roleNames: new Set(rows.map((r) => r.roleName)),
    };
  }

  async countActive(filter: { sessionId?: string; projectId?: string } = {}): Promise<number> {
    // Include `drop_failed` because those DBs/roles are still live on CNPG until dropped.
    const conditions = [inArray(ephemeralDbLeases.status, ['active', 'dropping', 'drop_failed'])];
    if (filter.sessionId) conditions.push(eq(ephemeralDbLeases.sessionId, filter.sessionId));
    if (filter.projectId) conditions.push(eq(ephemeralDbLeases.projectId, filter.projectId));
    const rows = await this.db
      .select({ id: ephemeralDbLeases.id })
      .from(ephemeralDbLeases)
      .where(and(...conditions));
    return rows.length;
  }

  async countDropFailures(filter: { projectIds?: string[] } = {}): Promise<number> {
    const conditions = [eq(ephemeralDbLeases.status, 'drop_failed')];
    if (filter.projectIds) {
      if (filter.projectIds.length === 0) return 0;
      conditions.push(inArray(ephemeralDbLeases.projectId, filter.projectIds));
    }
    const rows = await this.db
      .select({ id: ephemeralDbLeases.id })
      .from(ephemeralDbLeases)
      .where(and(...conditions));
    return rows.length;
  }

  async updateExpiry(
    id: string,
    expiresAtIso: string,
    lastUsedAtIso?: string,
  ): Promise<EphemeralDbLeaseDto | null> {
    const [row] = await this.db
      .update(ephemeralDbLeases)
      .set({
        expiresAt: new Date(expiresAtIso),
        ...(lastUsedAtIso ? { lastUsedAt: new Date(lastUsedAtIso) } : {}),
      })
      .where(eq(ephemeralDbLeases.id, id))
      .returning();
    return row ? rowToDto(row) : null;
  }

  async refreshSessionLeases(
    sessionId: string,
    expiresAtIso: string,
    nowIso: string,
  ): Promise<number> {
    const rows = await this.db
      .update(ephemeralDbLeases)
      .set({
        expiresAt: new Date(expiresAtIso),
        lastUsedAt: new Date(nowIso),
      })
      .where(
        and(
          eq(ephemeralDbLeases.sessionId, sessionId),
          eq(ephemeralDbLeases.status, 'active'),
        ),
      )
      .returning({ id: ephemeralDbLeases.id });
    return rows.length;
  }

  async markDropping(id: string, nowIso?: string): Promise<EphemeralDbLeaseDto | null> {
    const [row] = await this.db
      .update(ephemeralDbLeases)
      .set({
        status: 'dropping',
        lastUsedAt: nowIso ? new Date(nowIso) : new Date(),
      })
      .where(eq(ephemeralDbLeases.id, id))
      .returning();
    return row ? rowToDto(row) : null;
  }

  async markDropped(id: string, droppedAtIso: string): Promise<EphemeralDbLeaseDto | null> {
    const [row] = await this.db
      .update(ephemeralDbLeases)
      .set({
        status: 'dropped',
        droppedAt: new Date(droppedAtIso),
        lastError: null,
      })
      .where(eq(ephemeralDbLeases.id, id))
      .returning();
    return row ? rowToDto(row) : null;
  }

  async markDropFailed(
    id: string,
    sanitizedError: string,
    nowIso?: string,
  ): Promise<EphemeralDbLeaseDto | null> {
    const existing = await this.getById(id);
    if (!existing) return null;
    const nowDate = nowIso ? new Date(nowIso) : new Date();
    const clampedExpiry =
      Date.parse(existing.expiresAt) > nowDate.getTime()
        ? nowDate
        : new Date(existing.expiresAt);
    const [row] = await this.db
      .update(ephemeralDbLeases)
      .set({
        status: 'drop_failed',
        dropAttempts: existing.dropAttempts + 1,
        lastError: sanitizedError.slice(0, 500),
        lastUsedAt: nowDate,
        expiresAt: clampedExpiry,
      })
      .where(eq(ephemeralDbLeases.id, id))
      .returning();
    return row ? rowToDto(row) : null;
  }
}

export class InMemoryEphemeralDbStore implements EphemeralDbStore {
  private readonly items = new Map<string, EphemeralDbLeaseDto>();

  async create(input: CreateEphemeralDbLeaseInput): Promise<EphemeralDbLeaseDto> {
    const nowIso = input.now ?? new Date().toISOString();
    const dto: EphemeralDbLeaseDto = {
      id: input.id ?? randomUUID(),
      dbName: input.dbName,
      roleName: input.roleName,
      sessionId: input.sessionId ?? null,
      projectId: input.projectId ?? null,
      runnerId: input.runnerId ?? null,
      endpointType: input.endpointType,
      templateName: input.templateName ?? null,
      status: 'active',
      lastError: null,
      dropAttempts: 0,
      lastUsedAt: nowIso,
      createdAt: nowIso,
      expiresAt: input.expiresAt,
      droppedAt: null,
    };
    this.items.set(dto.id, dto);
    return structuredClone(dto);
  }

  async getById(id: string): Promise<EphemeralDbLeaseDto | null> {
    const found = this.items.get(id);
    return found ? structuredClone(found) : null;
  }

  async getByDbName(dbName: string): Promise<EphemeralDbLeaseDto | null> {
    for (const item of this.items.values()) {
      if (item.dbName === dbName) return structuredClone(item);
    }
    return null;
  }

  async list(filter: ListEphemeralDbLeasesFilter = {}): Promise<EphemeralDbLeaseDto[]> {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    return Array.from(this.items.values())
      .filter((item) => {
        if (filter.status && filter.status !== 'all' && item.status !== filter.status) {
          return false;
        }
        if (filter.projectId && item.projectId !== filter.projectId) return false;
        if (filter.projectIds) {
          if (!item.projectId || !filter.projectIds.includes(item.projectId)) return false;
        }
        if (filter.sessionId && item.sessionId !== filter.sessionId) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, limit)
      .map((item) => structuredClone(item));
  }

  async listActiveBySession(sessionId: string): Promise<EphemeralDbLeaseDto[]> {
    return Array.from(this.items.values())
      .filter(
        (item) =>
          item.sessionId === sessionId &&
          (item.status === 'active' ||
            item.status === 'dropping' ||
            item.status === 'drop_failed'),
      )
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((item) => structuredClone(item));
  }

  async listExpiredForReap(
    nowIso: string,
    staleDroppingBeforeIso?: string,
  ): Promise<EphemeralDbLeaseDto[]> {
    const nowMs = Date.parse(nowIso);
    const staleDroppingMs = staleDroppingBeforeIso ? Date.parse(staleDroppingBeforeIso) : null;
    return Array.from(this.items.values())
      .filter((item) => {
        if (item.status === 'drop_failed') {
          return true;
        }
        if (item.status === 'active') {
          return Date.parse(item.expiresAt) <= nowMs;
        }
        if (item.status === 'dropping' && staleDroppingMs !== null) {
          return Date.parse(item.lastUsedAt) <= staleDroppingMs;
        }
        return false;
      })
      .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))
      .slice(0, 100)
      .map((item) => structuredClone(item));
  }

  async listTrackedNames(): Promise<{ dbNames: Set<string>; roleNames: Set<string> }> {
    const dbNames = new Set<string>();
    const roleNames = new Set<string>();
    for (const item of this.items.values()) {
      if (item.status === 'active' || item.status === 'dropping' || item.status === 'drop_failed') {
        dbNames.add(item.dbName);
        roleNames.add(item.roleName);
      }
    }
    return { dbNames, roleNames };
  }

  async countActive(filter: { sessionId?: string; projectId?: string } = {}): Promise<number> {
    let count = 0;
    for (const item of this.items.values()) {
      if (
        item.status !== 'active' &&
        item.status !== 'dropping' &&
        item.status !== 'drop_failed'
      ) {
        continue;
      }
      if (filter.sessionId && item.sessionId !== filter.sessionId) continue;
      if (filter.projectId && item.projectId !== filter.projectId) continue;
      count += 1;
    }
    return count;
  }

  async countDropFailures(filter: { projectIds?: string[] } = {}): Promise<number> {
    let count = 0;
    for (const item of this.items.values()) {
      if (item.status !== 'drop_failed') continue;
      if (filter.projectIds && (!item.projectId || !filter.projectIds.includes(item.projectId))) {
        continue;
      }
      count += 1;
    }
    return count;
  }

  async updateExpiry(
    id: string,
    expiresAtIso: string,
    lastUsedAtIso?: string,
  ): Promise<EphemeralDbLeaseDto | null> {
    const existing = this.items.get(id);
    if (!existing) return null;
    existing.expiresAt = expiresAtIso;
    if (lastUsedAtIso) existing.lastUsedAt = lastUsedAtIso;
    return structuredClone(existing);
  }

  async refreshSessionLeases(
    sessionId: string,
    expiresAtIso: string,
    nowIso: string,
  ): Promise<number> {
    let updated = 0;
    for (const item of this.items.values()) {
      if (item.sessionId === sessionId && item.status === 'active') {
        item.expiresAt = expiresAtIso;
        item.lastUsedAt = nowIso;
        updated += 1;
      }
    }
    return updated;
  }

  async markDropping(id: string, nowIso?: string): Promise<EphemeralDbLeaseDto | null> {
    const existing = this.items.get(id);
    if (!existing) return null;
    existing.status = 'dropping';
    existing.lastUsedAt = nowIso ?? new Date().toISOString();
    return structuredClone(existing);
  }

  async markDropped(id: string, droppedAtIso: string): Promise<EphemeralDbLeaseDto | null> {
    const existing = this.items.get(id);
    if (!existing) return null;
    existing.status = 'dropped';
    existing.droppedAt = droppedAtIso;
    existing.lastError = null;
    return structuredClone(existing);
  }

  async markDropFailed(
    id: string,
    sanitizedError: string,
    nowIso?: string,
  ): Promise<EphemeralDbLeaseDto | null> {
    const existing = this.items.get(id);
    if (!existing) return null;
    const effectiveNowIso = nowIso ?? new Date().toISOString();
    existing.status = 'drop_failed';
    existing.dropAttempts += 1;
    existing.lastError = sanitizedError.slice(0, 500);
    existing.lastUsedAt = effectiveNowIso;
    if (Date.parse(existing.expiresAt) > Date.parse(effectiveNowIso)) {
      existing.expiresAt = effectiveNowIso;
    }
    return structuredClone(existing);
  }
}
