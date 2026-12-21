import type { ChildProcess } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { sanitizeProfileSegment } from '../harnesses/types.js';
import { killProcessTree, spawnInProcessGroup } from '../process/kill-tree.js';

/**
 * Idle timeout before a persistent Playwright MCP server is torn down. The
 * browser (and its logins/cookies) survives between turns, but is reclaimed
 * after this long without any computer-use turn for the session.
 */
export const DEFAULT_PLAYWRIGHT_IDLE_TIMEOUT_MS = 30 * 60 * 1_000;

/** Upper bound on how long we wait for a freshly spawned server to accept TCP connections. */
export const DEFAULT_PLAYWRIGHT_READY_TIMEOUT_MS = 60_000;

const READY_POLL_INTERVAL_MS = 250;
const STDERR_TAIL_MAX_LINES = 40;

/** Public, serializable view of a live persistent Playwright server. */
export interface PlaywrightSessionInfo {
  sessionId: string;
  port: number;
  url: string;
  profileDir: string;
  startedAt: number;
  lastUsedAt: number;
}

export interface PlaywrightSessionManagerLogger {
  info?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface PlaywrightSessionManagerOptions {
  stateRoot: string;
  /** Launch Chromium headless (`RUNNER_PLAYWRIGHT_HEADLESS`). */
  headless?: boolean;
  /** Optional custom launch command prefix (e.g. a pinned @playwright/mcp wrapper). */
  playwrightMcpCommand?: string;
  /** Idle teardown timeout in ms (default 30 minutes). */
  idleTimeoutMs?: number;
  /** Readiness probe deadline in ms (default 60 seconds). */
  readyTimeoutMs?: number;
  logger?: PlaywrightSessionManagerLogger;
  // ---- Test seams ----
  spawnImpl?: typeof spawnInProcessGroup;
  killImpl?: typeof killProcessTree;
  probeImpl?: (port: number, host: string) => Promise<boolean>;
  allocatePortImpl?: () => Promise<number>;
  nowImpl?: () => number;
}

interface PlaywrightSessionEntry {
  sessionId: string;
  port: number;
  url: string;
  profileDir: string;
  child: ChildProcess;
  stderrTail: string[];
  startedAt: number;
  lastUsedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  intentionalExit: boolean;
  closing: Promise<void> | null;
}

export interface EnsurePlaywrightSessionResult {
  url: string;
  /** True when an already-running server was reused instead of freshly spawned. */
  reused: boolean;
}

function defaultAllocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => undefined);
      if (address && typeof address === 'object' && address.port > 0) {
        resolve(address.port);
      } else {
        reject(new Error('Failed to allocate an ephemeral loopback port'));
      }
    });
  });
}

function defaultProbePort(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(500);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/**
 * Keeps one `@playwright/mcp` HTTP server (and its Chromium window) alive per
 * AgentMesh session across turns so browser logins/cookies survive turn
 * boundaries. Servers are bound strictly to `127.0.0.1` on ephemeral ports,
 * respawned cleanly if they crash, and reclaimed after an idle timeout.
 */
export class PlaywrightSessionManager {
  private readonly stateRoot: string;
  private readonly headless: boolean;
  private readonly playwrightMcpCommand?: string;
  private readonly idleTimeoutMs: number;
  private readonly readyTimeoutMs: number;
  private readonly logger?: PlaywrightSessionManagerLogger;
  private readonly spawnImpl: typeof spawnInProcessGroup;
  private readonly killImpl: typeof killProcessTree;
  private readonly probeImpl: (port: number, host: string) => Promise<boolean>;
  private readonly allocatePortImpl: () => Promise<number>;
  private readonly nowImpl: () => number;

  private readonly sessions = new Map<string, PlaywrightSessionEntry>();
  private readonly pendingEnsures = new Map<string, Promise<EnsurePlaywrightSessionResult>>();

  constructor(options: PlaywrightSessionManagerOptions) {
    this.stateRoot = options.stateRoot;
    this.headless = options.headless ?? false;
    this.playwrightMcpCommand = options.playwrightMcpCommand?.trim() || undefined;
    this.idleTimeoutMs =
      options.idleTimeoutMs && options.idleTimeoutMs > 0
        ? options.idleTimeoutMs
        : DEFAULT_PLAYWRIGHT_IDLE_TIMEOUT_MS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_PLAYWRIGHT_READY_TIMEOUT_MS;
    this.logger = options.logger;
    this.spawnImpl = options.spawnImpl ?? spawnInProcessGroup;
    this.killImpl = options.killImpl ?? killProcessTree;
    this.probeImpl = options.probeImpl ?? defaultProbePort;
    this.allocatePortImpl = options.allocatePortImpl ?? defaultAllocatePort;
    this.nowImpl = options.nowImpl ?? (() => Date.now());
  }

  /** Resolves the persistent Playwright MCP URL for a session, spawning or reusing it. */
  async ensureSession(sessionId: string): Promise<EnsurePlaywrightSessionResult> {
    const existing = this.sessions.get(sessionId);
    if (existing && this.isChildAlive(existing)) {
      this.touch(sessionId);
      return { url: existing.url, reused: true };
    }
    if (existing) {
      // Process died between turns: drop the stale entry before respawning.
      this.forgetEntry(existing);
    }

    const inFlight = this.pendingEnsures.get(sessionId);
    if (inFlight) {
      return inFlight;
    }

    const ensurePromise = this.spawnSession(sessionId).finally(() => {
      this.pendingEnsures.delete(sessionId);
    });
    this.pendingEnsures.set(sessionId, ensurePromise);
    return ensurePromise;
  }

  /** Resets the idle teardown timer for a session (turn start / turn completion). */
  touch(sessionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    entry.lastUsedAt = this.nowImpl();
    this.scheduleIdleTimer(entry);
  }

  /** Manually tears down the persistent browser for a session (RPC / API). */
  async closeSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    if (entry.closing) {
      await entry.closing.catch(() => undefined);
      return;
    }
    entry.intentionalExit = true;
    this.forgetEntry(entry);
    entry.closing = this.killImpl(entry.child, { graceMs: 3_000 })
      .catch(() => undefined)
      .then(() => undefined);
    await entry.closing;
    this.logger?.info?.(
      `[runner] Closed persistent Playwright browser session=${sessionId} port=${entry.port}`,
    );
  }

  /** Tears down every live persistent browser (runner shutdown). */
  async disposeAll(): Promise<void> {
    const sessionIds = Array.from(this.sessions.keys());
    await Promise.allSettled(sessionIds.map((sessionId) => this.closeSession(sessionId)));
  }

  /** Snapshot of live sessions (diagnostics/tests). */
  listSessions(): PlaywrightSessionInfo[] {
    return Array.from(this.sessions.values()).map((entry) => ({
      sessionId: entry.sessionId,
      port: entry.port,
      url: entry.url,
      profileDir: entry.profileDir,
      startedAt: entry.startedAt,
      lastUsedAt: entry.lastUsedAt,
    }));
  }

  get idleTimeout(): number {
    return this.idleTimeoutMs;
  }

  private async spawnSession(sessionId: string): Promise<EnsurePlaywrightSessionResult> {
    const profileSlug = sanitizeProfileSegment(sessionId);
    const profileDir = path.join(this.stateRoot, 'browser-profiles', profileSlug);
    const port = await this.allocatePortImpl();
    const url = `http://127.0.0.1:${port}/mcp`;

    const { command, args } = this.buildLaunchSpec(profileDir);
    const child = this.spawnImpl(command, args, {
      cwd: undefined,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const entry: PlaywrightSessionEntry = {
      sessionId,
      port,
      url,
      profileDir,
      child,
      stderrTail: [],
      startedAt: this.nowImpl(),
      lastUsedAt: this.nowImpl(),
      idleTimer: null,
      intentionalExit: false,
      closing: null,
    };

    if (child.stderr) {
      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line) continue;
          entry.stderrTail.push(line);
          if (entry.stderrTail.length > STDERR_TAIL_MAX_LINES) {
            entry.stderrTail.splice(0, entry.stderrTail.length - STDERR_TAIL_MAX_LINES);
          }
        }
      });
      child.stderr.on('error', () => undefined);
    }
    if (child.stdout) {
      child.stdout.on('data', () => undefined);
      child.stdout.on('error', () => undefined);
    }
    child.once('exit', () => {
      // Never leave zombie handles behind; the next ensureSession respawns.
      if (this.sessions.get(sessionId) === entry) {
        this.forgetEntry(entry);
      }
      if (!entry.intentionalExit) {
        const tail = entry.stderrTail.slice(-5).join(' | ');
        this.logger?.warn?.(
          `[runner] Persistent Playwright server exited unexpectedly session=${sessionId} port=${port}${tail ? ` stderr=${tail.slice(0, 400)}` : ''}`,
        );
      }
    });

    try {
      await this.waitForReady(entry);
    } catch (err) {
      entry.intentionalExit = true;
      await this.killImpl(entry.child, { graceMs: 1_000 }).catch(() => undefined);
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Persistent Playwright server failed to become ready session=${sessionId} port=${port}: ${msg}`,
      );
    }

    this.sessions.set(sessionId, entry);
    this.scheduleIdleTimer(entry);
    this.logger?.info?.(
      `[runner] Persistent Playwright browser ready session=${sessionId} url=${url} profile=${profileDir}`,
    );
    return { url, reused: false };
  }

  private buildLaunchSpec(profileDir: string): { command: string; args: string[] } {
    const pwArgs = ['--user-data-dir', profileDir, ...(this.headless ? ['--headless'] : [])];
    if (this.playwrightMcpCommand) {
      const parts = this.playwrightMcpCommand.split(/\s+/).filter(Boolean);
      const [cmd, ...prefixArgs] = parts;
      return { command: cmd || 'npx', args: [...prefixArgs, ...pwArgs] };
    }
    const command = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    return { command, args: ['-y', '@playwright/mcp@latest', ...pwArgs] };
  }

  private async waitForReady(entry: PlaywrightSessionEntry): Promise<void> {
    const deadline = this.nowImpl() + this.readyTimeoutMs;
    while (this.nowImpl() < deadline) {
      if (
        entry.child.exitCode != null ||
        (entry.child.signalCode as string | null | undefined) != null
      ) {
        const tail = entry.stderrTail.slice(-5).join(' | ');
        throw new Error(
          `@playwright/mcp process exited during startup${tail ? `: ${tail.slice(0, 400)}` : ''}`,
        );
      }
      if (await this.probeImpl(entry.port, '127.0.0.1')) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_INTERVAL_MS));
    }
    throw new Error(`Timed out after ${this.readyTimeoutMs}ms waiting for TCP readiness`);
  }

  private scheduleIdleTimer(entry: PlaywrightSessionEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
    }
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (this.sessions.get(entry.sessionId) !== entry) return;
      this.logger?.info?.(
        `[runner] Persistent Playwright browser idle for ${this.idleTimeoutMs}ms, closing session=${entry.sessionId}`,
      );
      void this.closeSession(entry.sessionId);
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  private forgetEntry(entry: PlaywrightSessionEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.sessions.get(entry.sessionId) === entry) {
      this.sessions.delete(entry.sessionId);
    }
  }

  private isChildAlive(entry: PlaywrightSessionEntry): boolean {
    const child = entry.child as ChildProcess & { exitCode?: number | null; signalCode?: string | null };
    return child.exitCode == null && child.signalCode == null;
  }
}