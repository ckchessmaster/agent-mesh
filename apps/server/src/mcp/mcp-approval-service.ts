import type {
  McpApprovalDecision,
  McpApprovalOutcome,
  McpApprovalRequestDto,
} from '@agentmesh/shared';
import type { SessionEventBus } from '../sessions/event-bus.js';
import type { SessionStore } from '../sessions/session-store.js';
import type { WebPushService } from '../notifications/webpush.js';
import {
  type CreateMcpApprovalRequestInput,
  type McpApprovalRequestRecord,
  type McpApprovalStore,
  toApprovalDto,
} from './mcp-approval-store.js';

export interface McpApprovalServiceDeps {
  store: McpApprovalStore;
  eventBus?: SessionEventBus;
  webPushService?: WebPushService;
  sessionStore?: SessionStore;
  /** Approval wait budget (system setting `mcpApprovalTimeoutMs`). */
  getApprovalTimeoutMs?: () => number;
  /**
   * Persists an "Always approve" decision by recording the tool as `read`
   * in the server's `toolPolicies`. Wired in app.ts against the MCP server
   * store; optional so tests can omit it.
   */
  applyAlwaysApproval?: (serverId: string, toolName: string) => Promise<void>;
  now?: () => Date;
  logger?: { warn?: (msg: string) => void };
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 600_000;

function toIso(date: Date): string {
  return date.toISOString();
}

/**
 * Orchestrates MCP tool-call approval gates: persists requests via the
 * approval store, broadcasts live SSE approval cards, pushes Web
 * notifications, flips the session to `waiting_user` while a decision is
 * pending, and restores it to `running` when the queue drains.
 */
export class McpApprovalService {
  private readonly deps: McpApprovalServiceDeps;
  /** Sessions whose status this service flipped to `waiting_user`. */
  private readonly approvalWaitingSessions = new Set<string>();

  constructor(deps: McpApprovalServiceDeps) {
    this.deps = deps;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private timeoutMs(): number {
    const value = this.deps.getApprovalTimeoutMs?.();
    return typeof value === 'number' && Number.isFinite(value) && value > 0
      ? value
      : DEFAULT_APPROVAL_TIMEOUT_MS;
  }

  /**
   * Records a gated tool call raised by the runner proxy. When the request
   * lands `pending`, broadcasts the approval card + push notification and
   * marks the session `waiting_user` so the Dashboard Action Queue picks it
   * up.
   */
  async createRequest(
    input: Omit<CreateMcpApprovalRequestInput, 'timeoutMs'> & { timeoutMs?: number },
  ): Promise<{ request: McpApprovalRequestDto; deduped: boolean; autoApproved: boolean }> {
    const timeoutMs = input.timeoutMs ?? this.timeoutMs();
    const result = await this.deps.store.createRequest({ ...input, timeoutMs });
    const { request, deduped, autoApproved } = result;

    if (request.status === 'pending' && !deduped) {
      await this.markSessionWaiting(request.sessionId);
      this.deps.eventBus?.publish(request.sessionId, {
        type: 'mcp_approval_requested',
        sessionId: request.sessionId,
        turnId: request.turnId,
        timestamp: toIso(this.now()),
        requestId: request.id,
        serverId: request.serverId,
        serverName: request.serverName,
        toolName: request.toolName,
        argsHash: request.argsHash,
        redactedArgs: request.redactedArgs ?? null,
        expiresAt: request.expiresAt,
      });
      if (this.deps.webPushService) {
        await this.deps.webPushService
          .sendNotification({
            title: `MCP approval needed: ${request.toolName}`,
            body: `"${request.serverName}" wants to run "${request.toolName}". Approve or deny in the session chat.`,
            sessionId: request.sessionId,
            url: `/sessions/${request.sessionId}`,
            tag: `mcp-approval-${request.id}`,
          })
          .catch(() => undefined);
      }
    }

    return { request: toApprovalDto(request), deduped, autoApproved };
  }

  /**
   * Long-polls a request until it leaves `pending` (or the per-call budget
   * elapses). Emits the resolved SSE event + session-status restore when the
   * request expires during the wait.
   */
  async waitForDecision(
    id: string,
    opts?: { timeoutMs?: number; pollMs?: number },
  ): Promise<McpApprovalRequestDto | null> {
    const record = await this.deps.store.waitForDecision(id, opts);
    if (record && record.status === 'expired') {
      await this.emitResolved(record);
    }
    return record ? toApprovalDto(record) : null;
  }

  /**
   * Applies a user decision. `approve_session` persists a session grant;
   * `approve_always` records the tool as `always` in the server's tool
   * policies AND persists a session grant, because the policy change only
   * reaches the runner proxy on the NEXT turn (it loads `toolPolicies` from
   * its `--config-file` at startup) — without the grant a second call to the
   * same tool in the current turn would re-prompt the user. Always
   * broadcasts the resolution and restores the session status when no
   * pending approvals remain.
   */
  async decide(
    id: string,
    decision: McpApprovalDecision,
    reason?: string,
  ): Promise<McpApprovalRequestDto | null> {
    const before = await this.deps.store.getById(id);
    if (!before) return null;
    if (before.status !== 'pending') {
      return toApprovalDto(before);
    }
    // Lazily expire a request whose deadline passed while the runner proxy
    // was gone (crash/cancel races): a stale card must not approve silently.
    if (Date.parse(before.expiresAt) <= this.now().getTime()) {
      await this.deps.store.expireOverduePending(this.now());
      const expired = await this.deps.store.getById(id);
      if (expired && expired.status === 'expired') {
        await this.emitResolved(expired);
        return toApprovalDto(expired);
      }
    }

    const record = await this.deps.store.decide(id, { decision, reason, now: this.now() });
    if (!record) {
      // Lost the race (expired concurrently); re-read for the response.
      const latest = await this.deps.store.getById(id);
      if (latest) {
        await this.emitResolved(latest);
      }
      return latest ? toApprovalDto(latest) : null;
    }

    if (decision === 'approve_session' || decision === 'approve_always') {
      // `approve_always` needs the session grant too: the persisted `always`
      // tool policy only reaches the runner proxy on the NEXT turn (the proxy
      // loads `toolPolicies` from its `--config-file` at startup), so without
      // the grant a second call to the same tool in the CURRENT turn would
      // create a fresh pending request and re-prompt the user.
      await this.deps.store.grantSessionAccess(record.sessionId, record.serverId, record.toolName);
    }
    if (decision === 'approve_always' && this.deps.applyAlwaysApproval) {
      try {
        await this.deps.applyAlwaysApproval(record.serverId, record.toolName);
      } catch (err) {
        this.deps.logger?.warn?.(
          `[mcp-approvals] Failed to persist always-approve policy for "${record.toolName}": ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    await this.emitResolved(record);
    return toApprovalDto(record);
  }

  /** Records the post-execution outcome of an approved call (audit trail). */
  async recordOutcome(id: string, outcome: McpApprovalOutcome): Promise<boolean> {
    return this.deps.store.recordOutcome(id, outcome);
  }

  /**
   * Cancels every pending request for a session (e.g. the turn was cancelled
   * and the waiting runner proxy is gone). Returns the number cancelled.
   */
  async cancelPendingForSession(sessionId: string): Promise<number> {
    const pending = await this.deps.store.listPendingBySession(sessionId);
    let cancelled = 0;
    for (const record of pending) {
      const result = await this.deps.store.cancelPending(record.id, this.now());
      if (result) {
        await this.emitResolved(result);
        cancelled += 1;
      }
    }
    return cancelled;
  }

  async listBySession(sessionId: string, limit = 50): Promise<McpApprovalRequestDto[]> {
    const records = await this.deps.store.listBySession(sessionId, limit);
    return records.map(toApprovalDto);
  }

  /** Most recent requests across all sessions (audit tab). */
  async listRecent(limit = 100): Promise<McpApprovalRequestDto[]> {
    const records = await this.deps.store.listRecent(limit);
    return records.map(toApprovalDto);
  }

  async getById(id: string): Promise<McpApprovalRequestDto | null> {
    const record = await this.deps.store.getById(id);
    return record ? toApprovalDto(record) : null;
  }

  /**
   * Broadcasts the terminal state of a request and restores the session
   * status when this service was the one that parked it in `waiting_user`.
   */
  private async emitResolved(record: McpApprovalRequestRecord): Promise<void> {
    this.deps.eventBus?.publish(record.sessionId, {
      type: 'mcp_approval_resolved',
      sessionId: record.sessionId,
      turnId: record.turnId,
      timestamp: toIso(this.now()),
      requestId: record.id,
      serverName: record.serverName,
      toolName: record.toolName,
      status:
        record.status === 'approved'
          ? 'approved'
          : record.status === 'denied'
            ? 'denied'
            : record.status === 'expired'
              ? 'expired'
              : 'cancelled',
      decision: record.decision ?? undefined,
      reason: record.reason ?? undefined,
    });
    await this.maybeRestoreSessionStatus(record.sessionId);
  }

  private async markSessionWaiting(sessionId: string): Promise<void> {
    if (!this.deps.sessionStore) return;
    try {
      const session = await this.deps.sessionStore.getById(sessionId);
      if (!session) return;
      this.approvalWaitingSessions.add(sessionId);
      if (session.status === 'running' || session.status === 'queued') {
        await this.deps.sessionStore.update(sessionId, { status: 'waiting_user' });
      }
    } catch {
      // Session status is best-effort; the approval card still streams.
    }
  }

  private async maybeRestoreSessionStatus(sessionId: string): Promise<void> {
    if (!this.deps.sessionStore || !this.approvalWaitingSessions.has(sessionId)) return;
    try {
      const pending = await this.deps.store.listPendingBySession(sessionId);
      if (pending.length > 0) return;
      this.approvalWaitingSessions.delete(sessionId);
      const session = await this.deps.sessionStore.getById(sessionId);
      if (session && session.status === 'waiting_user') {
        await this.deps.sessionStore.update(sessionId, { status: 'running' });
      }
    } catch {
      // Best-effort restore.
    }
  }
}