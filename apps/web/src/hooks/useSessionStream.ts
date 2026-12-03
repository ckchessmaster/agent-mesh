import { useEffect, useReducer, useRef, useState } from 'react';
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
  onArtifactUpdated?: (event: Extract<RunnerTurnEvent, { type: 'artifact_updated' }>) => void;
  onShipUpdated?: (event: Extract<RunnerTurnEvent, { type: 'ship_updated' }>) => void;
  onAssistantMessage?: (event: Extract<RunnerTurnEvent, { type: 'assistant_message' }>) => void;
  onTurnFinished?: (
    event: Extract<RunnerTurnEvent, { type: 'turn_completed' | 'turn_failed' | 'turn_cancelled' }>,
  ) => void;
  onTurnStarted?: (event: Extract<RunnerTurnEvent, { type: 'turn_started' }>) => void;
  onModelSwitched?: (event: Extract<RunnerTurnEvent, { type: 'model_switched' }>) => void;
}

type ReducerAction =
  | { type: 'reset' }
  | { type: 'event'; event: RunnerTurnEvent };

function reducer(state: LiveStreamState, action: ReducerAction): LiveStreamState {
  if (action.type === 'reset') {
    return createInitialStreamState();
  }
  return applyStreamEvent(state, action.event);
}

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

  useEffect(() => {
    dispatch({ type: 'reset' });
    lastEventIdRef.current = null;

    if (!sessionId) {
      setConnectionState('disconnected');
      return;
    }

    let cancelled = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (cancelled) return;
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
        attempt = 0;
        setConnectionState('connected');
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
        source?.close();
        source = null;
        attempt += 1;
        setConnectionState('reconnecting');
        const delayMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(attempt - 1, 4)));
        reconnectTimer = window.setTimeout(connect, delayMs);
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
      }
      source?.close();
      setConnectionState('disconnected');
    };
  }, [sessionId]);

  return {
    streamState: state,
    connectionState,
  };
}
