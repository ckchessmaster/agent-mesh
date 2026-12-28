import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { RunnerTurnEvent } from '@agentmesh/shared';
import { apiClient } from '../api/client';
import {
  applyStreamEvent,
  createInitialStreamState,
  SSE_EVENT_TYPES,
  type LiveStreamState,
} from './streamReducer';

export type StreamConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface UseSessionStreamCallbacks {
  onOpen?: (info: { isReconnect: boolean }) => void;
  onAuthCheck?: () => void;
  onArtifactUpdated?: (event: Extract<RunnerTurnEvent, { type: 'artifact_updated' }>) => void;
  onShipUpdated?: (event: Extract<RunnerTurnEvent, { type: 'ship_updated' }>) => void;
  onAssistantMessage?: (event: Extract<RunnerTurnEvent, { type: 'assistant_message' }>) => void;
  onTurnFinished?: (
    event: Extract<RunnerTurnEvent, { type: 'turn_completed' | 'turn_failed' | 'turn_cancelled' }>,
  ) => void;
  onTurnStarted?: (event: Extract<RunnerTurnEvent, { type: 'turn_started' }>) => void;
  onModelSwitched?: (event: Extract<RunnerTurnEvent, { type: 'model_switched' }>) => void;
  onSessionNotice?: (event: Extract<RunnerTurnEvent, { type: 'session_notice' }>) => void;
}

type ReducerAction =
  | { type: 'reset' }
  | { type: 'reset_context_usage' }
  | { type: 'event'; event: RunnerTurnEvent };

function reducer(state: LiveStreamState, action: ReducerAction): LiveStreamState {
  if (action.type === 'reset') {
    return createInitialStreamState();
  }
  if (action.type === 'reset_context_usage') {
    // The server-hydrated snapshot now includes every turn recorded so far,
    // so the live SSE accumulator starts over to avoid double-counting.
    return state.contextUsage === null ? state : { ...state, contextUsage: null };
  }
  return applyStreamEvent(state, action.event);
}

const DELTA_COALESCE_MS = 80;

type DeltaEvent = Extract<RunnerTurnEvent, { type: 'assistant_delta' | 'thought_delta' }>;

export function useSessionStream(
  sessionId: string | null,
  token: string | null,
  callbacks: UseSessionStreamCallbacks = {},
) {
  const [state, dispatch] = useReducer(reducer, undefined, createInitialStreamState);
  const [connectionState, setConnectionState] = useState<StreamConnectionState>('disconnected');
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const lastEventIdRef = useRef<string | null>(null);
  const prevSessionIdRef = useRef<string | null>(null);
  const hasConnectedRef = useRef(false);

  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      dispatch({ type: 'reset' });
      lastEventIdRef.current = null;
      hasConnectedRef.current = false;
    }

    if (!sessionId) {
      setConnectionState('disconnected');
      return;
    }

    let cancelled = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    // Coalesce high-frequency assistant_delta / thought_delta bursts so React
    // re-renders at most once per animation frame / ~80ms window.
    let pendingAssistantDelta: DeltaEvent | null = null;
    let pendingThoughtDelta: DeltaEvent | null = null;
    let flushTimer: number | null = null;
    let flushRaf: number | null = null;

    const cancelScheduledFlush = () => {
      if (flushTimer !== null) {
        window.clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (flushRaf !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(flushRaf);
        flushRaf = null;
      }
    };

    const flushPendingDeltas = () => {
      cancelScheduledFlush();
      if (pendingThoughtDelta) {
        const event = pendingThoughtDelta;
        pendingThoughtDelta = null;
        dispatch({ type: 'event', event });
      }
      if (pendingAssistantDelta) {
        const event = pendingAssistantDelta;
        pendingAssistantDelta = null;
        dispatch({ type: 'event', event });
      }
    };

    const scheduleDeltaFlush = () => {
      if (flushTimer !== null || flushRaf !== null) return;
      const isHidden =
        typeof document !== 'undefined' && document.visibilityState === 'hidden';
      if (!isHidden && typeof window.requestAnimationFrame === 'function') {
        flushRaf = window.requestAnimationFrame(() => {
          flushRaf = null;
          flushTimer = window.setTimeout(() => {
            flushTimer = null;
            flushPendingDeltas();
          }, DELTA_COALESCE_MS);
        });
      } else {
        flushTimer = window.setTimeout(() => {
          flushTimer = null;
          flushPendingDeltas();
        }, DELTA_COALESCE_MS);
      }
    };

    const connect = () => {
      if (cancelled) return;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      source?.close();
      setConnectionState(attempt === 0 ? 'connecting' : 'reconnecting');

      const base = apiClient.buildUrl(`/api/sessions/${encodeURIComponent(sessionId)}/stream`);
      const params = new URLSearchParams();
      if (tokenRef.current) {
        params.set('token', tokenRef.current);
      }
      if (lastEventIdRef.current) {
        params.set('lastEventId', lastEventIdRef.current);
      }
      const query = params.toString();
      const url = query ? `${base}?${query}` : base;

      source = new EventSource(url);

      source.onopen = () => {
        if (cancelled) return;
        const isReconnect = hasConnectedRef.current;
        hasConnectedRef.current = true;
        attempt = 0;
        setConnectionState('connected');
        callbacksRef.current.onOpen?.({ isReconnect });
      };

      const handleRawEvent = (ev: Event) => {
        if (cancelled) return;
        const messageEvent = ev as MessageEvent<string>;
        if (!messageEvent.data) return;
        try {
          const parsed = JSON.parse(messageEvent.data) as RunnerTurnEvent;
          const eventId = messageEvent.lastEventId || parsed.eventId;
          if (eventId) {
            lastEventIdRef.current = eventId;
          }

          if (parsed.type === 'assistant_delta') {
            pendingAssistantDelta = pendingAssistantDelta
              ? { ...parsed, delta: pendingAssistantDelta.delta + parsed.delta }
              : parsed;
            scheduleDeltaFlush();
            return;
          }

          if (parsed.type === 'thought_delta') {
            pendingThoughtDelta = pendingThoughtDelta
              ? { ...parsed, delta: pendingThoughtDelta.delta + parsed.delta }
              : parsed;
            scheduleDeltaFlush();
            return;
          }

          // Flush any buffered deltas immediately before discrete events so
          // ordering is always preserved.
          if (pendingAssistantDelta || pendingThoughtDelta) {
            flushPendingDeltas();
          }

          dispatch({ type: 'event', event: parsed });

          if (parsed.type === 'turn_started') {
            callbacksRef.current.onTurnStarted?.(parsed);
          } else if (parsed.type === 'assistant_message') {
            callbacksRef.current.onAssistantMessage?.(parsed);
          } else if (parsed.type === 'artifact_updated') {
            callbacksRef.current.onArtifactUpdated?.(parsed);
          } else if (parsed.type === 'ship_updated') {
            callbacksRef.current.onShipUpdated?.(parsed);
          } else if (parsed.type === 'model_switched') {
            callbacksRef.current.onModelSwitched?.(parsed);
          } else if (parsed.type === 'session_notice') {
            callbacksRef.current.onSessionNotice?.(parsed);
          } else if (
            parsed.type === 'turn_completed' ||
            parsed.type === 'turn_failed' ||
            parsed.type === 'turn_cancelled'
          ) {
            callbacksRef.current.onTurnFinished?.(parsed);
          }
        } catch {
          // ignore malformed SSE payload
        }
      };

      for (const eventType of SSE_EVENT_TYPES) {
        source.addEventListener(eventType, handleRawEvent);
      }
      source.onmessage = handleRawEvent;

      source.onerror = () => {
        if (cancelled) return;
        flushPendingDeltas();
        source?.close();
        source = null;
        attempt += 1;
        setConnectionState('reconnecting');
        if (attempt === 1) {
          callbacksRef.current.onAuthCheck?.();
        }
        const delayMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(attempt - 1, 4)));
        reconnectTimer = window.setTimeout(connect, delayMs);
      };
    };

    const handleWakeOrOnline = () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      if (!source || source.readyState !== EventSource.OPEN) {
        attempt = 0;
        connect();
      }
    };

    connect();

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleWakeOrOnline);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleWakeOrOnline);
    }

    return () => {
      cancelled = true;
      cancelScheduledFlush();
      pendingAssistantDelta = null;
      pendingThoughtDelta = null;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleWakeOrOnline);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleWakeOrOnline);
      }
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
      setConnectionState('disconnected');
    };
  }, [sessionId, token]);

  const resetContextUsage = useCallback(() => {
    dispatch({ type: 'reset_context_usage' });
  }, []);

  return {
    streamState: state,
    connectionState,
    resetContextUsage,
  };
}
