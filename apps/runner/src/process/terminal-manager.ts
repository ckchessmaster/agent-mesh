import fs from 'node:fs/promises';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { killProcessTree, spawnInProcessGroup } from './kill-tree.js';

export interface TerminalOpenOptions {
  terminalId: string;
  sessionId: string;
  cwd: string;
  cols?: number;
  rows?: number;
  shell?: string;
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

  has(terminalId: string): boolean {
    return this.terminals.has(terminalId);
  }

  async open(options: TerminalOpenOptions, callbacks: TerminalCallbacks): Promise<void> {
    if (this.terminals.has(options.terminalId)) {
      await this.close(options.terminalId);
    }

    const resolvedCwd = path.resolve(options.cwd);
    if (this.allowedRoot && !isPathInsideRoot(resolvedCwd, this.allowedRoot)) {
      throw new Error(
        `Terminal cwd "${resolvedCwd}" is outside allowed workspace root "${this.allowedRoot}"`,
      );
    }

    const stat = await fs.stat(resolvedCwd).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error(`Terminal cwd does not exist or is not a directory: ${resolvedCwd}`);
    }

    const shell = options.shell ?? this.defaultShell;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      TERM: process.env.TERM ?? 'xterm-256color',
      COLUMNS: String(options.cols ?? 120),
      LINES: String(options.rows ?? 32),
    };

    const child = spawnInProcessGroup(shell, [], {
      cwd: resolvedCwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const entry: ActiveTerminal = {
      terminalId: options.terminalId,
      sessionId: options.sessionId,
      cwd: resolvedCwd,
      child,
    };
    this.terminals.set(options.terminalId, entry);

    child.stdout?.on('data', (chunk: Buffer) => {
      callbacks.onOutput(options.terminalId, options.sessionId, chunk.toString('utf8'));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      callbacks.onOutput(options.terminalId, options.sessionId, chunk.toString('utf8'));
    });

    child.on('error', (err) => {
      callbacks.onOutput(
        options.terminalId,
        options.sessionId,
        `\r\n[terminal error: ${err.message}]\r\n`,
      );
    });

    child.on('close', (code, sig) => {
      if (this.terminals.get(options.terminalId) === entry) {
        this.terminals.delete(options.terminalId);
      }
      callbacks.onExit(options.terminalId, options.sessionId, code, sig);
    });
  }

  write(terminalId: string, data: string): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry || !entry.child.stdin || entry.child.stdin.destroyed) {
      return false;
    }
    entry.child.stdin.write(data);
    return true;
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
