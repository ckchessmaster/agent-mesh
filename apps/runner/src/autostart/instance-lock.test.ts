import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { acquireInstanceLock, RUNNER_LOCK_FILENAME } from './instance-lock.js';

describe('acquireInstanceLock', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentmesh-lock-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('acquires and releases lock file cleanly', () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, RUNNER_LOCK_FILENAME);

    const result = acquireInstanceLock({
      lockPath,
      runnerId: 'win-pc-1',
      execPath: 'C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.exe',
      pid: 1234,
      isPidAlive: () => true,
    });

    expect(result.acquired).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(true);
    const content = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as {
      pid: number;
      runnerId: string;
    };
    expect(content.pid).toBe(1234);
    expect(content.runnerId).toBe('win-pc-1');

    if (result.acquired) {
      result.release();
    }
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('rejects duplicate acquisition when another live PID holds the lock', () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, RUNNER_LOCK_FILENAME);

    const first = acquireInstanceLock({
      lockPath,
      runnerId: 'win-pc-1',
      pid: 1111,
      isPidAlive: (pid) => pid === 1111,
    });
    expect(first.acquired).toBe(true);

    const second = acquireInstanceLock({
      lockPath,
      runnerId: 'win-pc-1',
      pid: 2222,
      isPidAlive: (pid) => pid === 1111,
    });
    expect(second.acquired).toBe(false);
    if (!second.acquired) {
      expect(second.existing.pid).toBe(1111);
      expect(second.existing.runnerId).toBe('win-pc-1');
    }

    if (first.acquired) {
      first.release();
    }
  });

  it('recovers from stale or corrupt lock files', () => {
    const dir = makeTempDir();
    const lockPath = path.join(dir, RUNNER_LOCK_FILENAME);

    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, runnerId: 'old', startedAt: '', execPath: '' }),
    );
    const recoveredStale = acquireInstanceLock({
      lockPath,
      runnerId: 'win-pc-2',
      pid: 3333,
      isPidAlive: () => false,
    });
    expect(recoveredStale.acquired).toBe(true);
    if (recoveredStale.acquired) {
      recoveredStale.release();
    }

    fs.writeFileSync(lockPath, '{corrupt json');
    const recoveredCorrupt = acquireInstanceLock({
      lockPath,
      runnerId: 'win-pc-2',
      pid: 4444,
      isPidAlive: () => true,
    });
    expect(recoveredCorrupt.acquired).toBe(true);
    if (recoveredCorrupt.acquired) {
      recoveredCorrupt.release();
    }
  });
});
