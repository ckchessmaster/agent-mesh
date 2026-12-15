import type {
  StrataInstallJobStatus,
  StrataRequestRecord,
  StrataTelemetrySample,
} from '@agentmesh/shared';

const MAX_SAMPLES_PER_INSTANCE = 450; // ~15 minutes at one sample / 2s
const MAX_REQUESTS_PER_INSTANCE = 100;
const SAMPLE_MAX_AGE_MS = 15 * 60_000;

export interface StrataTelemetrySnapshot {
  runnerId: string;
  instanceId: string;
  samples: StrataTelemetrySample[];
  requests: StrataRequestRecord[];
}

export type StrataTelemetryEvent =
  | { type: 'sample'; runnerId: string; instanceId: string; sample: StrataTelemetrySample }
  | { type: 'request'; runnerId: string; instanceId: string; record: StrataRequestRecord }
  | { type: 'job_progress'; runnerId: string; instanceId: string; job: StrataInstallJobStatus };

export type StrataTelemetryListener = (event: StrataTelemetryEvent) => void;

function instanceKey(runnerId: string, instanceId: string): string {
  return `${runnerId}\u0000${instanceId}`;
}

/**
 * In-memory rolling telemetry buffer per `(runnerId, instanceId)`:
 * ~15 minutes of sparkline samples plus the last 100 proxy-measured
 * requests, broadcast to open SSE viewers.
 */
export class StrataTelemetryStore {
  private readonly samples = new Map<string, StrataTelemetrySample[]>();
  private readonly requests = new Map<string, StrataRequestRecord[]>();
  private readonly listeners = new Set<StrataTelemetryListener>();

  recordSample(runnerId: string, instanceId: string, sample: StrataTelemetrySample): void {
    const key = instanceKey(runnerId, instanceId);
    const list = this.samples.get(key) ?? [];
    list.push(sample);
    if (list.length > MAX_SAMPLES_PER_INSTANCE) {
      list.splice(0, list.length - MAX_SAMPLES_PER_INSTANCE);
    }
    this.samples.set(key, list);
    this.broadcast({ type: 'sample', runnerId, instanceId, sample });
  }

  recordRequest(runnerId: string, instanceId: string, record: StrataRequestRecord): void {
    const key = instanceKey(runnerId, instanceId);
    const list = this.requests.get(key) ?? [];
    list.push(record);
    if (list.length > MAX_REQUESTS_PER_INSTANCE) {
      list.splice(0, list.length - MAX_REQUESTS_PER_INSTANCE);
    }
    this.requests.set(key, list);
    this.broadcast({ type: 'request', runnerId, instanceId, record });
  }

  recordJobProgress(runnerId: string, instanceId: string, job: StrataInstallJobStatus): void {
    this.broadcast({ type: 'job_progress', runnerId, instanceId, job });
  }

  getSnapshot(runnerId: string, instanceId: string): StrataTelemetrySnapshot {
    const key = instanceKey(runnerId, instanceId);
    return {
      runnerId,
      instanceId,
      samples: [...(this.samples.get(key) ?? [])],
      requests: [...(this.requests.get(key) ?? [])],
    };
  }

  /** Drops samples older than the 15-minute rolling window. */
  prune(nowMs: number = Date.now()): void {
    for (const [key, list] of this.samples.entries()) {
      const kept = list.filter((sample) => {
        const capturedAt = Date.parse(sample.capturedAt);
        return Number.isFinite(capturedAt) && nowMs - capturedAt <= SAMPLE_MAX_AGE_MS;
      });
      if (kept.length === 0) {
        this.samples.delete(key);
      } else if (kept.length !== list.length) {
        this.samples.set(key, kept);
      }
    }
  }

  subscribe(listener: StrataTelemetryListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private broadcast(event: StrataTelemetryEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // isolate listener errors
      }
    }
  }
}
