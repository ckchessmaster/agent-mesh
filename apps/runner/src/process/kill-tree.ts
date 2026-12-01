import {
  spawn,
  execFile,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface KillProcessTreeOptions {
  /** Milliseconds to wait after SIGTERM before escalating to SIGKILL (default 3000). */
  graceMs?: number;
  /** Polling interval in milliseconds while waiting for process group exit (default 50). */
  pollIntervalMs?: number;
  /** Initial graceful signal on POSIX (default 'SIGTERM'). */
  signal?: NodeJS.Signals;
  /** Milliseconds to wait after SIGKILL confirmation (default 1000). */
  killWaitMs?: number;
}

export interface KillProcessTreeResult {
  killed: boolean;
  escalatedToSigkill: boolean;
  alreadyExited: boolean;
}

export interface ExecInProcessGroupOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  graceMs?: number;
  maxOutputBytes?: number;
}

export interface ExecInProcessGroupResult {
  exitCode: number;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

function isErrnoError(err: unknown): err is NodeJS.ErrnoException {
  return err instanceof Error && 'code' in err;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Checks whether a single PID is currently alive.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (isErrnoError(err) && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

/**
 * Checks whether any process remains in the POSIX process group `-pgid`.
 */
export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  if (process.platform === 'win32') {
    return isProcessAlive(pgid);
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    if (isErrnoError(err) && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
}

/**
 * Spawns a subprocess in its own process group (`detached: true` on POSIX) so
 * `killProcessTree` can reliably terminate the entire descendant tree.
 */
export function spawnInProcessGroup(
  command: string,
  args: readonly string[] = [],
  options: SpawnOptions = {},
): ChildProcess {
  return spawn(command, [...args], {
    ...options,
    detached: process.platform !== 'win32' ? true : (options.detached ?? false),
  });
}

function sendPosixGroupSignal(pid: number, sig: NodeJS.Signals): boolean {
  let delivered = false;
  try {
    process.kill(-pid, sig);
    delivered = true;
  } catch (err) {
    if (!(isErrnoError(err) && err.code === 'ESRCH')) {
      throw err;
    }
  }
  if (!delivered) {
    try {
      process.kill(pid, sig);
      delivered = true;
    } catch (err) {
      if (!(isErrnoError(err) && err.code === 'ESRCH')) {
        throw err;
      }
    }
  }
  return delivered;
}

function isTargetAlive(pid: number, child?: ChildProcess): boolean {
  if (process.platform === 'win32') {
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      return false;
    }
    return isProcessAlive(pid);
  }
  if (isProcessGroupAlive(pid)) {
    return true;
  }
  if (child && (child.exitCode !== null || child.signalCode !== null)) {
    return false;
  }
  return isProcessAlive(pid);
}

/**
 * Terminates a process and all of its descendants cleanly.
 * Sends SIGTERM to the POSIX process group `-pid`, waits up to `graceMs`,
 * then escalates to SIGKILL on `-pid` if any process in the tree survives.
 */
export async function killProcessTree(
  target: ChildProcess | number,
  options: KillProcessTreeOptions = {},
): Promise<KillProcessTreeResult> {
  const graceMs = options.graceMs ?? 3_000;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const signal = options.signal ?? 'SIGTERM';
  const killWaitMs = options.killWaitMs ?? 1_000;

  const child = typeof target === 'number' ? undefined : target;
  const pid = typeof target === 'number' ? target : target.pid;

  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return { killed: false, escalatedToSigkill: false, alreadyExited: true };
  }

  if (!isTargetAlive(pid, child)) {
    return { killed: false, escalatedToSigkill: false, alreadyExited: true };
  }

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F']);
      return { killed: true, escalatedToSigkill: true, alreadyExited: false };
    } catch {
      try {
        child?.kill('SIGKILL');
      } catch {
        // Ignore if already exited
      }
      return {
        killed: !isTargetAlive(pid, child),
        escalatedToSigkill: true,
        alreadyExited: false,
      };
    }
  }

  const deliveredTerm = sendPosixGroupSignal(pid, signal);
  if (!deliveredTerm && !isTargetAlive(pid, child)) {
    return { killed: false, escalatedToSigkill: false, alreadyExited: true };
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isTargetAlive(pid, child)) {
      return { killed: true, escalatedToSigkill: false, alreadyExited: false };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
  }

  if (!isTargetAlive(pid, child)) {
    return { killed: true, escalatedToSigkill: false, alreadyExited: false };
  }

  sendPosixGroupSignal(pid, 'SIGKILL');
  const killDeadline = Date.now() + killWaitMs;
  while (Date.now() < killDeadline) {
    if (!isTargetAlive(pid, child)) {
      break;
    }
    await sleep(Math.min(pollIntervalMs, Math.max(1, killDeadline - Date.now())));
  }

  return {
    killed: !isTargetAlive(pid, child),
    escalatedToSigkill: true,
    alreadyExited: false,
  };
}

/**
 * Runs a command inside its own process group and tears down the entire tree
 * if `timeoutMs` expires or `signal` aborts.
 */
export function execInProcessGroup(
  command: string,
  args: readonly string[] = [],
  options: ExecInProcessGroupOptions = {},
): Promise<ExecInProcessGroupResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({
        exitCode: 130,
        signal: 'SIGTERM',
        stdout: '',
        stderr: 'Aborted before execution',
        timedOut: false,
        aborted: true,
      });
      return;
    }

    const child = spawnInProcessGroup(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const maxBytes = options.maxOutputBytes ?? 10 * 1024 * 1024;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const triggerKill = () => {
      void killProcessTree(child, { graceMs: options.graceMs ?? 1_500 }).catch(() => {
        // Best-effort teardown
      });
    };

    const onAbort = () => {
      aborted = true;
      triggerKill();
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer =
      options.timeoutMs && options.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            triggerKill();
          }, options.timeoutMs)
        : undefined;

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes < maxBytes) {
        const remaining = maxBytes - stdoutBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderrBytes < maxBytes) {
        const remaining = maxBytes - stderrBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        exitCode: code ?? (sig ? 128 : 1),
        signal: sig,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        timedOut,
        aborted,
      });
    });
  });
}
