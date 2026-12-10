import {
  spawn,
  execFile,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process';
import fs from 'node:fs';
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

/** Parsed subset of `/proc/<pid>/stat` used for liveness decisions. */
interface ProcStat {
  state: string;
  pgrp: number;
}

/**
 * Reads `state` (3rd) and `pgrp` (5th) fields from `/proc/<pid>/stat`.
 * Returns `null` when `/proc` is unavailable (non-Linux) or the PID is gone.
 */
function readProcStat(pid: number): ProcStat | null {
  if (process.platform === 'win32') {
    return null;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  } catch {
    return null;
  }
  // `comm` is parenthesized and may itself contain spaces or parentheses,
  // so parse everything after the last closing parenthesis.
  const closeParen = raw.lastIndexOf(')');
  if (closeParen === -1) {
    return null;
  }
  const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
  const pgrp = Number.parseInt(fields[2] ?? '', 10);
  return {
    state: fields[0] ?? '',
    pgrp: Number.isFinite(pgrp) ? pgrp : 0,
  };
}

/**
 * A zombie has already terminated and is only awaiting reaping by its parent.
 * Containers whose PID 1 does not reap orphans keep them around indefinitely,
 * and `process.kill(pid, 0)` still succeeds for them, so they must be treated
 * as dead rather than as a live descendant.
 */
function isZombiePid(pid: number): boolean {
  const stat = readProcStat(pid);
  return stat !== null && stat.state === 'Z';
}

/**
 * True when at least one non-zombie process still belongs to `-pgid`.
 * Falls back to `true` when `/proc` is unavailable so callers keep the
 * conservative "assume alive" behavior on platforms without procfs.
 */
function hasLiveProcessGroupMember(pgid: number): boolean {
  const leader = readProcStat(pgid);
  if (leader !== null && leader.state !== 'Z') {
    return true;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync('/proc');
  } catch {
    return true;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = Number.parseInt(entry, 10);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
      continue;
    }
    const stat = readProcStat(pid);
    if (stat !== null && stat.state !== 'Z' && stat.pgrp === pgid) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a single PID is currently alive. Zombies (already terminated,
 * awaiting reaping) are reported as not alive.
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  if (isZombiePid(pid)) {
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
 * Members that are merely zombies awaiting reaping do not count as alive.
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
  } catch (err) {
    if (isErrnoError(err) && err.code === 'EPERM') {
      return true;
    }
    return false;
  }
  return hasLiveProcessGroupMember(pgid);
}

/** Windows batch shims (npm-installed CLI wrappers) that cannot be spawned directly. */
const WIN_BATCH_SHIM_RE = /\.(cmd|bat|com)$/i;

/**
 * Quotes a single argument using MSVCRT rules (backslash runs before a quote
 * are doubled, the quote is backslash-escaped) so the child parses it back
 * into the original token.
 */
function quoteWindowsArg(arg: string): string {
  const escaped = arg
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * Spawns a subprocess in its own process group (`detached: true` on POSIX) so
 * `killProcessTree` can reliably terminate the entire descendant tree.
 *
 * On Windows, `.cmd`/`.bat`/`.com` shims (e.g. npm-installed `codex.cmd`,
 * `claude.cmd`) must be routed through `cmd.exe`: Node 20.12+/22+ rejects
 * direct spawns of batch files with `EINVAL` (CVE-2024-27980). The command
 * line is quoted per MSVCRT rules and passed verbatim under `cmd /d /s /c`,
 * which strips the outer quote pair and hands the inner tokens to the shim.
 * `killProcessTree` still tears down the whole tree via `taskkill /T`.
 */
export function spawnInProcessGroup(
  command: string,
  args: readonly string[] = [],
  options: SpawnOptions = {},
): ChildProcess {
  const isWin32 = process.platform === 'win32';
  if (isWin32 && WIN_BATCH_SHIM_RE.test(command)) {
    const innerCommandLine = [command, ...args].map(quoteWindowsArg).join(' ');
    return spawn(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', `"${innerCommandLine}"`],
      {
        ...options,
        windowsHide: options.windowsHide ?? true,
        windowsVerbatimArguments: true,
      },
    );
  }
  return spawn(command, [...args], {
    ...options,
    detached: isWin32 ? (options.detached ?? false) : true,
    ...(isWin32 ? { windowsHide: options.windowsHide ?? true } : {}),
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
      await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
      });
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
