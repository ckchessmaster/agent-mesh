import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TerminalManager } from './terminal-manager.js';

describe('TerminalManager PTY & fallback support', () => {
  let rootDir: string;
  let manager: TerminalManager;

  beforeEach(async () => {
    rootDir = path.resolve(
      process.cwd(),
      `.test-tmp-terminal-mgr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await fs.mkdir(rootDir, { recursive: true });
    manager = new TerminalManager({ allowedRoot: rootDir });
  });

  afterEach(async () => {
    await manager.closeAll();
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('spawns command inside a real PTY on POSIX, proxies stdin/stdout, propagates exit code, and runs onAfterExit before onExit', async () => {
    let output = '';
    const order: string[] = [];

    const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      void manager.open(
        {
          terminalId: 'pty-1',
          sessionId: 'sess-pty',
          cwd: rootDir,
          cols: 100,
          rows: 30,
          pty: true,
          command: process.execPath,
          args: [
            '-e',
            'console.log("IS_TTY=" + Boolean(process.stdout.isTTY)); process.stdin.setEncoding("utf8"); process.stdin.once("data", (d) => { console.log("ECHO=" + d.trim()); process.exit(7); });',
          ],
          onAfterExit: async () => {
            await new Promise((r) => setTimeout(r, 20));
            order.push('afterExit');
          },
        },
        {
          onOutput: (_tid, _sid, data) => {
            output += data;
            if (output.includes('IS_TTY=')) {
              manager.write('pty-1', 'hello-pty\n');
            }
          },
          onExit: (_tid, _sid, code, signal) => {
            order.push('onExit');
            resolve({ code, signal });
          },
        },
      );
    });

    const exited = await exitPromise;
    expect(exited.code).toBe(7);
    expect(output).toContain(process.platform === 'win32' ? 'IS_TTY=false' : 'IS_TTY=true');
    expect(output).toContain('ECHO=hello-pty');
    expect(order).toEqual(['afterExit', 'onExit']);
  });

  it('falls back gracefully to direct spawn when python3 is unavailable in PATH', async () => {
    let output = '';
    const exitPromise = new Promise<number | null>((resolve) => {
      void manager.open(
        {
          terminalId: 'pty-fallback-1',
          sessionId: 'sess-pty-fb',
          cwd: rootDir,
          pty: true,
          command: process.execPath,
          args: ['-e', 'console.log("FALLBACK_OK"); process.exit(0);'],
          env: {
            PATH: '',
            HOME: process.env.HOME ?? rootDir,
          },
        },
        {
          onOutput: (_tid, _sid, data) => {
            output += data;
          },
          onExit: (_tid, _sid, code) => {
            resolve(code);
          },
        },
      );
    });

    const code = await exitPromise;
    expect(code).toBe(0);
    expect(output).toContain('FALLBACK_OK');
  });

  it('resizes an active POSIX PTY via fd 3 and delivers SIGWINCH with updated dimensions', async () => {
    if (process.platform === 'win32') return;
    let output = '';
    let resized = false;

    const exitPromise = new Promise<number | null>((resolve) => {
      void manager.open(
        {
          terminalId: 'pty-resize-1',
          sessionId: 'sess-resize',
          cwd: rootDir,
          cols: 80,
          rows: 24,
          pty: true,
          command: process.execPath,
          args: [
            '-e',
            'console.log("INIT=" + process.stdout.columns + "x" + process.stdout.rows); process.stdout.on("resize", () => { console.log("RESIZED=" + process.stdout.columns + "x" + process.stdout.rows); process.exit(0); }); setTimeout(() => process.exit(2), 4000);',
          ],
        },
        {
          onOutput: (_tid, _sid, data) => {
            output += data;
            if (!resized && output.includes('INIT=80x24')) {
              resized = true;
              expect(manager.resize('pty-resize-1', 132, 42)).toBe(true);
            }
          },
          onExit: (_tid, _sid, code) => resolve(code),
        },
      );
    });

    const code = await exitPromise;
    expect(code).toBe(0);
    expect(output).toContain('INIT=80x24');
    expect(output).toContain('RESIZED=132x42');
  });

  it('normalizes empty or dumb TERM to xterm-256color', async () => {
    const runWithTerm = (termValue: string) =>
      new Promise<string>((resolve) => {
        let output = '';
        void manager.open(
          {
            terminalId: `term-${termValue || 'empty'}`,
            sessionId: 'sess-term',
            cwd: rootDir,
            command: process.execPath,
            args: ['-e', 'console.log("TERM=" + process.env.TERM);'],
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME ?? rootDir,
              TERM: termValue,
            },
          },
          {
            onOutput: (_tid, _sid, data) => {
              output += data;
            },
            onExit: () => resolve(output),
          },
        );
      });

    expect(await runWithTerm('')).toContain('TERM=xterm-256color');
    expect(await runWithTerm('dumb')).toContain('TERM=xterm-256color');
    expect(await runWithTerm('xterm-kitty')).toContain('TERM=xterm-kitty');
  });

  it('swallows EPIPE when stdin/resize writes race an unexpected child death', async () => {
    if (process.platform === 'win32') return;

    const exitPromise = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      void manager.open(
        {
          terminalId: 'epipe-1',
          sessionId: 'sess-epipe',
          cwd: rootDir,
          pty: true,
          command: process.execPath,
          args: ['-e', 'setTimeout(() => process.exit(0), 5000);'],
        },
        {
          onOutput: () => undefined,
          onExit: (_tid, _sid, code, signal) => resolve({ code, signal }),
        },
      );
    });

    // Let the PTY bridge start, then SIGKILL it out from under the manager.
    await new Promise((r) => setTimeout(r, 300));
    const [bridgePid] = manager.getChildPids();
    expect(bridgePid).toBeGreaterThan(0);
    process.kill(bridgePid, 'SIGKILL');

    // Write immediately — synchronously after the kill, before the manager
    // processes the child's exit — so the stdin/resize pipe writes race the
    // dead peer. Without an 'error' listener on those pipes the resulting
    // EPIPE surfaces as an uncaught exception that crashes the worker (this
    // is what killed the CI runner suite via TerminalManager.write).
    expect(manager.write('epipe-1', 'x\n')).toBe(true);
    expect(manager.resize('epipe-1', 100, 40)).toBe(true);
    for (let i = 0; i < 10; i++) {
      manager.write('epipe-1', 'retry\n');
      manager.resize('epipe-1', 120, 40);
    }

    const { signal } = await exitPromise;
    expect(signal).toBe('SIGKILL');
    expect(manager.has('epipe-1')).toBe(false);
  });

  it('defaults COLORTERM to truecolor and allows bypassAllowedRoot for isolated login cwds', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'am-outside-'));
    try {
      await expect(
        manager.open(
          {
            terminalId: 'outside-blocked',
            sessionId: 'sess-outside',
            cwd: outsideDir,
            command: process.execPath,
            args: ['-e', 'process.exit(0)'],
          },
          { onOutput: () => undefined, onExit: () => undefined },
        ),
      ).rejects.toThrow(/outside allowed workspace root/);

      const output = await new Promise<string>((resolve) => {
        let buf = '';
        void manager.open(
          {
            terminalId: 'outside-allowed',
            sessionId: 'sess-outside',
            cwd: outsideDir,
            bypassAllowedRoot: true,
            command: process.execPath,
            args: ['-e', 'console.log("COLORTERM=" + process.env.COLORTERM);'],
            env: {
              PATH: process.env.PATH,
              HOME: process.env.HOME ?? rootDir,
            },
          },
          {
            onOutput: (_tid, _sid, data) => {
              buf += data;
            },
            onExit: () => resolve(buf),
          },
        );
      });
      expect(output).toContain('COLORTERM=truecolor');
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });
});
