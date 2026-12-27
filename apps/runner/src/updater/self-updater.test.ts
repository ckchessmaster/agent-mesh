import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildStagedBinaryPath,
  cleanupStaleUpdateArtifacts,
  clearLastUpdateResult,
  downloadAndVerifyBinary,
  isAllowedUpdateUrl,
  isStagedUpdateBinaryPath,
  isStandaloneRunnerBinary,
  parseApplyUpdateArgs,
  readLastUpdateResult,
  resolveLastUpdateResultPath,
  runApplyUpdateHelper,
  waitForHelperSpawn,
  writeLastUpdateResult,
} from './self-updater.js';
import { RunnerLastUpdateResultSchema } from '@agentmesh/shared';

describe('runner self-updater', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  });

  async function makeTempDir() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-updater-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('validates allowed HTTPS update URLs and standalone binary detection', () => {
    expect(
      isAllowedUpdateUrl(
        'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe',
      ),
    ).toBe(true);
    expect(
      isAllowedUpdateUrl(
        'https://objects.githubusercontent.com/github-production-release-asset/123',
      ),
    ).toBe(true);
    expect(
      isAllowedUpdateUrl(
        'https://github-releases.githubusercontent.com/12345/agentmesh-runner-win32-x64.exe',
      ),
    ).toBe(true);
    expect(buildStagedBinaryPath('C:\\Runner\\agentmesh-runner-win32-x64.exe')).toBe(
      'C:\\Runner\\.update\\agentmesh-runner-win32-x64.new.exe',
    );
    expect(buildStagedBinaryPath('/usr/local/bin/agentmesh-runner')).toBe(
      '/usr/local/bin/.update/agentmesh-runner.new',
    );
    expect(isAllowedUpdateUrl('http://github.com/foo/bar.exe')).toBe(false);
    expect(isAllowedUpdateUrl('https://evil.example.com/bar.exe')).toBe(false);
    expect(
      isAllowedUpdateUrl('https://mirror.local/bar.exe', ['mirror.local']),
    ).toBe(true);

    expect(isStandaloneRunnerBinary({ standaloneBinary: true })).toBe(true);
    expect(isStandaloneRunnerBinary({ isSea: true })).toBe(true);
    expect(isStandaloneRunnerBinary({ argv1: '/$bunfs/root/runner.exe' })).toBe(true);
    expect(
      isStandaloneRunnerBinary({
        standaloneBinary: false,
        isSea: false,
        argv1: 'C:\\repo\\apps\\runner\\src\\index.ts',
      }),
    ).toBe(false);
  });

  it('downloads and verifies SHA-256, and deletes staged file on hash mismatch', async () => {
    const dir = await makeTempDir();
    const payload = Buffer.from('binary-payload-v3.6.4');
    const sha = createHash('sha256').update(payload).digest('hex');

    const progressUpdates: number[] = [];
    const stagedOk = path.join(dir, 'runner.exe.new');
    await downloadAndVerifyBinary({
      url: 'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/runner.exe',
      expectedSha256: sha,
      stagedPath: stagedOk,
      fetchImpl: async () =>
        new Response(payload, {
          status: 200,
          headers: { 'content-length': String(payload.length) },
        }),
      onProgress: (pct) => progressUpdates.push(pct),
    });

    const written = await fs.readFile(stagedOk);
    expect(written.equals(payload)).toBe(true);
    expect(progressUpdates.at(-1)).toBe(100);

    // Tampered hash -> rejects and removes staged file
    const stagedBad = path.join(dir, 'runner-bad.exe.new');
    await expect(
      downloadAndVerifyBinary({
        url: 'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/runner.exe',
        expectedSha256: '0'.repeat(64),
        stagedPath: stagedBad,
        fetchImpl: async () => new Response(payload, { status: 200 }),
      }),
    ).rejects.toThrow(/SHA-256 verification failed/);
    await expect(fs.stat(stagedBad)).rejects.toThrow();
  });

  it('parses --apply-update args, swaps binary -> .bak, and keeps healthy new runner', async () => {
    const dir = await makeTempDir();
    const targetPath = path.join(dir, 'agentmesh-runner.exe');
    const backupPath = path.join(dir, 'agentmesh-runner.exe.bak');
    const stagedPath = path.join(dir, 'agentmesh-runner.exe.new');

    await fs.writeFile(targetPath, 'old-v3.6.3');
    await fs.writeFile(stagedPath, 'new-v3.6.4');

    const parsed = parseApplyUpdateArgs([
      '--apply-update',
      '--parent-pid',
      '4242',
      '--target',
      targetPath,
      '--backup',
      backupPath,
      '--health-ms',
      '50',
      '--background',
    ]);
    expect(parsed.parentPid).toBe(4242);
    expect(parsed.healthMs).toBe(50);
    expect(parsed.background).toBe(true);

    let pollCount = 0;
    const spawnSpy = vi.fn(() => {
      const child = new EventEmitter() as unknown as ChildProcess;
      child.unref = vi.fn();
      return child;
    });

    const exitCode = await runApplyUpdateHelper(
      [
        '--apply-update',
        '--parent-pid',
        '4242',
        '--target',
        targetPath,
        '--backup',
        backupPath,
        '--health-ms',
        '30',
        '--background',
      ],
      {
        selfExecPath: stagedPath,
        isPidAlive: () => {
          pollCount += 1;
          return pollCount < 2;
        },
        sleep: async () => {},
        spawnImpl: spawnSpy as unknown as typeof import('node:child_process').spawn,
      },
    );

    expect(exitCode).toBe(0);
    expect(await fs.readFile(targetPath, 'utf8')).toBe('new-v3.6.4');
    expect(await fs.readFile(backupPath, 'utf8')).toBe('old-v3.6.3');
    expect(spawnSpy).toHaveBeenCalledTimes(1);
    expect(spawnSpy).toHaveBeenCalledWith(
      targetPath,
      ['--background'],
      expect.objectContaining({ detached: true }),
    );
  });

  it('rolls back to .bak and relaunches old runner if new binary crashes during health window', async () => {
    const dir = await makeTempDir();
    const targetPath = path.join(dir, 'agentmesh-runner.exe');
    const backupPath = path.join(dir, 'agentmesh-runner.exe.bak');
    const stagedPath = path.join(dir, 'agentmesh-runner.exe.new');

    await fs.writeFile(targetPath, 'old-v3.6.3');
    await fs.writeFile(stagedPath, 'broken-v3.6.4');

    let spawnCount = 0;
    const spawnSpy = vi.fn(() => {
      spawnCount += 1;
      const child = new EventEmitter() as unknown as ChildProcess;
      child.unref = vi.fn();
      if (spawnCount === 1) {
        setTimeout(() => {
          child.emit('exit', 1, null);
        }, 10);
      }
      return child;
    });

    const exitCode = await runApplyUpdateHelper(
      [
        '--apply-update',
        '--parent-pid',
        '4242',
        '--target',
        targetPath,
        '--backup',
        backupPath,
        '--health-ms',
        '200',
      ],
      {
        selfExecPath: stagedPath,
        isPidAlive: () => false,
        sleep: async () => {},
        spawnImpl: spawnSpy as unknown as typeof import('node:child_process').spawn,
      },
    );

    expect(exitCode).toBe(1);
    expect(await fs.readFile(targetPath, 'utf8')).toBe('old-v3.6.3');
    expect(spawnSpy).toHaveBeenCalledTimes(2);
  });

  it('cleans up stale .new.exe, .new, and .update.tmp artifacts on startup with EBUSY retries', async () => {
    const dir = await makeTempDir();
    const envStaged = path.join(dir, 'custom.staged.new.exe');
    const exeNew = path.join(dir, 'agentmesh-runner-win32-x64.new.exe');
    const legacyExeNew = path.join(dir, 'agentmesh-runner-win32-x64.exe.new');
    const tmpFile = path.join(dir, 'foo.update.tmp');
    const keepExe = path.join(dir, 'agentmesh-runner-win32-x64.exe');

    await fs.writeFile(envStaged, 'x');
    await fs.writeFile(exeNew, 'y');
    await fs.writeFile(legacyExeNew, 'y2');
    await fs.writeFile(tmpFile, 'z');
    await fs.writeFile(keepExe, 'keep');

    const ebusyCounts = new Map<string, number>();
    const sleepCalls: number[] = [];
    await cleanupStaleUpdateArtifacts(dir, envStaged, {
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      initialDelayMs: 0,
      maxRetries: 4,
      retryDelayMs: 10,
      unlinkImpl: async (target) => {
        const count = (ebusyCounts.get(target) ?? 0) + 1;
        ebusyCounts.set(target, count);
        if (target === exeNew && count <= 2) {
          const err = new Error('EBUSY') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        await fs.unlink(target);
      },
    });

    await expect(fs.stat(envStaged)).rejects.toThrow();
    await expect(fs.stat(exeNew)).rejects.toThrow();
    await expect(fs.stat(legacyExeNew)).rejects.toThrow();
    await expect(fs.stat(tmpFile)).rejects.toThrow();
    expect(await fs.readFile(keepExe, 'utf8')).toBe('keep');
    expect(sleepCalls).toEqual([10, 10]);
  });

  it('detects staged update binary paths in both .update/ and legacy root locations', () => {
    expect(isStagedUpdateBinaryPath('C:\\Runner\\.update\\agentmesh-runner-win32-x64.new.exe')).toBe(true);
    expect(isStagedUpdateBinaryPath('C:\\Runner\\agentmesh-runner-win32-x64.new.exe')).toBe(true);
    expect(isStagedUpdateBinaryPath('C:\\Runner\\agentmesh-runner-win32-x64.exe.new')).toBe(true);
    expect(isStagedUpdateBinaryPath('/usr/local/bin/.update/agentmesh-runner.new')).toBe(true);
    expect(isStagedUpdateBinaryPath('/usr/local/bin/agentmesh-runner-linux-x64.new')).toBe(true);
    expect(isStagedUpdateBinaryPath('C:\\Runner\\agentmesh-runner-win32-x64.exe')).toBe(false);
    expect(isStagedUpdateBinaryPath('/usr/local/bin/agentmesh-runner')).toBe(false);
  });

  it('waits for helper spawn and rejects on error or early exit', async () => {
    const okChild = new EventEmitter() as unknown as ChildProcess;
    const okPromise = waitForHelperSpawn(okChild, 1_000);
    okChild.emit('spawn');
    await expect(okPromise).resolves.toBeUndefined();

    const errChild = new EventEmitter() as unknown as ChildProcess;
    const errPromise = waitForHelperSpawn(errChild, 1_000);
    errChild.emit('error', new Error('EACCES'));
    await expect(errPromise).rejects.toThrow('EACCES');

    const exitChild = new EventEmitter() as unknown as ChildProcess;
    const exitPromise = waitForHelperSpawn(exitChild, 1_000);
    exitChild.emit('exit', 1, null);
    await expect(exitPromise).rejects.toThrow(/exited before spawn/);

    await expect(waitForHelperSpawn({} as ChildProcess, 100)).resolves.toBeUndefined();
  });

  it('persists, reads, and clears last-update-result.json', async () => {
    const dir = await makeTempDir();
    expect(await readLastUpdateResult(dir)).toBeNull();

    const record = {
      status: 'rolled_back' as const,
      targetVersion: '0.2.0',
      message: 'New runner exited early',
      timestamp: new Date().toISOString(),
    };
    await writeLastUpdateResult(dir, record);
    expect(await readLastUpdateResult(dir)).toEqual(record);

    await clearLastUpdateResult(dir);
    expect(await readLastUpdateResult(dir)).toBeNull();
  });

  it('ignores malformed last-update-result.json fields instead of breaking runner_hello validation', async () => {
    const dir = await makeTempDir();
    const filePath = resolveLastUpdateResultPath(dir);

    const write = async (value: unknown): Promise<void> => {
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, JSON.stringify(value), 'utf8');
    };

    // Malformed timestamp (fails z.string().datetime()) must be ignored, not
    // propagated into runner_hello where the server would reject the whole message.
    await write({
      status: 'failed',
      message: 'copy failed',
      timestamp: 'not-a-datetime',
    });
    expect(await readLastUpdateResult(dir)).toBeNull();

    // Unknown status value is ignored.
    await write({
      status: 'mystery',
      message: 'copy failed',
      timestamp: new Date().toISOString(),
    });
    expect(await readLastUpdateResult(dir)).toBeNull();

    // Empty message is ignored.
    await write({
      status: 'failed',
      message: '   ',
      timestamp: new Date().toISOString(),
    });
    expect(await readLastUpdateResult(dir)).toBeNull();

    // Non-object JSON is ignored.
    await write(['failed']);
    expect(await readLastUpdateResult(dir)).toBeNull();

    // A valid record with an untrimmed targetVersion is still returned, and
    // always satisfies the shared schema (so runner_hello validation passes).
    await write({
      status: 'failed',
      targetVersion: ' 1.2.3 ',
      message: 'x'.repeat(1500),
      timestamp: new Date().toISOString(),
    });
    const result = await readLastUpdateResult(dir);
    expect(result).not.toBeNull();
    expect(result?.targetVersion).toBe('1.2.3');
    expect(result?.message.length).toBe(1000);
    expect(RunnerLastUpdateResultSchema.safeParse(result).success).toBe(true);
  });
});
