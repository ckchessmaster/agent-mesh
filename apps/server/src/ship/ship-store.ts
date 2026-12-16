import { randomUUID } from 'node:crypto';
import type { CiStatus, ShipPipelineDetails, ShipRunStatus } from '@agentmesh/shared';
import { asc, desc, eq, inArray } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { shipRuns } from '../db/schema.js';
import type { ShipRunRow } from '../db/schema.js';

export const ACTIVE_SHIP_RUN_STATUSES: readonly ShipRunStatus[] = [
  'pending',
  'pushing',
  'pr_open',
  'ci_running',
  'ci_fixing',
  'pr_reviewing',
  'pr_review_fixing',
  'merging',
  'releasing',
] as const;

export const TERMINAL_SHIP_RUN_STATUSES: readonly ShipRunStatus[] = [
  'completed',
  'failed',
  'cancelled',
] as const;

export function isActiveShipRunStatus(status: ShipRunStatus): boolean {
  return ACTIVE_SHIP_RUN_STATUSES.includes(status);
}

export interface ShipRunDto {
  id: string;
  sessionId: string;
  prNumber: number | null;
  prUrl: string | null;
  branchName: string;
  ciStatus: CiStatus;
  ciFixAttempts: number;
  /** Attached read-only child session spawned to review the PR. */
  reviewSessionId: string | null;
  /** Automated fix attempts dispatched after a request_changes review verdict. */
  reviewFixAttempts: number;
  mergedAt: string | null;
  releaseTag: string | null;
  releaseUrl: string | null;
  pipelineDetails: ShipPipelineDetails | null;
  status: ShipRunStatus;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateShipRunInput {
  id?: string;
  sessionId: string;
  branchName: string;
  prNumber?: number | null;
  prUrl?: string | null;
  ciStatus?: CiStatus;
  ciFixAttempts?: number;
  reviewSessionId?: string | null;
  reviewFixAttempts?: number;
  pipelineDetails?: ShipPipelineDetails | null;
  status?: ShipRunStatus;
  lastError?: string | null;
}

export interface UpdateShipRunInput {
  prNumber?: number | null;
  prUrl?: string | null;
  branchName?: string;
  ciStatus?: CiStatus;
  ciFixAttempts?: number;
  reviewSessionId?: string | null;
  reviewFixAttempts?: number;
  mergedAt?: Date | string | null;
  releaseTag?: string | null;
  releaseUrl?: string | null;
  pipelineDetails?: ShipPipelineDetails | null;
  status?: ShipRunStatus;
  lastError?: string | null;
}

export interface ShipRunStore {
  create(input: CreateShipRunInput): Promise<ShipRunDto>;
  getById(id: string): Promise<ShipRunDto | null>;
  getLatestBySession(sessionId: string): Promise<ShipRunDto | null>;
  listBySession(sessionId: string): Promise<ShipRunDto[]>;
  listBySessionIds(sessionIds: string[]): Promise<ShipRunDto[]>;
  listActive(): Promise<ShipRunDto[]>;
  update(id: string, input: UpdateShipRunInput): Promise<ShipRunDto | null>;
}

function rowToDto(row: ShipRunRow): ShipRunDto {
  return {
    id: row.id,
    sessionId: row.sessionId,
    prNumber: row.prNumber ?? null,
    prUrl: row.prUrl ?? null,
    branchName: row.branchName,
    ciStatus: row.ciStatus,
    ciFixAttempts: row.ciFixAttempts,
    reviewSessionId: row.reviewSessionId ?? null,
    reviewFixAttempts: row.reviewFixAttempts,
    mergedAt: row.mergedAt ? row.mergedAt.toISOString() : null,
    releaseTag: row.releaseTag ?? null,
    releaseUrl: row.releaseUrl ?? null,
    pipelineDetails: row.pipelineDetails ?? null,
    status: row.status,
    lastError: row.lastError ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toDateOrNull(value: Date | string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return value instanceof Date ? value : new Date(value);
}

export class DrizzleShipRunStore implements ShipRunStore {
  constructor(private readonly db: Database) {}

  async create(input: CreateShipRunInput): Promise<ShipRunDto> {
    const id = input.id ?? randomUUID();
    const now = new Date();
    const inserted = await this.db
      .insert(shipRuns)
      .values({
        id,
        sessionId: input.sessionId,
        prNumber: input.prNumber ?? null,
        prUrl: input.prUrl ?? null,
        branchName: input.branchName,
        ciStatus: input.ciStatus ?? 'unknown',
        ciFixAttempts: input.ciFixAttempts ?? 0,
        reviewSessionId: input.reviewSessionId ?? null,
        reviewFixAttempts: input.reviewFixAttempts ?? 0,
        mergedAt: null,
        releaseTag: null,
        releaseUrl: null,
        pipelineDetails: input.pipelineDetails ?? null,
        status: input.status ?? 'pending',
        lastError: input.lastError ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to create ship run');
    }
    return rowToDto(row);
  }

  async getById(id: string): Promise<ShipRunDto | null> {
    const rows = await this.db.select().from(shipRuns).where(eq(shipRuns.id, id)).limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }

  async getLatestBySession(sessionId: string): Promise<ShipRunDto | null> {
    const rows = await this.db
      .select()
      .from(shipRuns)
      .where(eq(shipRuns.sessionId, sessionId))
      .orderBy(desc(shipRuns.createdAt))
      .limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }

  async listBySession(sessionId: string): Promise<ShipRunDto[]> {
    const rows = await this.db
      .select()
      .from(shipRuns)
      .where(eq(shipRuns.sessionId, sessionId))
      .orderBy(desc(shipRuns.createdAt));
    return rows.map(rowToDto);
  }

  async listBySessionIds(sessionIds: string[]): Promise<ShipRunDto[]> {
    if (sessionIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(shipRuns)
      .where(inArray(shipRuns.sessionId, sessionIds))
      .orderBy(desc(shipRuns.createdAt));
    return rows.map(rowToDto);
  }

  async listActive(): Promise<ShipRunDto[]> {
    const rows = await this.db
      .select()
      .from(shipRuns)
      .where(inArray(shipRuns.status, [...ACTIVE_SHIP_RUN_STATUSES]))
      .orderBy(asc(shipRuns.createdAt));
    return rows.map(rowToDto);
  }

  async update(id: string, input: UpdateShipRunInput): Promise<ShipRunDto | null> {
    const values: Partial<typeof shipRuns.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (input.prNumber !== undefined) values.prNumber = input.prNumber;
    if (input.prUrl !== undefined) values.prUrl = input.prUrl;
    if (input.branchName !== undefined) values.branchName = input.branchName;
    if (input.ciStatus !== undefined) values.ciStatus = input.ciStatus;
    if (input.ciFixAttempts !== undefined) values.ciFixAttempts = input.ciFixAttempts;
    if (input.reviewSessionId !== undefined) values.reviewSessionId = input.reviewSessionId;
    if (input.reviewFixAttempts !== undefined) values.reviewFixAttempts = input.reviewFixAttempts;
    if (input.mergedAt !== undefined) values.mergedAt = toDateOrNull(input.mergedAt);
    if (input.releaseTag !== undefined) values.releaseTag = input.releaseTag;
    if (input.releaseUrl !== undefined) values.releaseUrl = input.releaseUrl;
    if (input.pipelineDetails !== undefined) values.pipelineDetails = input.pipelineDetails;
    if (input.status !== undefined) values.status = input.status;
    if (input.lastError !== undefined) values.lastError = input.lastError;

    const updated = await this.db
      .update(shipRuns)
      .set(values)
      .where(eq(shipRuns.id, id))
      .returning();

    return updated[0] ? rowToDto(updated[0]) : null;
  }
}

interface InMemoryShipRunEntry {
  seq: number;
  row: ShipRunRow;
}

export class InMemoryShipRunStore implements ShipRunStore {
  private readonly entries = new Map<string, InMemoryShipRunEntry>();
  private nextSeq = 1;

  async create(input: CreateShipRunInput): Promise<ShipRunDto> {
    const id = input.id ?? randomUUID();
    const now = new Date();
    const row: ShipRunRow = {
      id,
      sessionId: input.sessionId,
      prNumber: input.prNumber ?? null,
      prUrl: input.prUrl ?? null,
      branchName: input.branchName,
      ciStatus: input.ciStatus ?? 'unknown',
      ciFixAttempts: input.ciFixAttempts ?? 0,
      reviewSessionId: input.reviewSessionId ?? null,
      reviewFixAttempts: input.reviewFixAttempts ?? 0,
      mergedAt: null,
      releaseTag: null,
      releaseUrl: null,
      pipelineDetails: input.pipelineDetails ?? null,
      status: input.status ?? 'pending',
      lastError: input.lastError ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.entries.set(id, { seq: this.nextSeq++, row });
    return rowToDto(row);
  }

  async getById(id: string): Promise<ShipRunDto | null> {
    const entry = this.entries.get(id);
    return entry ? rowToDto(entry.row) : null;
  }

  async getLatestBySession(sessionId: string): Promise<ShipRunDto | null> {
    const list = await this.listBySession(sessionId);
    return list[0] ?? null;
  }

  async listBySession(sessionId: string): Promise<ShipRunDto[]> {
    return Array.from(this.entries.values())
      .filter((e) => e.row.sessionId === sessionId)
      .sort((a, b) => {
        const timeDiff = b.row.createdAt.getTime() - a.row.createdAt.getTime();
        return timeDiff !== 0 ? timeDiff : b.seq - a.seq;
      })
      .map((e) => rowToDto(e.row));
  }

  async listBySessionIds(sessionIds: string[]): Promise<ShipRunDto[]> {
    if (sessionIds.length === 0) return [];
    const set = new Set(sessionIds);
    return Array.from(this.entries.values())
      .filter((e) => set.has(e.row.sessionId))
      .sort((a, b) => {
        const timeDiff = b.row.createdAt.getTime() - a.row.createdAt.getTime();
        return timeDiff !== 0 ? timeDiff : b.seq - a.seq;
      })
      .map((e) => rowToDto(e.row));
  }

  async listActive(): Promise<ShipRunDto[]> {
    return Array.from(this.entries.values())
      .filter((e) => isActiveShipRunStatus(e.row.status))
      .sort((a, b) => {
        const timeDiff = a.row.createdAt.getTime() - b.row.createdAt.getTime();
        return timeDiff !== 0 ? timeDiff : a.seq - b.seq;
      })
      .map((e) => rowToDto(e.row));
  }

  async update(id: string, input: UpdateShipRunInput): Promise<ShipRunDto | null> {
    const entry = this.entries.get(id);
    if (!entry) return null;

    const existing = entry.row;
    const updated: ShipRunRow = {
      ...existing,
      prNumber: input.prNumber !== undefined ? input.prNumber : existing.prNumber,
      prUrl: input.prUrl !== undefined ? input.prUrl : existing.prUrl,
      branchName: input.branchName !== undefined ? input.branchName : existing.branchName,
      ciStatus: input.ciStatus !== undefined ? input.ciStatus : existing.ciStatus,
      ciFixAttempts:
        input.ciFixAttempts !== undefined ? input.ciFixAttempts : existing.ciFixAttempts,
      reviewSessionId:
        input.reviewSessionId !== undefined
          ? input.reviewSessionId
          : existing.reviewSessionId,
      reviewFixAttempts:
        input.reviewFixAttempts !== undefined
          ? input.reviewFixAttempts
          : existing.reviewFixAttempts,
      mergedAt:
        input.mergedAt !== undefined ? (toDateOrNull(input.mergedAt) ?? null) : existing.mergedAt,
      releaseTag: input.releaseTag !== undefined ? input.releaseTag : existing.releaseTag,
      releaseUrl: input.releaseUrl !== undefined ? input.releaseUrl : existing.releaseUrl,
      pipelineDetails:
        input.pipelineDetails !== undefined ? input.pipelineDetails : existing.pipelineDetails,
      status: input.status !== undefined ? input.status : existing.status,
      lastError: input.lastError !== undefined ? input.lastError : existing.lastError,
      updatedAt: new Date(),
    };
    entry.row = updated;
    return rowToDto(updated);
  }
}
