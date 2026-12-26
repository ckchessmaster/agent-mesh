import WebSocket, { type RawData } from 'ws';
import {
  ServerToRunnerMessageSchema,
  type RunnerToServerMessage,
  type ServerToRunnerMessage,
} from '@agentmesh/shared';

export interface RunnerWsClientLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface RunnerWsClientOptions {
  serverWsUrl: string;
  sharedSecret: string;
  runnerId: string;
  heartbeatIntervalMs: number;
  buildHello: () => Promise<Extract<RunnerToServerMessage, { type: 'runner_hello' }>> | Extract<RunnerToServerMessage, { type: 'runner_hello' }>;
  buildHeartbeat: () => Promise<Extract<RunnerToServerMessage, { type: 'runner_heartbeat' }>> | Extract<RunnerToServerMessage, { type: 'runner_heartbeat' }>;
  onMessage: (message: ServerToRunnerMessage) => void | Promise<void>;
  onConnected?: () => void;
  onDisconnected?: (code: number, reason: string) => void;
  initialReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  reconnectFactor?: number;
  reconnectJitterRatio?: number;
  maxQueuedMessages?: number;
  logger?: RunnerWsClientLogger;
}

const defaultLogger: RunnerWsClientLogger = {
  info(message, meta) {
    console.log(meta ? `[runner-ws] ${message} ${JSON.stringify(meta)}` : `[runner-ws] ${message}`);
  },
  warn(message, meta) {
    console.warn(meta ? `[runner-ws] ${message} ${JSON.stringify(meta)}` : `[runner-ws] ${message}`);
  },
  error(message, meta) {
    console.error(meta ? `[runner-ws] ${message} ${JSON.stringify(meta)}` : `[runner-ws] ${message}`);
  },
};

function isCriticalQueueableMessage(message: RunnerToServerMessage): boolean {
  return (
    message.type === 'turn_result' ||
    message.type === 'diff_result' ||
    message.type === 'command_result' ||
    message.type === 'worktree_gc_result'
  );
}

/**
 * Outbound WebSocket client connecting a RunnerDaemon to the AgentMesh control-plane server.
 * Handles Bearer auth, exponential-backoff reconnect, `runner_hello`, and periodic heartbeats.
 */
export class RunnerWsClient {
  private readonly options: RunnerWsClientOptions;
  private readonly logger: RunnerWsClientLogger;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly reconnectFactor: number;
  private readonly reconnectJitterRatio: number;
  private readonly maxQueuedMessages: number;

  private ws: WebSocket | null = null;
  private stopped = true;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs: number;
  private _reconnectAttempts = 0;
  private readonly pendingQueue: RunnerToServerMessage[] = [];

  constructor(options: RunnerWsClientOptions) {
    this.options = options;
    this.logger = options.logger ?? defaultLogger;
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? 1_000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 30_000;
    this.reconnectFactor = options.reconnectFactor ?? 2;
    this.reconnectJitterRatio = options.reconnectJitterRatio ?? 0.2;
    this.maxQueuedMessages = options.maxQueuedMessages ?? 100;
    this.reconnectDelayMs = this.initialReconnectDelayMs;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  get reconnectAttempts(): number {
    return this._reconnectAttempts;
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.reconnectDelayMs = this.initialReconnectDelayMs;
    this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearTimers();

    const socket = this.ws;
    this.ws = null;
    if (!socket) {
      return;
    }

    if (socket.readyState === WebSocket.CLOSED) {
      return;
    }

    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        try {
          socket.terminate();
        } catch {
          // Ignore
        }
        resolve();
      }, 1_000);

      socket.once('close', () => {
        clearTimeout(timeout);
        resolve();
      });

      try {
        socket.close(1000, 'Runner shutting down');
      } catch {
        clearTimeout(timeout);
        resolve();
      }
    });
  }

  send(message: RunnerToServerMessage): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(message));
      return true;
    }

    if (isCriticalQueueableMessage(message)) {
      if (this.pendingQueue.length >= this.maxQueuedMessages) {
        this.pendingQueue.shift();
      }
      this.pendingQueue.push(message);
    }
    return false;
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }

    const socket = new WebSocket(this.options.serverWsUrl, {
      headers: {
        Authorization: `Bearer ${this.options.sharedSecret}`,
        'x-runner-id': this.options.runnerId,
      },
    });
    this.ws = socket;

    socket.on('open', () => {
      if (this.ws !== socket || this.stopped) {
        socket.close(1000, 'Stale connection');
        return;
      }

      this.reconnectDelayMs = this.initialReconnectDelayMs;
      void this.onSocketOpen(socket);
    });

    socket.on('message', (raw: RawData) => {
      if (this.ws !== socket || this.stopped) {
        return;
      }
      this.handleRawMessage(raw);
    });

    socket.on('error', (err) => {
      if (this.ws !== socket) {
        return;
      }
      this.logger.warn('WebSocket error', { error: err.message });
    });

    socket.on('close', (code, reasonBuf) => {
      if (this.ws === socket) {
        this.ws = null;
      }
      this.stopHeartbeat();
      const reason = reasonBuf.toString('utf8');
      this.options.onDisconnected?.(code, reason);

      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });
  }

  private async onSocketOpen(socket: WebSocket): Promise<void> {
    try {
      const hello = await this.options.buildHello();
      if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) {
        return;
      }
      socket.send(JSON.stringify(hello));
      this.flushQueue(socket);
      this.startHeartbeat();
      this.options.onConnected?.();
    } catch (err) {
      this.logger.error('Failed to send runner_hello handshake', {
        error: err instanceof Error ? err.message : String(err),
      });
      socket.close(1011, 'Handshake failed');
    }
  }

  private flushQueue(socket: WebSocket): void {
    while (this.pendingQueue.length > 0 && socket.readyState === WebSocket.OPEN) {
      const next = this.pendingQueue.shift();
      if (next) {
        socket.send(JSON.stringify(next));
      }
    }
  }

  private handleRawMessage(raw: RawData): void {
    let parsedJson: unknown;
    try {
      const text =
        typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf8')
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString('utf8')
              : Buffer.from(raw).toString('utf8');
      parsedJson = JSON.parse(text);
    } catch (err) {
      this.logger.warn('Received invalid JSON frame from server', {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const validated = ServerToRunnerMessageSchema.safeParse(parsedJson);
    if (!validated.success) {
      this.logger.warn('Received invalid ServerToRunnerMessage payload', {
        issues: validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
      });
      return;
    }

    Promise.resolve(this.options.onMessage(validated.data)).catch((err) => {
      this.logger.error('Unhandled error in server RPC message handler', {
        type: validated.data.type,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.isConnected) {
        return;
      }
      void Promise.resolve(this.options.buildHeartbeat())
        .then((hb) => {
          this.send(hb);
        })
        .catch((err) => {
          this.logger.warn('Failed to build heartbeat payload', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    }, this.options.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Applies a fleet-pushed heartbeat interval (system settings). Re-arms the
   * timer only when it is currently running and the interval actually changed.
   */
  updateHeartbeatInterval(heartbeatIntervalMs: number): void {
    if (!Number.isInteger(heartbeatIntervalMs) || heartbeatIntervalMs <= 0) {
      return;
    }
    if (this.options.heartbeatIntervalMs === heartbeatIntervalMs) {
      return;
    }
    this.options.heartbeatIntervalMs = heartbeatIntervalMs;
    if (this.heartbeatTimer) {
      this.startHeartbeat();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }

    this._reconnectAttempts += 1;
    const baseDelay = this.reconnectDelayMs;
    const jitter =
      this.reconnectJitterRatio > 0
        ? Math.floor(baseDelay * this.reconnectJitterRatio * Math.random())
        : 0;
    const delay = baseDelay + jitter;

    this.reconnectDelayMs = Math.min(
      this.maxReconnectDelayMs,
      Math.ceil(this.reconnectDelayMs * this.reconnectFactor),
    );

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
