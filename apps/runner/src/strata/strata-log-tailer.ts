import fs from 'node:fs/promises';

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const MAX_READ_BYTES = 32 * 1024;
const MAX_LINES_PER_BATCH = 50;
const MAX_LINE_CHARS = 2_048;

export interface StrataLogTarget {
  instanceId: string;
  logPath: string;
}

export interface StrataLogTailerOptions {
  runnerId: string;
  getTargets: () => readonly StrataLogTarget[];
  send: (message: Record<string, unknown>) => void;
  pollIntervalMs?: number;
  /** When true, reads existing file contents from byte 0 on first sight (useful in tests). */
  startFromBeginning?: boolean;
  nowImpl?: () => Date;
}

interface TailState {
  logPath: string;
  offset: number;
  remainder: string;
}

/**
 * Tails each Strata instance's `polystrata-server-<instanceId>.log` and
 * forwards newly appended lines to the control plane as `strata_log_lines`
 * messages so they appear in `agent-mesh-server` logs / Loki.
 */
export class StrataLogTailer {
  private readonly runnerId: string;
  private readonly getTargets: () => readonly StrataLogTarget[];
  private readonly send: (message: Record<string, unknown>) => void;
  private readonly pollIntervalMs: number;
  private readonly startFromBeginning: boolean;
  private readonly nowImpl: () => Date;
  private readonly states = new Map<string, TailState>();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(options: StrataLogTailerOptions) {
    this.runnerId = options.runnerId;
    this.getTargets = options.getTargets;
    this.send = options.send;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.startFromBeginning = options.startFromBeginning ?? false;
    this.nowImpl = options.nowImpl ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.timer.unref?.();
    void this.pollOnce();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollOnce(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const targets = this.getTargets();
      for (const target of targets) {
        await this.pollTarget(target);
      }
    } finally {
      this.polling = false;
    }
  }

  private async pollTarget(target: StrataLogTarget): Promise<void> {
    let stat: { size: number };
    try {
      stat = await fs.stat(target.logPath);
    } catch {
      return;
    }

    let state = this.states.get(target.instanceId);
    if (!state || state.logPath !== target.logPath) {
      state = {
        logPath: target.logPath,
        offset: this.startFromBeginning ? 0 : stat.size,
        remainder: '',
      };
      this.states.set(target.instanceId, state);
      if (!this.startFromBeginning) {
        return;
      }
    }

    if (stat.size < state.offset) {
      // Log file was truncated or rotated.
      state.offset = 0;
      state.remainder = '';
    }
    if (stat.size === state.offset) {
      return;
    }

    const available = stat.size - state.offset;
    const readStart = available > MAX_READ_BYTES ? stat.size - MAX_READ_BYTES : state.offset;
    if (readStart > state.offset) {
      // Skipped bytes on a large burst; drop any stale partial line.
      state.remainder = '';
    }
    const readLen = stat.size - readStart;
    if (readLen <= 0) return;

    let chunkText = '';
    const handle = await fs.open(target.logPath, 'r');
    try {
      const buf = Buffer.alloc(readLen);
      const { bytesRead } = await handle.read(buf, 0, readLen, readStart);
      state.offset = readStart + bytesRead;
      chunkText = buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close().catch(() => undefined);
    }

    const combined = state.remainder + chunkText;
    const rawLines = combined.split(/\r?\n/);
    state.remainder = rawLines.pop() ?? '';

    const lines = rawLines
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
      .map((line) => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line));

    if (lines.length === 0) return;

    const timestamp = this.nowImpl().toISOString();
    for (let i = 0; i < lines.length; i += MAX_LINES_PER_BATCH) {
      this.send({
        type: 'strata_log_lines',
        runnerId: this.runnerId,
        instanceId: target.instanceId,
        lines: lines.slice(i, i + MAX_LINES_PER_BATCH),
        timestamp,
      });
    }
  }
}
