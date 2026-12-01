import type {
  HarnessType,
  RoutingTier,
  RunnerTurnEvent,
  RunnerTurnEventType,
  SessionPhase,
} from '@agentmesh/shared';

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
  kind: 'failover' | 'model_switched';
  summary: string;
  detail?: string;
  timestamp: string;
  httpStatus?: number | null;
  cooldownSeconds?: number | null;
}

export interface LiveStreamState {
  isStreaming: boolean;
  activeTurnId: string | null;
  activeHarness: HarnessType | null;
  activeAccountId: string | null;
  activeModel: string | null;
  activeTier: RoutingTier | null;
  activePhase: SessionPhase | null;
  streamingText: string;
  streamingThought: string;
  liveToolCalls: LiveToolCall[];
  notices: LiveNotice[];
  lastError: string | null;
  lastUsage: {
    inputTokens: number;
    outputTokens: number;
    estimatedCostUsd?: number;
    model: string;
    accountId: string;
  } | null;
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
];

export function createInitialStreamState(): LiveStreamState {
  return {
    isStreaming: false,
    activeTurnId: null,
    activeHarness: null,
    activeAccountId: null,
    activeModel: null,
    activeTier: null,
    activePhase: null,
    streamingText: '',
    streamingThought: '',
    liveToolCalls: [],
    notices: [],
    lastError: null,
    lastUsage: null,
  };
}

export function applyStreamEvent(state: LiveStreamState, event: RunnerTurnEvent): LiveStreamState {
  switch (event.type) {
    case 'turn_started':
      return {
        ...state,
        isStreaming: true,
        activeTurnId: event.turnId,
        activeHarness: event.harness,
        activeAccountId: event.accountId,
        activeModel: event.model,
        activeTier: event.tier,
        activePhase: event.phase,
        streamingText: '',
        streamingThought: '',
        liveToolCalls: [],
        lastError: null,
      };

    case 'assistant_delta':
      return {
        ...state,
        isStreaming: true,
        activeTurnId: state.activeTurnId ?? event.turnId,
        streamingText: state.streamingText + event.delta,
      };

    case 'thought_delta':
      return {
        ...state,
        isStreaming: true,
        activeTurnId: state.activeTurnId ?? event.turnId,
        streamingThought: state.streamingThought + event.delta,
      };

    case 'assistant_message':
      return {
        ...state,
        activeHarness: event.harness,
        activeAccountId: event.accountId,
        activeModel: event.model,
        streamingText: event.content,
        streamingThought: event.thought ?? state.streamingThought,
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
      return {
        ...state,
        isStreaming: true,
        liveToolCalls,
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
      return {
        ...state,
        liveToolCalls,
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
      };
    }

    case 'usage_recorded':
      return {
        ...state,
        lastUsage: {
          inputTokens: event.inputTokens,
          outputTokens: event.outputTokens,
          estimatedCostUsd: event.estimatedCostUsd,
          model: event.model,
          accountId: event.accountId,
        },
      };

    case 'turn_completed':
      return {
        ...state,
        isStreaming: false,
        activeTurnId: null,
        streamingText: '',
        streamingThought: '',
        liveToolCalls: [],
        lastError: null,
      };

    case 'turn_failed':
      return {
        ...state,
        isStreaming: false,
        activeTurnId: null,
        lastError: event.error,
      };

    case 'turn_cancelled':
      return {
        ...state,
        isStreaming: false,
        activeTurnId: null,
        lastError: event.reason ? `Cancelled: ${event.reason}` : null,
      };

    case 'artifact_updated':
    case 'ship_updated':
      return state;

    default:
      return state;
  }
}
