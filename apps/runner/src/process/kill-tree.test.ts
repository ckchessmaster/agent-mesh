import { describe, expect, it } from 'vitest';
import {
  isProcessAlive,
  isProcessGroupAlive,
  killProcessTree,
  spawnInProcessGroup,
} from './kill-tree.js';

function waitForFirstLine(stream: NodeJS.ReadableStream, timeoutMs = 5_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for child stdout line'));
    }, timeoutMs);

    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const idx = buffer.indexOf('\n');
      if (idx !== -1) {
        cleanup();
        resolve(buffer.slice(0, idx).trim());
      }
    };

    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
    };

    stream.on('data', onData);
  });
}

describe('killProcessTree', () => {
  it('terminates a spawned parent and its grandchild process cleanly', async () => {
    const child = spawnInProcessGroup(
      '/bin/bash',
      ['-c', 'sleep 60 & echo $!; wait'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const parentPid = child.pid!;
    expect(parentPid).toBeGreaterThan(0);

    const grandchildPidStr = await waitForFirstLine(child.stdout!);
    const grandchildPid = Number.parseInt(grandchildPidStr, 10);
    expect(grandchildPid).toBeGreaterThan(0);

    expect(isProcessAlive(parentPid)).toBe(true);
    expect(isProcessAlive(grandchildPid)).toBe(true);

    const result = await killProcessTree(child, { graceMs: 1_000, pollIntervalMs: 25 });
    expect(result.alreadyExited).toBe(false);
    expect(result.killed).toBe(true);

    // Wait for child close event so kernel reaps zombie leader
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once('close', () => resolve());
      }
    });

    expect(isProcessAlive(parentPid)).toBe(false);
    expect(isProcessAlive(grandchildPid)).toBe(false);
  });

  it('escalates to SIGKILL when process group ignores SIGTERM', async () => {
    const child = spawnInProcessGroup(
      '/bin/bash',
      ['-c', 'trap "" TERM; (trap "" TERM; sleep 60) & echo $!; wait'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    const parentPid = child.pid!;
    const grandchildPid = Number.parseInt(await waitForFirstLine(child.stdout!), 10);
    expect(isProcessAlive(parentPid)).toBe(true);
    expect(isProcessAlive(grandchildPid)).toBe(true);

    const result = await killProcessTree(child, {
      graceMs: 200,
      pollIntervalMs: 25,
      killWaitMs: 1_500,
    });

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
      } else {
        child.once('close', () => resolve());
      }
    });

    expect(result.escalatedToSigkill).toBe(true);
    expect(result.killed).toBe(true);
    expect(isProcessAlive(parentPid)).toBe(false);
    expect(isProcessAlive(grandchildPid)).toBe(false);
  });

  it('reports a terminated but unreaped (zombie) descendant as not alive', async () => {
    // Orphan a short-lived grandchild so it outlives its parent. Containers whose PID 1 does
    // not reap orphans keep it as a zombie, where `process.kill(pid, 0)` still succeeds.
    const child = spawnInProcessGroup('/bin/bash', ['-c', 'sleep 0.2 & echo $!; exit 0'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parentPid = child.pid!;
    const grandchildPid = Number.parseInt(await waitForFirstLine(child.stdout!), 10);
    expect(grandchildPid).toBeGreaterThan(0);

    await new Promise<void>((resolve) => child.once('close', () => resolve()));
    // Long past the grandchild's exit, whether it has been reaped or not.
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(isProcessAlive(grandchildPid)).toBe(false);
    expect(isProcessGroupAlive(parentPid)).toBe(false);
  });

  it('returns alreadyExited cleanly when process already finished', async () => {
    const child = spawnInProcessGroup('/bin/bash', ['-c', 'exit 0'], {
      stdio: 'ignore',
    });
    await new Promise<void>((resolve) => child.once('close', () => resolve()));

    const result = await killProcessTree(child, { graceMs: 200 });
    expect(result.alreadyExited).toBe(true);
    expect(result.killed).toBe(false);
  });
});
