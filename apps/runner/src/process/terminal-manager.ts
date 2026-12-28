import fs from 'node:fs/promises';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { killProcessTree, spawnInProcessGroup } from './kill-tree.js';

export interface TerminalOpenOptions {
  terminalId: string;
  sessionId: string;
  cwd: string;
  bypassAllowedRoot?: boolean;
  cols?: number;
  rows?: number;
  shell?: string;
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  pty?: boolean;
  onAfterExit?: (exitCode: number | null, signal: string | null) => Promise<void> | void;
}

export interface TerminalCallbacks {
  onOutput: (terminalId: string, sessionId: string, data: string) => void;
  onExit: (
    terminalId: string,
    sessionId: string,
    exitCode: number | null,
    signal: string | null,
  ) => void;
}

interface ActiveTerminal {
  terminalId: string;
  sessionId: string;
  cwd: string;
  child: ChildProcess;
}

export interface TerminalManagerOptions {
  /** If set, terminal cwds must be inside this root directory. */
  allowedRoot?: string;
  /** Default shell binary when none is requested. */
  defaultShell?: string;
  /** Grace period in ms when tearing down a terminal process tree. */
  killGraceMs?: number;
}

const PYTHON_PTY_BRIDGE_SCRIPT = `
import errno, fcntl, os, pty, select, signal, struct, sys, termios, time

if len(sys.argv) < 2:
    sys.exit(2)

cmd = sys.argv[1:]
master_fd, slave_fd = pty.openpty()

def _set_winsize(fd, rows, cols):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", max(1, rows), max(1, cols), 0, 0))
    except Exception:
        pass

try:
    rows = int(os.environ.get("LINES", "32") or "32")
    cols = int(os.environ.get("COLUMNS", "120") or "120")
    _set_winsize(slave_fd, rows, cols)
except Exception:
    pass

resize_fd = None
try:
    os.fstat(3)
    resize_fd = 3
except OSError:
    resize_fd = None

pid = os.fork()
if pid == 0:
    os.close(master_fd)
    if resize_fd is not None:
        try:
            os.close(resize_fd)
        except OSError:
            pass
    try:
        os.setsid()
    except Exception:
        pass
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    except Exception:
        pass
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    try:
        os.execvp(cmd[0], cmd)
    except Exception as exc:
        os.write(2, f"{cmd[0]}: {exc}\\n".encode("utf-8", errors="replace"))
        os._exit(127)

os.close(slave_fd)

terminated = False

def _signal_child_group(signum):
    try:
        os.killpg(pid, signum)
    except ProcessLookupError:
        pass
    except PermissionError:
        try:
            os.kill(pid, signum)
        except ProcessLookupError:
            pass

def _forward_signal(signum, _frame):
    global terminated
    if signum in (signal.SIGTERM, signal.SIGHUP):
        terminated = True
    _signal_child_group(signum)

for _sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    try:
        signal.signal(_sig, _forward_signal)
    except Exception:
        pass

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
watch_fds = [master_fd, stdin_fd]
if resize_fd is not None:
    watch_fds.append(resize_fd)
resize_buf = b""

try:
    while master_fd in watch_fds and not terminated:
        try:
            ready, _, _ = select.select(watch_fds, [], [], 0.2)
        except InterruptedError:
            continue
        except ValueError:
            break

        if master_fd in ready:
            try:
                data = os.read(master_fd, 4096)
            except OSError as exc:
                if exc.errno == errno.EIO:
                    break
                raise
            if not data:
                break
            view = memoryview(data)
            written = 0
            while written < len(view):
                n = os.write(stdout_fd, view[written:])
                if n <= 0:
                    break
                written += n

        if stdin_fd in ready:
            try:
                data = os.read(stdin_fd, 4096)
            except OSError:
                data = b""
            if not data:
                if stdin_fd in watch_fds:
                    watch_fds.remove(stdin_fd)
            else:
                try:
                    os.write(master_fd, data)
                except OSError:
                    break

        if resize_fd is not None and resize_fd in ready:
            try:
                chunk = os.read(resize_fd, 256)
            except OSError:
                chunk = b""
            if not chunk:
                if resize_fd in watch_fds:
                    watch_fds.remove(resize_fd)
            else:
                resize_buf += chunk
                while b"\\n" in resize_buf:
                    line, resize_buf = resize_buf.split(b"\\n", 1)
                    parts = line.decode("ascii", errors="ignore").strip().split()
                    if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                        _set_winsize(master_fd, int(parts[0]), int(parts[1]))
                        _signal_child_group(signal.SIGWINCH)
finally:
    try:
        os.close(master_fd)
    except OSError:
        pass
    if resize_fd is not None:
        try:
            os.close(resize_fd)
        except OSError:
            pass

status = None
if terminated:
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        try:
            waited_pid, st = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            sys.exit(0)
        if waited_pid == pid:
            status = st
            break
        time.sleep(0.02)
    if status is None:
        _signal_child_group(signal.SIGKILL)

if status is None:
    try:
        _, status = os.waitpid(pid, 0)
    except ChildProcessError:
        sys.exit(0)

if os.WIFEXITED(status):
    sys.exit(os.WEXITSTATUS(status))
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(1)
`.trim();

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedRoot = path.resolve(rootPath);
  if (resolvedCandidate === resolvedRoot) {
    return true;
  }
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Manages lightweight interactive shell sessions scoped to a session worktree.
 * Each shell runs in its own process group so closing cleanly tears down all children.
 */
export class TerminalManager {
  private readonly terminals = new Map<string, ActiveTerminal>();
  private readonly allowedRoot?: string;
  private readonly defaultShell: string;
  private readonly killGraceMs: number;

  constructor(options: TerminalManagerOptions = {}) {
    this.allowedRoot = options.allowedRoot;
    this.defaultShell =
      options.defaultShell ??
      process.env.SHELL ??
      (process.platform === 'win32' ? 'powershell.exe' : '/bin/bash');
    this.killGraceMs = options.killGraceMs ?? 1_500;
  }

  get activeCount(): number {
    return this.terminals.size;
  }

  /** PIDs of all live terminal child shells (for RAM-reclaim protection). */
  getChildPids(): number[] {
    const pids: number[] = [];
    for (const entry of this.terminals.values()) {
      if (entry.child.pid && entry.child.pid > 0) pids.push(entry.child.pid);
    }
    return pids;
  }

  has(terminalId: string): boolean {
    return this.terminals.has(terminalId);
  }

  async open(options: TerminalOpenOptions, callbacks: TerminalCallbacks): Promise<void> {
    if (this.terminals.has(options.terminalId)) {
      await this.close(options.terminalId);
    }

    const resolvedCwd = path.resolve(options.cwd);
    if (
      this.allowedRoot &&
      !options.bypassAllowedRoot &&
      !isPathInsideRoot(resolvedCwd, this.allowedRoot)
    ) {
      throw new Error(
        `Terminal cwd "${resolvedCwd}" is outside allowed workspace root "${this.allowedRoot}"`,
      );
    }

    const stat = await fs.stat(resolvedCwd).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error(`Terminal cwd does not exist or is not a directory: ${resolvedCwd}`);
    }

    const targetCommand = options.command ?? options.shell ?? this.defaultShell;
    const targetArgs = options.args ?? [];
    const baseEnv = options.env ? { ...options.env } : { ...process.env };
    const rawTerm = baseEnv.TERM?.trim();
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      TERM: !rawTerm || rawTerm === 'dumb' ? 'xterm-256color' : rawTerm,
      COLORTERM: baseEnv.COLORTERM?.trim() || 'truecolor',
      COLUMNS: String(options.cols ?? 120),
      LINES: String(options.rows ?? 32),
    };

    const usePty = Boolean(options.pty) && process.platform !== 'win32';

    const spawnDirect = () =>
      spawnInProcessGroup(targetCommand, targetArgs, {
        cwd: resolvedCwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

    const initialChild = usePty
      ? spawnInProcessGroup(
          'python3',
          ['-u', '-c', PYTHON_PTY_BRIDGE_SCRIPT, targetCommand, ...targetArgs],
          {
            cwd: resolvedCwd,
            env,
            stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
          },
        )
      : spawnDirect();

    const entry: ActiveTerminal = {
      terminalId: options.terminalId,
      sessionId: options.sessionId,
      cwd: resolvedCwd,
      child: initialChild,
    };
    this.terminals.set(options.terminalId, entry);

    const attachChild = (child: ChildProcess, allowPtyFallback: boolean) => {
      let fellBack = false;

      // Writes that race child exit (terminal_input/resize arriving as the
      // shell or PTY bridge dies) surface as async EPIPE 'error' events on the
      // write-side pipes. Node rethrows unhandled stream 'error' events as
      // uncaught exceptions, which would crash the daemon (or a test worker),
      // so keep a no-op listener attached. Child lifecycle is still tracked
      // via the ChildProcess 'error'/'close' events below.
      child.stdin?.on('error', () => {
        // Best-effort write-side pipe; teardown races are expected.
      });
      const spawnResizePipe = child.stdio?.[3];
      if (spawnResizePipe && typeof (spawnResizePipe as NodeJS.EventEmitter).on === 'function') {
        (spawnResizePipe as NodeJS.EventEmitter).on('error', () => {
          // Best-effort resize pipe; teardown races are expected.
        });
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        callbacks.onOutput(options.terminalId, options.sessionId, chunk.toString('utf8'));
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        callbacks.onOutput(options.terminalId, options.sessionId, chunk.toString('utf8'));
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        if (allowPtyFallback && err.code === 'ENOENT' && !fellBack) {
          fellBack = true;
          const fallbackChild = spawnDirect();
          entry.child = fallbackChild;
          attachChild(fallbackChild, false);
          return;
        }
        callbacks.onOutput(
          options.terminalId,
          options.sessionId,
          `\r\n[terminal error: ${err.message}]\r\n`,
        );
      });

      child.on('close', (code, sig) => {
        if (fellBack) {
          return;
        }
        if (this.terminals.get(options.terminalId) === entry) {
          this.terminals.delete(options.terminalId);
        }
        if (options.onAfterExit) {
          void (async () => {
            try {
              await options.onAfterExit!(code, sig);
            } catch {
              // Best-effort post-exit hook
            }
            callbacks.onExit(options.terminalId, options.sessionId, code, sig);
          })();
          return;
        }
        callbacks.onExit(options.terminalId, options.sessionId, code, sig);
      });
    };

    attachChild(initialChild, usePty);
  }

  write(terminalId: string, data: string): boolean {
    const entry = this.terminals.get(terminalId);
    const stdin = entry?.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return false;
    }
    try {
      stdin.write(data);
      return true;
    } catch {
      // Stream finished/destroyed between the guard and the write; the
      // stdin 'error' listener attached at spawn keeps this non-fatal.
      return false;
    }
  }

  resize(terminalId: string, cols: number, rows: number): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry || !Number.isFinite(cols) || !Number.isFinite(rows)) {
      return false;
    }
    const resizePipe = entry.child.stdio?.[3];
    if (!resizePipe || typeof (resizePipe as NodeJS.WritableStream).write !== 'function') {
      return false;
    }
    const writable = resizePipe as NodeJS.WritableStream & { destroyed?: boolean };
    if (writable.destroyed || writable.writable === false) {
      return false;
    }
    try {
      writable.write(`${Math.max(1, Math.floor(rows))} ${Math.max(1, Math.floor(cols))}\n`);
      return true;
    } catch {
      return false;
    }
  }

  async close(terminalId: string, signal?: NodeJS.Signals): Promise<boolean> {
    const entry = this.terminals.get(terminalId);
    if (!entry) {
      return false;
    }
    this.terminals.delete(terminalId);
    try {
      entry.child.stdin?.end();
    } catch {
      // Ignore stdin close errors
    }
    try {
      const resizePipe = entry.child.stdio?.[3] as (NodeJS.WritableStream & { end?: () => void }) | undefined;
      resizePipe?.end?.();
    } catch {
      // Ignore resize pipe close errors
    }
    await killProcessTree(entry.child, {
      graceMs: this.killGraceMs,
      signal: signal ?? 'SIGTERM',
    });
    return true;
  }

  async closeAll(): Promise<void> {
    const ids = Array.from(this.terminals.keys());
    await Promise.all(ids.map((id) => this.close(id)));
  }
}
