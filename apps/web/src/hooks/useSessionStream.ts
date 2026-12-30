import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { RunnerTurnEvent } from '@agentmesh/shared';
import { apiClient } from '../api/client';
import {
  applyStreamEvent,
  createInitialStreamState,
  liveMcpApprovalFromDto,
  mergeHydratedMcpApprovals,
  SSE_EVENT_TYPES,
  type LiveMcpApproval,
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
  | { type: 'event'; event: RunnerTurnEvent }
  | { type: 'events'; events: RunnerTurnEvent[] }
  | { type: 'hydrate_mcp_approvals'; approvals: LiveMcpApproval[] };

function reducer(state: LiveStreamState, action: ReducerAction): LiveStreamState {
  if (action.type === 'reset') {
    return createInitialStreamState();
  }
  if (action.type === 'hydrate_mcp_approvals') {
    return mergeHydratedMcpApprovals(state, action.approvals);
  }
  if (action.type === 'reset_context_usage') {
    // The server-hydrated snapshot now includes every turn recorded so far,
    // so the live SSE accumulator starts over to avoid double-counting.
    return state.contextUsage === null ? state : { ...state, contextUsage: null };
  }
  if (action.type === 'events') {
    let next = state;
    for (const event of action.events) {
      next = applyStreamEvent(next, event);
    }
    return next;
  }
  return applyStreamEvent(state, action.event);
}

const DELTA_COALESCE_MS = 80;

type BufferedDelta = {
  event: Extract<RunnerTurnEvent, { type: 'assistant_delta' | 'thought_delta' }>;
  eventId?: string;
};

export interface StreamTokenGateResult {
  /** False when the gate reported no usable token: skip opening EventSource. */
  connect: boolean;
  /** Token to use for the stream URL (fresh token wins over the prop token). */
  token: string | null;
}

/**
 * Runs the optional token-freshness gate before a wake/reconnect. Without a
 * gate the current token is used as-is; with a gate, a `null` result aborts
 * the (re)connect (doomed stale-token connection) and a returned token
 * replaces the current one.
 */
export async function resolveStreamTokenGate(
  ensureFreshToken: (() => Promise<string | null>) | undefined,
  currentToken: string | null,
): Promise<StreamTokenGateResult> {
  if (!ensureFreshToken) {
    return { connect: true, token: currentToken };
  }
  const fresh = await ensureFreshToken();
  if (fresh === null) {
    return { connect: false, token: currentToken };
  }
  return { connect: true, token: fresh || currentToken };
}

/**
 * Exponential reconnect backoff: attempt 1 waits 1 s, doubling per attempt up
 * to a 15 s cap. Shared by error-driven reconnects and token-gate retries so
 * repeated gate failures back off instead of hammering `ensureFreshToken`.
 */
export function reconnectBackoffDelayMs(attempt: number): number {
  return Math.min(15_000, 1000 * Math.pow(2, Math.min(Math.max(attempt - 1, 0), 4)));
}

export interface UseSessionStreamOptions {
  /**
   * Optional token-freshness gate for wake-up and reconnect attempts. When
   * provided, it is awaited before (re)opening the EventSource so a woken tab
   * refreshes an expired OIDC token first instead of firing doomed
   * stale-token requests. Returning `null` aborts the (re)connect; the hook
   * simply retries later.
   */
  ensureFreshToken?: () => Promise<string | null>;
}

export function useSessionStream(
  sessionId: string | null,
  token: string | null,
  callbacks: UseSessionStreamCallbacks = {},
  options: UseSessionStreamOptions = {},
) {
  const [state, dispatch] = useReducer(reducer, undefined, createInitialStreamState);
  const [connectionState, setConnectionState] = useState<StreamConnectionState>('disconnected');
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const ensureFreshTokenRef = useRef(options.ensureFreshToken);
  ensureFreshTokenRef.current = options.ensureFreshToken;
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const lastEventIdRef = useRef<string | null>(null);
  const prevSessionIdRef = useRef<string | null>(null);
  const hasConnectedRef = useRef(false);
  const hydrateApprovalsRef = useRef<(() => void) | null>(null);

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
    // re-renders at most once per animation frame / ~80ms window while keeping
    // each individual event (and its eventId) intact for replay deduplication.
    let pendingDeltas: BufferedDelta[] = [];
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
      if (pendingDeltas.length === 0) return;
      const batch = pendingDeltas;
      pendingDeltas = [];
      for (const item of batch) {
        if (item.eventId) {
          lastEventIdRef.current = item.eventId;
        }
      }
      dispatch({ type: 'events', events: batch.map((item) => item.event) });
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

    /**
     * Awaits the optional token-freshness gate before a (re)connect; returns
     * false only when the gate explicitly reports no usable token.
     */
    const ensureFreshBeforeConnect = async (): Promise<boolean> => {
      const gate = await resolveStreamTokenGate(
        ensureFreshTokenRef.current,
        tokenRef.current,
      );
      if (!gate.connect) return false;
      if (gate.token) tokenRef.current = gate.token;
      return true;
    };

    const scheduleReconnect = () => {
      if (cancelled) return;
      const delayMs = reconnectBackoffDelayMs(attempt);
      reconnectTimer = window.setTimeout(() => {
        void (async () => {
          if (cancelled) return;
          const ok = await ensureFreshBeforeConnect();
          if (cancelled) return;
          if (!ok) {
            // Token unavailable (refresh failed, e.g. a 429 lockout): count
            // this as a failed attempt so the exponential backoff spreads
            // retries out (1s, 2s, 4s, 8s, ... 15s cap) instead of polling
            // ensureFreshToken every second indefinitely.
            attempt += 1;
            scheduleReconnect();
            return;
          }
          connect();
        })();
      }, delayMs);
    };

    // Hydrate approval cards from the server on every stream open (initial
    // connect and each reconnect): pending approvals must survive page
    // refreshes, Web Push deep links, and SSE replay-buffer overflow, none of
    // which guarantee the `mcp_approval_requested` frame is still observable.
    const hydrateMcpApprovals = async () => {
      try {
        const dtos = await apiClient.listMcpApprovals({ sessionId, limit: 50 });
        if (cancelled) return;
        dispatch({
          type: 'hydrate_mcp_approvals',
          approvals: dtos.map(liveMcpApprovalFromDto),
        });
      } catch {
        // Best-effort: the next reconnect (or a manual refresh) retries.
      }
    };
    hydrateApprovalsRef.current = () => {
      void hydrateMcpApprovals();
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
        void hydrateMcpApprovals();
        callbacksRef.current.onOpen?.({ isReconnect });
      };

      const handleRawEvent = (ev: Event) => {
        if (cancelled) return;
        const messageEvent = ev as MessageEvent<string>;
        if (!messageEvent.data) return;
        try {
          const parsed = JSON.parse(messageEvent.data) as RunnerTurnEvent;
          const eventId = messageEvent.lastEventId || parsed.eventId;

          if (parsed.type === 'assistant_delta' || parsed.type === 'thought_delta') {
            pendingDeltas.push({ event: parsed, eventId });
            scheduleDeltaFlush();
            return;
          }

          // Flush any buffered deltas immediately before discrete events so
          // ordering and lastEventId progression are always preserved.
          if (pendingDeltas.length > 0) {
            flushPendingDeltas();
          }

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
        // Only probe auth on the first disconnect of a cycle, and skip it when
        // a token-freshness gate is wired (the gate itself refreshes and
        // recovers, so a parallel probe would race the refresh).
        if (attempt === 1 && !ensureFreshTokenRef.current) {
          callbacksRef.current.onAuthCheck?.();
        }
        scheduleReconnect();
      };
    };

    const handleWakeOrOnline = () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      if (!source || source.readyState !== EventSource.OPEN) {
        attempt = 0;
        void (async () => {
          const ok = await ensureFreshBeforeConnect();
          if (cancelled) return;
          if (!ok) return;
          connect();
        })();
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
      hydrateApprovalsRef.current = null;
      // Flush any buffered deltas before tearing down so token rotation for
      // the same sessionId never drops chunks or advances lastEventId past them.
      flushPendingDeltas();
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

  /** Manually re-fetch server approval records into stream state. */
  const refreshMcpApprovals = useCallback(() => {
    hydrateApprovalsRef.current?.();
  }, []);

  return {
    streamState: state,
    connectionState,
    resetContextUsage,
    refreshMcpApprovals,
  };
}
