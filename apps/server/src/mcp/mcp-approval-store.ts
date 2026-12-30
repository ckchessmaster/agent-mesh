import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, lt } from 'drizzle-orm';
import {
  canonicalizeMcpArgsJson,
  redactMcpSecrets,
  type McpApprovalDecision,
  type McpApprovalOutcome,
  type McpApprovalRequestDto,
} from '@agentmesh/shared';
import type { Database } from '../db/index.js';
import {
  mcpApprovalGrants,
  mcpApprovalRequests,
  type McpApprovalGrantRow,
  type McpApprovalRequestRow,
} from '../db/schema.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface McpApprovalRequestRecord {
  id: string;
  sessionId: string;
  turnId: string;
  serverId: string;
  serverName: string;
  toolName: string;
  argsHash: string;
  redactedArgs: unknown | null;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  decision: McpApprovalDecision | null;
  reason: string | null;
  outcome: McpApprovalOutcome | null;
  createdAt: string;
  decidedAt: string | null;
  expiresAt: string;
}

export interface CreateMcpApprovalRequestInput {
  sessionId: string;
  turnId: string;
  serverId: string;
  serverName: string;
  toolName: string;
  /** Raw tool arguments (hashed + redacted before persistence). */
  args: unknown;
  /** Client-computed canonical args hash; verified against the server's own. */
  argsHash: string;
  /** Wait budget; `expiresAt = createdAt + timeoutMs`. */
  timeoutMs: number;
  now?: Date;
}

export interface CreateMcpApprovalRequestResult {
  request: McpApprovalRequestRecord;
  /** True when an identical pending request already existed (deduped). */
  deduped: boolean;
  /** True when a session grant auto-approved this call without user input. */
  autoApproved: boolean;
}

export interface DecideMcpApprovalInput {
  decision: McpApprovalDecision;
  reason?: string;
  decidedBy?: string | null;
  now?: Date;
}

export interface McpApprovalStore {
  /**
   * Records a gated tool call. Dedupes against an identical pending request
   * (same session/server/tool/args hash) and auto-approves when the session
   * already holds a grant for the tool.
   */
  createRequest(
    input: CreateMcpApprovalRequestInput,
  ): Promise<CreateMcpApprovalRequestResult>;
  getById(id: string): Promise<McpApprovalRequestRecord | null>;
  listBySession(sessionId: string, limit?: number): Promise<McpApprovalRequestRecord[]>;
  listPendingBySession(sessionId: string): Promise<McpApprovalRequestRecord[]>;
  /** Most recent requests across all sessions (audit tab). */
  listRecent(limit?: number): Promise<McpApprovalRequestRecord[]>;
  /**
   * Long-polls until the request leaves `pending`, the per-call budget
   * expires, or the request's own `expiresAt` passes (lazily marking it
   * `expired`). Returns the latest record.
   */
  waitForDecision(
    id: string,
    opts?: { timeoutMs?: number; pollMs?: number; now?: () => Date },
  ): Promise<McpApprovalRequestRecord | null>;
  /**
   * Atomically transitions a pending request to its decided state. Returns
   * null when the request does not exist or is no longer pending.
   */
  decide(
    id: string,
    input: DecideMcpApprovalInput,
  ): Promise<McpApprovalRequestRecord | null>;
  /**
   * Atomically cancels a still-pending request (e.g. the turn was cancelled
   * so the waiting proxy process is gone). Returns the cancelled record or
   * null when it was already resolved.
   */
  cancelPending(id: string, now?: Date): Promise<McpApprovalRequestRecord | null>;
  recordOutcome(id: string, outcome: McpApprovalOutcome): Promise<boolean>;
  /** Marks every overdue pending request as expired. Returns affected ids. */
  expireOverduePending(now?: Date): Promise<string[]>;
  hasSessionGrant(sessionId: string, serverId: string, toolName: string): Promise<boolean>;
  grantSessionAccess(sessionId: string, serverId: string, toolName: string): Promise<void>;
  revokeSessionGrants(sessionId: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** SHA-256 (hex) over the canonicalized JSON of the tool arguments. */
export function computeMcpArgsHash(args: unknown): string {
  return createHash('sha256').update(canonicalizeMcpArgsJson(args), 'utf8').digest('hex');
}

export function toApprovalDto(record: McpApprovalRequestRecord): McpApprovalRequestDto {
  return {
    id: record.id,
    sessionId: record.sessionId,
    turnId: record.turnId,
    serverId: record.serverId,
    serverName: record.serverName,
    toolName: record.toolName,
    argsHash: record.argsHash,
    redactedArgs: record.redactedArgs ?? null,
    status: record.status,
    decision: record.decision,
    reason: record.reason,
    outcome: record.outcome,
    createdAt: record.createdAt,
    decidedAt: record.decidedAt,
    expiresAt: record.expiresAt,
  };
}

function rowToRecord(row: McpApprovalRequestRow): McpApprovalRequestRecord {
  return {
    id: row.id,
    sessionId: row.sessionId,
    turnId: row.turnId,
    serverId: row.serverId,
    serverName: row.serverName,
    toolName: row.toolName,
    argsHash: row.argsHash,
    redactedArgs: (row.redactedArgs as unknown) ?? null,
    status: row.status,
    decision: row.decision,
    reason: row.reason,
    outcome: row.outcome,
    createdAt: row.createdAt.toISOString(),
    decidedAt: row.decidedAt ? row.decidedAt.toISOString() : null,
    expiresAt: row.expiresAt.toISOString(),
  };
}

const DEFAULT_WAIT_TIMEOUT_MS = 25_000;
const DEFAULT_POLL_MS = 500;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Drizzle-backed store
// ---------------------------------------------------------------------------

export class DrizzleMcpApprovalStore implements McpApprovalStore {
  constructor(private readonly db: Database) {}

  async createRequest(
    input: CreateMcpApprovalRequestInput,
  ): Promise<CreateMcpApprovalRequestResult> {
    const now = input.now ?? new Date();
    const argsHash = computeMcpArgsHash(input.args);
    const redactedArgs = redactMcpSecrets(input.args) ?? null;

    // Dedupe: an identical pending request (same session/server/tool/hash)
    // is returned as-is so retries never stack duplicate approval cards.
    const [existingPending] = await this.db
      .select()
      .from(mcpApprovalRequests)
      .where(
        and(
          eq(mcpApprovalRequests.sessionId, input.sessionId),
          eq(mcpApprovalRequests.serverId, input.serverId),
          eq(mcpApprovalRequests.toolName, input.toolName),
          eq(mcpApprovalRequests.argsHash, argsHash),
          eq(mcpApprovalRequests.status, 'pending'),
        ),
      )
      .limit(1);
    if (existingPending) {
      return { request: rowToRecord(existingPending), deduped: true, autoApproved: false };
    }

    // Session grant ("Approve for this session") auto-approves silently but
    // still records an audit row.
    const granted = await this.hasSessionGrant(input.sessionId, input.serverId, input.toolName);
    const id = randomUUID();
    const expiresAt = new Date(now.getTime() + input.timeoutMs);
    const [row] = await this.db
      .insert(mcpApprovalRequests)
      .values({
        id,
        sessionId: input.sessionId,
        turnId: input.turnId,
        serverId: input.serverId,
        serverName: input.serverName,
        toolName: input.toolName,
        argsHash,
        redactedArgs: redactedArgs as Record<string, unknown> | null,
        status: granted ? 'approved' : 'pending',
        decision: granted ? 'approve_session' : null,
        decidedAt: granted ? now : null,
        expiresAt,
      })
      .returning();
    if (!row) {
      throw new Error('Failed to insert MCP approval request');
    }
    return { request: rowToRecord(row), deduped: false, autoApproved: granted };
  }

  async getById(id: string): Promise<McpApprovalRequestRecord | null> {
    const [row] = await this.db
      .select()
      .from(mcpApprovalRequests)
      .where(eq(mcpApprovalRequests.id, id))
      .limit(1);
    return row ? rowToRecord(row) : null;
  }

  async listBySession(sessionId: string, limit = 50): Promise<McpApprovalRequestRecord[]> {
    const rows = await this.db
      .select()
      .from(mcpApprovalRequests)
      .where(eq(mcpApprovalRequests.sessionId, sessionId))
      .orderBy(desc(mcpApprovalRequests.createdAt))
      .limit(limit);
    return rows.map(rowToRecord);
  }

  async listPendingBySession(sessionId: string): Promise<McpApprovalRequestRecord[]> {
    const rows = await this.db
      .select()
      .from(mcpApprovalRequests)
      .where(
        and(
          eq(mcpApprovalRequests.sessionId, sessionId),
          eq(mcpApprovalRequests.status, 'pending'),
        ),
      )
      .orderBy(desc(mcpApprovalRequests.createdAt));
    return rows.map(rowToRecord);
  }

  async listRecent(limit = 100): Promise<McpApprovalRequestRecord[]> {
    const rows = await this.db
      .select()
      .from(mcpApprovalRequests)
      .orderBy(desc(mcpApprovalRequests.createdAt))
      .limit(limit);
    return rows.map(rowToRecord);
  }

  async waitForDecision(
    id: string,
    opts: { timeoutMs?: number; pollMs?: number; now?: () => Date } = {},
  ): Promise<McpApprovalRequestRecord | null> {
    const now = opts.now ?? (() => new Date());
    const deadline = Date.now() + Math.max(0, opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
    const pollMs = Math.max(100, opts.pollMs ?? DEFAULT_POLL_MS);
    for (;;) {
      await this.expireOverduePending(now());
      const record = await this.getById(id);
      if (!record) return null;
      if (record.status !== 'pending') return record;
      if (Date.now() >= deadline) return record;
      await sleep(pollMs);
    }
  }

  async decide(
    id: string,
    input: DecideMcpApprovalInput,
  ): Promise<McpApprovalRequestRecord | null> {
    const now = input.now ?? new Date();
    const status =
      input.decision === 'deny' ? 'denied' : ('approved' as const);
    // Atomic transition: only a still-pending row is updated.
    const [row] = await this.db
      .update(mcpApprovalRequests)
      .set({
        status,
        decision: input.decision,
        reason: input.reason?.trim() || null,
        decidedAt: now,
      })
      .where(and(eq(mcpApprovalRequests.id, id), eq(mcpApprovalRequests.status, 'pending')))
      .returning();
    return row ? rowToRecord(row) : null;
  }

  async cancelPending(id: string, now: Date = new Date()): Promise<McpApprovalRequestRecord | null> {
    const [row] = await this.db
      .update(mcpApprovalRequests)
      .set({ status: 'cancelled', decidedAt: now })
      .where(and(eq(mcpApprovalRequests.id, id), eq(mcpApprovalRequests.status, 'pending')))
      .returning();
    return row ? rowToRecord(row) : null;
  }

  async recordOutcome(id: string, outcome: McpApprovalOutcome): Promise<boolean> {
    const rows = await this.db
      .update(mcpApprovalRequests)
      .set({ outcome })
      .where(eq(mcpApprovalRequests.id, id))
      .returning({ id: mcpApprovalRequests.id });
    return rows.length > 0;
  }

  async expireOverduePending(now: Date = new Date()): Promise<string[]> {
    const expired = await this.db
      .update(mcpApprovalRequests)
      .set({ status: 'expired', decidedAt: now })
      .where(
        and(eq(mcpApprovalRequests.status, 'pending'), lt(mcpApprovalRequests.expiresAt, now)),
      )
      .returning({ id: mcpApprovalRequests.id });
    return expired.map((r) => r.id);
  }

  async hasSessionGrant(
    sessionId: string,
    serverId: string,
    toolName: string,
  ): Promise<boolean> {
    const [row] = await this.db
      .select({ id: mcpApprovalGrants.id })
      .from(mcpApprovalGrants)
      .where(
        and(
          eq(mcpApprovalGrants.sessionId, sessionId),
          eq(mcpApprovalGrants.serverId, serverId),
          eq(mcpApprovalGrants.toolName, toolName),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  async grantSessionAccess(
    sessionId: string,
    serverId: string,
    toolName: string,
  ): Promise<void> {
    await this.db
      .insert(mcpApprovalGrants)
      .values({ id: randomUUID(), sessionId, serverId, toolName })
      .onConflictDoNothing();
  }

  async revokeSessionGrants(sessionId: string): Promise<void> {
    await this.db
      .delete(mcpApprovalGrants)
      .where(eq(mcpApprovalGrants.sessionId, sessionId));
  }
}

// ---------------------------------------------------------------------------
// In-memory store (tests / no-DB mode)
// ---------------------------------------------------------------------------

export class InMemoryMcpApprovalStore implements McpApprovalStore {
  private readonly requests = new Map<string, McpApprovalRequestRecord>();
  private readonly grants = new Set<string>();

  private grantKey(sessionId: string, serverId: string, toolName: string): string {
    return `${sessionId}\u0000${serverId}\u0000${toolName}`;
  }

  async createRequest(
    input: CreateMcpApprovalRequestInput,
  ): Promise<CreateMcpApprovalRequestResult> {
    const now = input.now ?? new Date();
    const argsHash = computeMcpArgsHash(input.args);
    const redactedArgs = (redactMcpSecrets(input.args) ?? null) as unknown;

    for (const record of this.requests.values()) {
      if (
        record.status === 'pending' &&
        record.sessionId === input.sessionId &&
        record.serverId === input.serverId &&
        record.toolName === input.toolName &&
        record.argsHash === argsHash
      ) {
        return { request: { ...record }, deduped: true, autoApproved: false };
      }
    }

    const granted = await this.hasSessionGrant(input.sessionId, input.serverId, input.toolName);
    const record: McpApprovalRequestRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      serverId: input.serverId,
      serverName: input.serverName,
      toolName: input.toolName,
      argsHash,
      redactedArgs,
      status: granted ? 'approved' : 'pending',
      decision: granted ? 'approve_session' : null,
      reason: null,
      outcome: null,
      createdAt: now.toISOString(),
      decidedAt: granted ? now.toISOString() : null,
      expiresAt: new Date(now.getTime() + input.timeoutMs).toISOString(),
    };
    this.requests.set(record.id, record);
    return { request: { ...record }, deduped: false, autoApproved: granted };
  }

  async getById(id: string): Promise<McpApprovalRequestRecord | null> {
    const record = this.requests.get(id);
    return record ? { ...record } : null;
  }

  async listBySession(sessionId: string, limit = 50): Promise<McpApprovalRequestRecord[]> {
    return Array.from(this.requests.values())
      .filter((r) => r.sessionId === sessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async listPendingBySession(sessionId: string): Promise<McpApprovalRequestRecord[]> {
    return Array.from(this.requests.values())
      .filter((r) => r.sessionId === sessionId && r.status === 'pending')
      .map((r) => ({ ...r }));
  }

  async listRecent(limit = 100): Promise<McpApprovalRequestRecord[]> {
    return Array.from(this.requests.values())
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((r) => ({ ...r }));
  }

  async waitForDecision(
    id: string,
    opts: { timeoutMs?: number; pollMs?: number; now?: () => Date } = {},
  ): Promise<McpApprovalRequestRecord | null> {
    const now = opts.now ?? (() => new Date());
    const deadline = Date.now() + Math.max(0, opts.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS);
    const pollMs = Math.max(20, opts.pollMs ?? DEFAULT_POLL_MS);
    for (;;) {
      await this.expireOverduePending(now());
      const record = await this.getById(id);
      if (!record) return null;
      if (record.status !== 'pending') return record;
      if (Date.now() >= deadline) return record;
      await sleep(pollMs);
    }
  }

  async decide(
    id: string,
    input: DecideMcpApprovalInput,
  ): Promise<McpApprovalRequestRecord | null> {
    const record = this.requests.get(id);
    if (!record || record.status !== 'pending') return null;
    const now = input.now ?? new Date();
    record.status = input.decision === 'deny' ? 'denied' : 'approved';
    record.decision = input.decision;
    record.reason = input.reason?.trim() || null;
    record.decidedAt = now.toISOString();
    return { ...record };
  }

  async cancelPending(id: string, now: Date = new Date()): Promise<McpApprovalRequestRecord | null> {
    const record = this.requests.get(id);
    if (!record || record.status !== 'pending') return null;
    record.status = 'cancelled';
    record.decidedAt = now.toISOString();
    return { ...record };
  }

  async recordOutcome(id: string, outcome: McpApprovalOutcome): Promise<boolean> {
    const record = this.requests.get(id);
    if (!record) return false;
    record.outcome = outcome;
    return true;
  }

  async expireOverduePending(now: Date = new Date()): Promise<string[]> {
    const expired: string[] = [];
    for (const record of this.requests.values()) {
      if (record.status === 'pending' && Date.parse(record.expiresAt) <= now.getTime()) {
        record.status = 'expired';
        record.decidedAt = now.toISOString();
        expired.push(record.id);
      }
    }
    return expired;
  }

  async hasSessionGrant(sessionId: string, serverId: string, toolName: string): Promise<boolean> {
    return this.grants.has(this.grantKey(sessionId, serverId, toolName));
  }

  async grantSessionAccess(
    sessionId: string,
    serverId: string,
    toolName: string,
  ): Promise<void> {
    this.grants.add(this.grantKey(sessionId, serverId, toolName));
  }

  async revokeSessionGrants(sessionId: string): Promise<void> {
    const prefix = `${sessionId}\u0000`;
    for (const key of Array.from(this.grants)) {
      if (key.startsWith(prefix)) this.grants.delete(key);
    }
  }
}

export type { McpApprovalGrantRow };