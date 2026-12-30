import {
  appendActivityThought,
  demotePendingTextToNote,
  upsertActivityToolCall,
  upsertActivityToolResult,
  type HarnessType,
  type McpApprovalRequestDto,
  type MessageActivityItem,
  type RoutingTier,
  type RunnerTurnEvent,
  type RunnerTurnEventType,
  type SessionContextUsage,
  type SessionPhase,
} from '@agentmesh/shared';
import { applyUsageEventToContextUsage } from '../utils/context-usage';

export interface LiveToolCall {
  toolCallId: string;
  toolName: string;
  status: 'started' | 'completed' | 'failed';
  input?: unknown;
  output?: unknown;
  error?: string | null;
  durationMs?: number;
  timestamp: string;
}

export interface LiveNotice {
  id: string;
  kind: 'failover' | 'model_switched' | 'session_recovered' | 'branch_rolled_over' | 'info';
  summary: string;
  detail?: string;
  timestamp: string;
  httpStatus?: number | null;
  cooldownSeconds?: number | null;
}

/** Live MCP tool-call approval gate card state (chat stream). */
export interface LiveMcpApproval {
  requestId: string;
  turnId: string;
  serverId: string;
  serverName: string;
  toolName: string;
  argsHash: string;
  /** Secret-redacted tool arguments (server never broadcasts raw values). */
  redactedArgs: unknown | null;
  status: 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';
  decision?: 'approve_once' | 'approve_session' | 'approve_always' | 'deny';
  reason?: string;
  expiresAt: string;
  timestamp: string;
}

export interface LiveStreamState {
  isStreaming: boolean;
  activeTurnId: string | null;
  turnStartedAt: string | null;
  completedMessageId: string | null;
  activeHarness: HarnessType | null;
  activeAccountId: string | null;
  activeModel: string | null;
  activeTier: RoutingTier | null;
  activePhase: SessionPhase | null;
  streamingText: string;
  streamingThought: string;
  liveToolCalls: LiveToolCall[];
  activity: MessageActivityItem[];
  seenEventIds: string[];
  /**
   * Turn ids for which a `turn_cancelled` event was observed (bounded, most
   * recent last). Any later event carrying one of these turn ids is ignored so
   * trailing SSE events can never flip `isStreaming` back on after a cancel.
   */
  cancelledTurnIds: string[];
  notices: LiveNotice[];
  /**
   * MCP approval gate cards observed on this session's stream, oldest last.
   * Resolved cards stay visible (with their outcome) until the next turn.
   */
  mcpApprovals: LiveMcpApproval[];
  lastError: string | null;
  lastUsage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    contextTokens?: number;
    contextWindowTokens?: number;
    estimatedCostUsd?: number;
    model: string;
    accountId: string;
  } | null;
  /**
   * Live context-usage accumulator built from `usage_recorded` SSE events
   * since the last server hydration. Merged with the hydrated snapshot from
   * `GET /api/sessions/:id` in App via `mergeSessionContextUsage`.
   */
  contextUsage: SessionContextUsage | null;
}

const MAX_SEEN_EVENT_IDS = 500;
const MAX_CANCELLED_TURN_IDS = 20;

function recordEventId(seen: readonly string[], eventId?: string): string[] {
  if (!eventId) return [...seen];
  const next = [...seen, eventId];
  return next.length > MAX_SEEN_EVENT_IDS ? next.slice(-MAX_SEEN_EVENT_IDS) : next;
}

function recordCancelledTurnId(seen: readonly string[], turnId: string): string[] {
  if (seen.includes(turnId)) return [...seen];
  const next = [...seen, turnId];
  return next.length > MAX_CANCELLED_TURN_IDS ? next.slice(-MAX_CANCELLED_TURN_IDS) : next;
}

export const SSE_EVENT_TYPES: readonly RunnerTurnEventType[] = [
  'turn_started',
  'assistant_delta',
  'assistant_message',
  'thought_delta',
  'tool_call',
  'tool_result',
  'artifact_updated',
  'model_switched',
  'failover_notice',
  'usage_recorded',
  'turn_completed',
  'turn_failed',
  'turn_cancelled',
  'ship_updated',
  'session_notice',
  'mcp_approval_requested',
  'mcp_approval_resolved',
];

export function createInitialStreamState(): LiveStreamState {
  return {
    isStreaming: false,
    activeTurnId: null,
    turnStartedAt: null,
    completedMessageId: null,
    activeHarness: null,
    activeAccountId: null,
    activeModel: null,
    activeTier: null,
    activePhase: null,
    streamingText: '',
    streamingThought: '',
    liveToolCalls: [],
    activity: [],
    seenEventIds: [],
    cancelledTurnIds: [],
    notices: [],
    mcpApprovals: [],
    lastError: null,
    lastUsage: null,
    contextUsage: null,
  };
}

export function applyStreamEvent(state: LiveStreamState, event: RunnerTurnEvent): LiveStreamState {
  if (event.eventId && state.seenEventIds.includes(event.eventId)) {
    return state;
  }

  // Ignore any trailing event for a turn that was already cancelled (other
  // than the `turn_cancelled` event itself) so late SSE frames can never
  // re-enter streaming state.
  if (event.type !== 'turn_cancelled' && state.cancelledTurnIds.includes(event.turnId)) {
    return state;
  }

  const seenEventIds = recordEventId(state.seenEventIds, event.eventId);

  switch (event.type) {
    case 'turn_started':
      return {
        ...state,
        isStreaming: true,
        activeTurnId: event.turnId,
        turnStartedAt: event.timestamp,
        completedMessageId: null,
        activeHarness: event.harness,
        activeAccountId: event.accountId,
        activeModel: event.model,
        activeTier: event.tier,
        activePhase: event.phase,
        streamingText: '',
        streamingThought: '',
        liveToolCalls: [],
        activity: [],
        mcpApprovals: [],
        seenEventIds: event.eventId ? [event.eventId] : [],
        lastError: null,
      };

    case 'assistant_delta':
      return {
        ...state,
        isStreaming: true,
        activeTurnId: state.activeTurnId ?? event.turnId,
        turnStartedAt: state.turnStartedAt ?? event.timestamp,
        streamingText: state.streamingText + event.delta,
        seenEventIds,
      };

    case 'thought_delta':
      return {
        ...state,
        isStreaming: true,
        activeTurnId: state.activeTurnId ?? event.turnId,
        turnStartedAt: state.turnStartedAt ?? event.timestamp,
        streamingThought: state.streamingThought + event.delta,
        activity: appendActivityThought(state.activity, event.delta, event.timestamp),
        seenEventIds,
      };

    case 'assistant_message':
      return {
        ...state,
        completedMessageId: event.messageId,
        activeHarness: event.harness,
        activeAccountId: event.accountId,
        activeModel: event.model,
        streamingText: event.content,
        streamingThought: event.thought ?? state.streamingThought,
        activity: event.activity ?? state.activity,
        seenEventIds,
      };

    case 'tool_call': {
      const existingIdx = state.liveToolCalls.findIndex((t) => t.toolCallId === event.toolCallId);
      const nextCall: LiveToolCall = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: 'started',
        input: event.input,
        timestamp: event.timestamp,
      };
      const liveToolCalls =
        existingIdx >= 0
          ? state.liveToolCalls.map((t, idx) => (idx === existingIdx ? { ...t, ...nextCall } : t))
          : [...state.liveToolCalls, nextCall];

      const hasPendingText = state.streamingText.trim().length > 0;
      const activityAfterNote = hasPendingText
        ? demotePendingTextToNote(state.activity, state.streamingText, event.timestamp)
        : state.activity;
      const activity = upsertActivityToolCall(activityAfterNote, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
        timestamp: event.timestamp,
      });

      return {
        ...state,
        isStreaming: true,
        activeTurnId: state.activeTurnId ?? event.turnId,
        turnStartedAt: state.turnStartedAt ?? event.timestamp,
        streamingText: hasPendingText ? '' : state.streamingText,
        liveToolCalls,
        activity,
        seenEventIds,
      };
    }

    case 'tool_result': {
      const existingIdx = state.liveToolCalls.findIndex((t) => t.toolCallId === event.toolCallId);
      const liveToolCalls =
        existingIdx >= 0
          ? state.liveToolCalls.map((t, idx) =>
              idx === existingIdx
                ? {
                    ...t,
                    status: event.status,
                    output: event.output,
                    error: event.error ?? null,
                    durationMs: event.durationMs,
                  }
                : t,
            )
          : [
              ...state.liveToolCalls,
              {
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                status: event.status,
                output: event.output,
                error: event.error ?? null,
                durationMs: event.durationMs,
                timestamp: event.timestamp,
              },
            ];

      const activity = upsertActivityToolResult(state.activity, {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        status: event.status,
        output: event.output,
        error: event.error ?? null,
        durationMs: event.durationMs ?? null,
        timestamp: event.timestamp,
      });

      return {
        ...state,
        liveToolCalls,
        activity,
        seenEventIds,
      };
    }

    case 'failover_notice': {
      const target = event.toAccountId ?? 'fallback';
      const statusPart = event.httpStatus ? ` (${event.httpStatus})` : '';
      const cooldownPart =
        event.cooldownSeconds && event.cooldownSeconds > 0
          ? ` · ${event.cooldownSeconds}s cooldown`
          : '';
      const notice: LiveNotice = {
        id: event.eventId ?? `failover-${event.turnId}-${event.attempt}-${event.timestamp}`,
        kind: 'failover',
        summary: `Auto-switched ${event.fromAccountId} → ${target}${statusPart}`,
        detail: `${event.reason}${cooldownPart}`,
        timestamp: event.timestamp,
        httpStatus: event.httpStatus,
        cooldownSeconds: event.cooldownSeconds,
      };
      return {
        ...state,
        notices: [...state.notices.slice(-19), notice],
        seenEventIds,
      };
    }

    case 'model_switched': {
      const from = event.fromAccountId ?? event.fromModel ?? 'auto';
      const notice: LiveNotice = {
        id: event.eventId ?? `switch-${event.turnId}-${event.timestamp}`,
        kind: 'model_switched',
        summary: `Switched model ${from} → ${event.toAccountId} (${event.toModel})`,
        detail: event.reason,
        timestamp: event.timestamp,
      };
      return {
        ...state,
        activeAccountId: event.toAccountId,
        activeHarness: event.toHarness,
        activeModel: event.toModel,
        notices: [...state.notices.slice(-19), notice],
        seenEventIds,
      };
    }

    case 'usage_recorded':
      return {
        ...state,
        lastUsage: {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          cacheReadTokens: event.cacheReadTokens,
          cacheWriteTokens: event.cacheWriteTokens,
          contextTokens: event.contextTokens,
          contextWindowTokens: event.contextWindowTokens,
          estimatedCostUsd: event.estimatedCostUsd,
          model: event.model,
          accountId: event.accountId,
        },
        contextUsage: applyUsageEventToContextUsage(state.contextUsage, event),
        seenEventIds,
      };

    case 'turn_completed':
      return {
        ...state,
        isStreaming: false,
        activeTurnId: null,
        turnStartedAt: null,
        completedMessageId: null,
        streamingText: '',
        streamingThought: '',
        liveToolCalls: [],
        activity: [],
        mcpApprovals: [],
        lastError: null,
        seenEventIds,
      };

    case 'turn_failed':
      return {
        ...state,
        isStreaming: false,
        activeTurnId: null,
        turnStartedAt: null,
        completedMessageId: null,
        mcpApprovals: state.mcpApprovals.map((a) =>
          a.status === 'pending' ? { ...a, status: 'cancelled' as const } : a,
        ),
        lastError: event.error,
        seenEventIds,
      };

    case 'turn_cancelled':
      if (state.activeTurnId !== null && state.activeTurnId !== event.turnId) {
        return {
          ...state,
          cancelledTurnIds: recordCancelledTurnId(state.cancelledTurnIds, event.turnId),
          seenEventIds,
        };
      }
      return {
        ...state,
        isStreaming: false,
        activeTurnId: null,
        turnStartedAt: null,
        completedMessageId: null,
        streamingText: '',
        streamingThought: '',
        liveToolCalls: [],
        activity: [],
        // A cancelled turn can never receive an approval decision: mark any
        // pending MCP approval cards cancelled so they stop being actionable
        // (mirrors turn_failed). The server also cancels the underlying
        // request; this keeps the UI consistent even if that event is missed.
        mcpApprovals: state.mcpApprovals.map((a) =>
          a.status === 'pending' ? { ...a, status: 'cancelled' as const } : a,
        ),
        cancelledTurnIds: recordCancelledTurnId(state.cancelledTurnIds, event.turnId),
        lastError: event.superseded
          ? null
          : event.reason
            ? `Cancelled: ${event.reason}`
            : null,
        seenEventIds,
      };

    case 'artifact_updated':
    case 'ship_updated':
      return {
        ...state,
        seenEventIds,
      };

    case 'session_notice': {
      const notice: LiveNotice = {
        id: event.eventId ?? `notice-${event.kind}-${event.turnId}-${event.timestamp}`,
        kind: event.kind,
        summary: event.summary,
        detail: event.detail,
        timestamp: event.timestamp,
      };
      return {
        ...state,
        notices: [...state.notices.slice(-19), notice],
        seenEventIds,
      };
    }

    case 'mcp_approval_requested': {
      // Dedupe by requestId: replayed/Last-Event-ID catch-up frames must not
      // stack duplicate approval cards.
      if (state.mcpApprovals.some((a) => a.requestId === event.requestId)) {
        return { ...state, seenEventIds };
      }
      const approval: LiveMcpApproval = {
        requestId: event.requestId,
        turnId: event.turnId,
        serverId: event.serverId,
        serverName: event.serverName,
        toolName: event.toolName,
        argsHash: event.argsHash,
        redactedArgs: (event.redactedArgs as unknown) ?? null,
        status: 'pending',
        expiresAt: event.expiresAt,
        timestamp: event.timestamp,
      };
      return {
        ...state,
        isStreaming: true,
        activeTurnId: state.activeTurnId ?? event.turnId,
        mcpApprovals: [...state.mcpApprovals.slice(-19), approval],
        seenEventIds,
      };
    }

    case 'mcp_approval_resolved': {
      const idx = state.mcpApprovals.findIndex((a) => a.requestId === event.requestId);
      if (idx === -1) {
        return { ...state, seenEventIds };
      }
      const mcpApprovals = state.mcpApprovals.map((a, i) =>
        i === idx
          ? {
              ...a,
              status: event.status,
              decision: event.decision ?? undefined,
              reason: event.reason ?? undefined,
            }
          : a,
      );
      return { ...state, mcpApprovals, seenEventIds };
    }

    default:
      return state;
  }
}

/** Maps a server approval record (`GET /api/mcp-approvals`) to live card state. */
export function liveMcpApprovalFromDto(dto: McpApprovalRequestDto): LiveMcpApproval {
  return {
    requestId: dto.id,
    turnId: dto.turnId,
    serverId: dto.serverId,
    serverName: dto.serverName,
    toolName: dto.toolName,
    argsHash: dto.argsHash,
    redactedArgs: dto.redactedArgs ?? null,
    status: dto.status,
    decision: dto.decision ?? undefined,
    reason: dto.reason ?? undefined,
    expiresAt: dto.expiresAt,
    timestamp: dto.createdAt,
  };
}

/**
 * Merges server-hydrated approval records into stream state. Used on session
 * load/switch and after SSE reconnects so pending approval cards survive page
 * refreshes, Web Push deep links, and replay-buffer overflow — none of which
 * guarantee the `mcp_approval_requested` frame is still observable. The server
 * is authoritative: existing cards get their outcome refreshed, and records
 * not yet seen are appended.
 */
export function mergeHydratedMcpApprovals(
  state: LiveStreamState,
  hydrated: readonly LiveMcpApproval[],
): LiveStreamState {
  if (hydrated.length === 0) return state;
  let mcpApprovals = state.mcpApprovals;
  const known = new Set(mcpApprovals.map((a) => a.requestId));
  for (const record of hydrated) {
    if (known.has(record.requestId)) {
      // Already on the card list: the server is authoritative about the
      // outcome (e.g. decided in another tab while this SSE frame was missed).
      mcpApprovals = mcpApprovals.map((a) =>
        a.requestId === record.requestId
          ? { ...a, status: record.status, decision: record.decision, reason: record.reason }
          : a,
      );
      continue;
    }
    // Only pending records are appended: hydrated history must not clutter
    // chat with old resolved cards the stream never showed.
    if (record.status !== 'pending') continue;
    known.add(record.requestId);
    mcpApprovals = [...mcpApprovals.slice(-19), record];
  }
  if (mcpApprovals === state.mcpApprovals) return state;
  return { ...state, mcpApprovals };
}
