import type { RunnerTurnEvent } from '@agentmesh/shared';

export interface SessionEventEnvelope {
  id: string;
  event: RunnerTurnEvent;
}

export type SessionEventListener = (envelope: SessionEventEnvelope) => void;

interface SessionReplayBuffer {
  turnId: string;
  events: SessionEventEnvelope[];
  active: boolean;
}

const MAX_REPLAY_EVENTS_PER_SESSION = 1000;

/**
 * In-process pub/sub event bus for live SSE streaming of session turn events,
 * with a bounded per-session replay buffer for active turns and Last-Event-ID catch-up.
 */
export class SessionEventBus {
  private readonly listeners = new Map<string, Set<SessionEventListener>>();
  private readonly buffers = new Map<string, SessionReplayBuffer>();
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

    this.recordInBuffer(sessionId, envelope);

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

  getReplayEvents(sessionId: string, afterEventId?: string | null): SessionEventEnvelope[] {
    const buffer = this.buffers.get(sessionId);
    if (!buffer || buffer.events.length === 0) {
      return [];
    }

    const trimmedAfterId = afterEventId?.trim();
    if (trimmedAfterId) {
      const idx = buffer.events.findIndex((env) => env.id === trimmedAfterId);
      if (idx >= 0) {
        return buffer.events.slice(idx + 1);
      }
      return buffer.active ? [...buffer.events] : [];
    }

    return buffer.active ? [...buffer.events] : [];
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
    this.buffers.clear();
  }

  private recordInBuffer(sessionId: string, envelope: SessionEventEnvelope): void {
    const { event } = envelope;
    let buffer = this.buffers.get(sessionId);

    if (event.type === 'turn_started') {
      if (!buffer || buffer.turnId !== event.turnId || !buffer.active) {
        buffer = {
          turnId: event.turnId,
          events: [],
          active: true,
        };
        this.buffers.set(sessionId, buffer);
      }
      this.pushBounded(buffer, envelope);
      return;
    }

    if (
      event.type === 'turn_completed' ||
      event.type === 'turn_failed' ||
      event.type === 'turn_cancelled'
    ) {
      if (!buffer) {
        buffer = {
          turnId: event.turnId,
          events: [],
          active: false,
        };
        this.buffers.set(sessionId, buffer);
      }
      this.pushBounded(buffer, envelope);
      buffer.active = false;
      return;
    }

    if (!buffer) {
      buffer = {
        turnId: event.turnId,
        events: [],
        active: false,
      };
      this.buffers.set(sessionId, buffer);
    }
    this.pushBounded(buffer, envelope);
  }

  private pushBounded(buffer: SessionReplayBuffer, envelope: SessionEventEnvelope): void {
    buffer.events.push(envelope);
    if (buffer.events.length > MAX_REPLAY_EVENTS_PER_SESSION) {
      buffer.events.splice(0, buffer.events.length - MAX_REPLAY_EVENTS_PER_SESSION);
    }
  }
}
