import fs from 'node:fs/promises';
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
});
