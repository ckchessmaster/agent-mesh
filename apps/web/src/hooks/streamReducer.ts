import {
  appendActivityThought,
  demotePendingTextToNote,
  upsertActivityToolCall,
  upsertActivityToolResult,
  type HarnessType,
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

    default:
      return state;
  }
}
