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
    });
    await manager.ensureSession('sess-h');
    expect(spawnCalls[0]!.command).toBe('/opt/pw/run-mcp');
    expect(spawnCalls[0]!.args).toEqual(['--x', '--user-data-dir', '/state/browser-profiles/sess-h', '--headless']);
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