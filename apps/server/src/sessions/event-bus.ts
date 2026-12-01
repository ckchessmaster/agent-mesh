import type { RunnerTurnEvent } from '@agentmesh/shared';

export interface SessionEventEnvelope {
  id: string;
  event: RunnerTurnEvent;
}

export type SessionEventListener = (envelope: SessionEventEnvelope) => void;

/**
 * In-process pub/sub event bus for live SSE streaming of session turn events.
 */
export class SessionEventBus {
  private readonly listeners = new Map<string, Set<SessionEventListener>>();
  private seq = 0;

  publish(sessionId: string, event: RunnerTurnEvent): SessionEventEnvelope {
    this.seq += 1;
    const id = event.eventId ?? `evt-${this.seq}`;
    const envelope: SessionEventEnvelope = {
      id,
      event: {
        ...event,
        eventId: id,
        seq: event.seq ?? this.seq,
      },
    };

    const set = this.listeners.get(sessionId);
    if (set) {
      for (const listener of set) {
        try {
          listener(envelope);
        } catch {
          // Isolate listener errors from other subscribers
        }
      }
    }

    return envelope;
  }

  subscribe(sessionId: string, listener: SessionEventListener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);

    return () => {
      const current = this.listeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(sessionId);
      }
    };
  }

  subscriberCount(sessionId?: string): number {
    if (sessionId) {
      return this.listeners.get(sessionId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.listeners.values()) {
      total += set.size;
    }
    return total;
  }

  clear(): void {
    this.listeners.clear();
  }
}
