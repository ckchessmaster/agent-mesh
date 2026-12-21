import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PlaywrightSessionManager,
  type PlaywrightSessionManagerOptions,
} from './playwright-session-manager.js';

interface FakeChild extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stdout: PassThrough;
  stderr: PassThrough;
  kill: (signal?: NodeJS.Signals) => boolean;
}

function makeFakeChild(pid = 4242): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => true);
  return child;
}

interface SpawnCall {
  command: string;
  args: string[];
}

function makeManager(
  options: Partial<PlaywrightSessionManagerOptions> & { stateRoot?: string } = {},
) {
  const children: FakeChild[] = [];
  const spawnCalls: SpawnCall[] = [];
  const killCalls: FakeChild[] = [];

  const spawnImpl = vi.fn(
    ((command: string, args: readonly string[]) => {
      spawnCalls.push({ command, args: [...args] });
      const child = makeFakeChild(5000 + children.length);
      children.push(child);
      return child as unknown as ChildProcess;
    }) as unknown as PlaywrightSessionManagerOptions['spawnImpl'],
  );
  const killImpl = vi.fn(
    (async (target: ChildProcess | number) => {
      if (typeof target !== 'number') killCalls.push(target as unknown as FakeChild);
      return { killed: true, escalatedToSigkill: false, alreadyExited: false };
    }) as unknown as PlaywrightSessionManagerOptions['killImpl'],
  );

  const manager = new PlaywrightSessionManager({
    stateRoot: options.stateRoot ?? '/state',
    spawnImpl,
    killImpl,
    probeImpl: async () => true,
    ...options,
  });

  return { manager, children, spawnCalls, killCalls, spawnImpl, killImpl };
}

describe('PlaywrightSessionManager', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('spawns one persistent server per session and reuses it across turns', async () => {
    const { manager, spawnCalls } = makeManager();
    const first = await manager.ensureSession('sess-1');
    expect(first.reused).toBe(false);
    expect(first.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.args).toContain('--user-data-dir');
    expect(spawnCalls[0]!.args.join(' ')).toContain('browser-profiles/sess-1');

    const second = await manager.ensureSession('sess-1');
    expect(second.reused).toBe(true);
    expect(second.url).toBe(first.url);
    expect(spawnCalls).toHaveLength(1);

    const other = await manager.ensureSession('sess-2');
    expect(other.reused).toBe(false);
    expect(other.url).not.toBe(first.url);
    expect(spawnCalls).toHaveLength(2);
    expect(manager.listSessions()).toHaveLength(2);
  });

  it('passes --headless and a custom MCP command through to the launch spec', async () => {
    const { manager, spawnCalls } = makeManager({
      headless: true,
      playwrightMcpCommand: '/opt/pw/run-mcp --x',
      allocatePortImpl: async () => 4321,
    });
    await manager.ensureSession('sess-h');
    expect(spawnCalls[0]!.command).toBe('/opt/pw/run-mcp');
    expect(spawnCalls[0]!.args).toEqual([
      '--x',
      '--user-data-dir',
      '/state/browser-profiles/sess-h',
      '--host',
      '127.0.0.1',
      '--port',
      '4321',
      '--headless',
    ]);
  });

  it('launches @playwright/mcp in HTTP mode bound to the allocated loopback port', async () => {
    // Regression: without --port/--host, @playwright/mcp runs as a stdio
    // subprocess, never binds the allocated port, and readiness always fails.
    const { manager, spawnCalls } = makeManager({ allocatePortImpl: async () => 43210 });
    const first = await manager.ensureSession('sess-port');
    expect(first.url).toBe('http://127.0.0.1:43210/mcp');
    const args = spawnCalls[0]!.args;
    expect(args).toContain('--port');
    expect(args[args.indexOf('--port') + 1]).toBe('43210');
    expect(args).toContain('--host');
    expect(args[args.indexOf('--host') + 1]).toBe('127.0.0.1');
  });

  it('always passes the allocated port to the launch spec (URL and args agree)', async () => {
    const { manager, spawnCalls } = makeManager();
    const first = await manager.ensureSession('sess-port-agree');
    const args = spawnCalls[0]!.args;
    expect(args).toContain('--port');
    const portArg = args[args.indexOf('--port') + 1];
    expect(first.url).toBe(`http://127.0.0.1:${portArg}/mcp`);
  });

  it('respawns cleanly when the persistent server crashes between turns', async () => {
    const { manager, children, spawnCalls } = makeManager();
    await manager.ensureSession('sess-crash');
    const deadChild = children[0]!;

    // Simulate a crash: process exits unexpectedly.
    deadChild.exitCode = 1;
    deadChild.stderr.write('browser target crashed\n');
    deadChild.emit('exit', 1, null);
    expect(manager.listSessions()).toHaveLength(0);

    const respawned = await manager.ensureSession('sess-crash');
    expect(respawned.reused).toBe(false);
    expect(spawnCalls).toHaveLength(2);
    expect(manager.listSessions()).toHaveLength(1);
  });

  it('closeSession kills the process tree and drops the session', async () => {
    const { manager, children, killCalls } = makeManager();
    await manager.ensureSession('sess-close');
    await manager.closeSession('sess-close');
    expect(killCalls).toHaveLength(1);
    expect(killCalls[0]).toBe(children[0]);
    expect(manager.listSessions()).toHaveLength(0);

    // Idempotent: closing an unknown session is a no-op.
    await expect(manager.closeSession('sess-close')).resolves.toBeUndefined();
    await expect(manager.closeSession('never-existed')).resolves.toBeUndefined();
  });

  it('concurrent closeSession calls kill the process tree exactly once', async () => {
    const { manager, children, killCalls } = makeManager();
    await manager.ensureSession('sess-dup-close');
    await Promise.all([
      manager.closeSession('sess-dup-close'),
      manager.closeSession('sess-dup-close'),
    ]);
    expect(killCalls).toHaveLength(1);
    expect(killCalls[0]).toBe(children[0]);
    expect(manager.listSessions()).toHaveLength(0);
  });

  it('closeSession during an in-flight spawn tears the browser down once it registers', async () => {
    let releaseProbe = false;
    const { manager, children, killCalls } = makeManager({
      readyTimeoutMs: 30_000,
      probeImpl: async () => releaseProbe,
    });
    const ensure = manager.ensureSession('sess-close-race');
    await vi.waitFor(() => {
      expect(children).toHaveLength(1);
    });
    // Close arrives before the server became ready: nothing to kill yet, but
    // the request must be honored as soon as the entry registers.
    await manager.closeSession('sess-close-race');
    expect(killCalls).toHaveLength(0);
    expect(manager.listSessions()).toHaveLength(0);

    releaseProbe = true;
    const result = await ensure;
    expect(result.reused).toBe(false);
    // spawnSession awaits the teardown before resolving, so the kill has landed.
    expect(killCalls).toHaveLength(1);
    expect(killCalls[0]).toBe(children[0]);
    expect(manager.listSessions()).toHaveLength(0);
  });

  it('disposeAll tears down a browser whose spawn is still in flight', async () => {
    let releaseProbe = false;
    const { manager, children, killCalls } = makeManager({
      readyTimeoutMs: 30_000,
      probeImpl: async () => releaseProbe,
    });
    const ensure = manager.ensureSession('sess-dispose-race');
    await vi.waitFor(() => {
      expect(children).toHaveLength(1);
    });
    const disposed = manager.disposeAll();
    releaseProbe = true;
    await disposed;
    await ensure;
    expect(killCalls).toHaveLength(1);
    expect(manager.listSessions()).toHaveLength(0);
  });

  it('disposeAll tears down every live session', async () => {
    const { manager, killCalls } = makeManager();
    await manager.ensureSession('sess-a');
    await manager.ensureSession('sess-b');
    await manager.disposeAll();
    expect(killCalls).toHaveLength(2);
    expect(manager.listSessions()).toHaveLength(0);
  });

  it('reclaims a session after the idle timeout', async () => {
    vi.useFakeTimers();
    const { manager, killCalls } = makeManager({ idleTimeoutMs: 1_000 });
    await manager.ensureSession('sess-idle');
    expect(manager.listSessions()).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(killCalls).toHaveLength(1);
    expect(manager.listSessions()).toHaveLength(0);
  });

  it('touch() defers the idle timeout', async () => {
    vi.useFakeTimers();
    const { manager, killCalls } = makeManager({ idleTimeoutMs: 1_000 });
    await manager.ensureSession('sess-touch');
    await vi.advanceTimersByTimeAsync(800);
    manager.touch('sess-touch');
    await vi.advanceTimersByTimeAsync(800);
    expect(killCalls).toHaveLength(0);
    expect(manager.listSessions()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(killCalls).toHaveLength(1);
  });

  it('fails and kills the process when readiness never arrives', async () => {
    const { manager, children, killCalls } = makeManager({
      probeImpl: async () => false,
      readyTimeoutMs: 10,
    });
    await expect(manager.ensureSession('sess-dead')).rejects.toThrow(/failed to become ready/i);
    expect(children).toHaveLength(1);
    expect(killCalls).toHaveLength(1);
    expect(manager.listSessions()).toHaveLength(0);
  });

  it('fails fast when the process exits during startup readiness', async () => {
    const { manager, children, killCalls } = makeManager({
      probeImpl: async () => false,
      readyTimeoutMs: 30_000,
    });
    const ensure = manager.ensureSession('sess-exit-startup');
    await vi.waitFor(() => {
      expect(children).toHaveLength(1);
    });
    children[0]!.exitCode = 2;
    children[0]!.emit('exit', 2, null);
    await expect(ensure).rejects.toThrow(/exited during startup/i);
    expect(killCalls).toHaveLength(1);
    expect(manager.listSessions()).toHaveLength(0);
  });
});