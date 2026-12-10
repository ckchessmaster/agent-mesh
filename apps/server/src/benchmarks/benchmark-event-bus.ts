import type { BenchmarkStreamEvent } from '@agentmesh/shared';

export interface BenchmarkEventEnvelope {
  id: string;
  event: BenchmarkStreamEvent;
}

export type BenchmarkEventListener = (envelope: BenchmarkEventEnvelope) => void;

/**
 * In-process pub/sub event bus for live SSE streaming of benchmark run & cell updates.
 */
export class BenchmarkEventBus {
  private readonly listeners = new Map<string, Set<BenchmarkEventListener>>();
  private seq = 0;

  publish(runId: string, event: BenchmarkStreamEvent): BenchmarkEventEnvelope {
    this.seq += 1;
    const envelope: BenchmarkEventEnvelope = {
      id: `bench-evt-${this.seq}`,
      event,
    };

    const set = this.listeners.get(runId);
    if (set) {
      for (const listener of set) {
        try {
          listener(envelope);
        } catch {
          // Isolate listener errors
        }
      }
    }
    return envelope;
  }

  subscribe(runId: string, listener: BenchmarkEventListener): () => void {
    let set = this.listeners.get(runId);
    if (!set) {
      set = new Set();
      this.listeners.set(runId, set);
    }
    set.add(listener);

    return () => {
      const current = this.listeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(runId);
      }
    };
  }

  clear(): void {
    this.listeners.clear();
  }
}
