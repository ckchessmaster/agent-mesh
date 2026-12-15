import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { StrataInstallJobStatus } from '@agentmesh/shared';
import { PolyStrataBootstrap } from './polystrata-bootstrap.js';
import {
  PolyStrataInstaller,
  applySetupJsonlLine,
  isSubpathStrictlyInside,
} from './polystrata-installer.js';

describe('PolyStrataInstaller', () => {
  it('applies setup.py JSONL progress events accurately', () => {
    const base: StrataInstallJobStatus = {
      jobId: 'job-1',
      kind: 'install_model',
      state: 'running',
      family: 'qwen36',
      model: 'qwen3.6-35b',
      startedAt: '2026-12-15T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z',
    };

    const step = applySetupJsonlLine(
      base,
      JSON.stringify({ schema_version: 1, type: 'step', step: 'download', title: 'Downloading weights' }),
      '2026-12-15T00:00:01.000Z',
    );
    expect(step.immediate).toBe(true);
    expect(step.updated.step).toBe('download');
    expect(step.updated.stepTitle).toBe('Downloading weights');

    const prog = applySetupJsonlLine(
      step.updated,
      JSON.stringify({ type: 'progress', label: 'model.gguf', done_bytes: 512, total_bytes: 1024 }),
      '2026-12-15T00:00:02.000Z',
    );
    expect(prog.immediate).toBe(false);
    expect(prog.updated.progressLabel).toBe('model.gguf');
    expect(prog.updated.doneBytes).toBe(512);
    expect(prog.updated.totalBytes).toBe(1024);

    const err = applySetupJsonlLine(
      prog.updated,
      JSON.stringify({ type: 'error', error: 'Disk full', hint: 'Choose E:\\AI' }),
      '2026-12-15T00:00:03.000Z',
    );
    expect(err.immediate).toBe(true);
    expect(err.updated.error).toBe('Disk full');
    expect(err.updated.hint).toBe('Choose E:\\AI');

    const done = applySetupJsonlLine(
      prog.updated,
      JSON.stringify({ type: 'done', exit_code: 0 }),
      '2026-12-15T00:00:04.000Z',
    );
    expect(done.immediate).toBe(true);
    expect(done.updated.state).toBe('completed');
  });

  it('guards subpath containment against traversal and root deletion', () => {
    expect(isSubpathStrictlyInside('/data/models', '/data/models/qwen36', 'linux')).toBe(true);
    expect(isSubpathStrictlyInside('/data/models', '/data/models', 'linux')).toBe(false);
    expect(isSubpathStrictlyInside('/data/models', '/data/models/../etc', 'linux')).toBe(false);
    expect(isSubpathStrictlyInside('E:\\AI\\PolyStrata-data\\models', 'E:\\AI\\PolyStrata-data\\models\\qwen36', 'win32')).toBe(true);
    expect(isSubpathStrictlyInside('E:\\AI\\PolyStrata-data\\models', 'C:\\Windows\\System32', 'win32')).toBe(false);
  });

  it('streams JSONL install progress and supports cancellation', async () => {
    const files = new Set<string>([
      '/state/polystrata/terminal/setup.py',
      '/state/polystrata/terminal/serve/server.py',
      '/state/polystrata/terminal/.venv/bin/python',
    ]);
    const bootstrap = new PolyStrataBootstrap({
      polystrataDir: '/state/polystrata',
      repoUrl: 'https://github.com/simplexai-labs/PolyStrata.git',
      repoRef: 'main',
      platform: 'linux',
      fileExistsImpl: async (p) => files.has(p),
    });

    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      stdout: PassThrough;
      stderr: PassThrough;
      kill: () => void;
    };
    child.pid = 9991;
    child.stdout = stdout;
    child.stderr = stderr;
    child.kill = () => undefined;

    const killTreeImpl = vi.fn(async () => {
      child.emit('close', 1);
      return { killed: true, escalatedToSigkill: false, alreadyExited: false };
    });

    const installer = new PolyStrataInstaller({
      bootstrap,
      polystrataDir: '/state/polystrata',
      stateRoot: '/state',
      defaultDataDir: '/state/polystrata-data',
      platform: 'linux',
      fileExistsImpl: async (p) => files.has(p),
      mkdirImpl: async () => undefined,
      appendFileImpl: async () => undefined,
      killTreeImpl,
      spawnImpl: (() => child as never) as never,
      progressThrottleMs: 0,
    });

    const progressUpdates: StrataInstallJobStatus[] = [];
    const installPromise = installer.installModel(
      { family: 'qwen36', model: 'qwen3.6-35b', contextTokens: 131072, vision: 'gpu' },
      (job) => progressUpdates.push(job),
    );

    stdout.write(`${JSON.stringify({ type: 'step', step: 'download', title: 'Downloading' })}\n`);
    stdout.write(`${JSON.stringify({ type: 'progress', label: 'weights.gguf', done_bytes: 100, total_bytes: 200 })}\n`);
    await new Promise((r) => setTimeout(r, 10));

    const cancelRes = await installer.cancelActiveJob();
    expect(cancelRes.ok).toBe(true);
    expect(killTreeImpl).toHaveBeenCalledWith(9991, { graceMs: 2000 });

    const finalJob = await installPromise;
    expect(finalJob.state).toBe('cancelled');
    expect(progressUpdates.some((j) => j.doneBytes === 100)).toBe(true);
  });

  it('parses catalog and safely removes model configs + weight dirs', async () => {
    const files = new Map<string, string>([
      ['/state/polystrata/terminal/setup.py', '# setup'],
      ['/state/polystrata/terminal/serve/server.py', '# server'],
      ['/state/polystrata/terminal/.venv/bin/python', ''],
      [
        '/state/polystrata/terminal/strata-qwen36.json',
        JSON.stringify({
          model: 'qwen36',
          model_dir: '/data/models/qwen36',
        }),
      ],
      ['/state/polystrata/terminal/strata-qwen36.json.bak', '{}'],
      ['/data/models/qwen36', 'dir'],
    ]);
    const removed: string[] = [];

    const bootstrap = new PolyStrataBootstrap({
      polystrataDir: '/state/polystrata',
      repoUrl: 'https://github.com/simplexai-labs/PolyStrata.git',
      repoRef: 'main',
      platform: 'linux',
      fileExistsImpl: async (p) => files.has(p),
    });

    const installer = new PolyStrataInstaller({
      bootstrap,
      polystrataDir: '/state/polystrata',
      stateRoot: '/state',
      defaultDataDir: '/data',
      platform: 'linux',
      fileExistsImpl: async (p) => files.has(p),
      readFileImpl: async (p) => {
        const val = files.get(p);
        if (val === undefined) throw new Error('ENOENT');
        return val;
      },
      readDirImpl: async () => ['strata-qwen36.json'],
      rmImpl: async (p) => {
        removed.push(p);
        files.delete(p);
      },
      statfsImpl: async () => ({ bavail: 100_000, bsize: 4096 }),
      detectGpusImpl: async () => [{ vendor: 'nvidia', name: 'RTX 3060 Ti', vramMb: 8192 }],
      execImpl: async () => ({
        exitCode: 0,
        signal: null,
        stdout: JSON.stringify({
          families: [
            {
              id: 'qwen36',
              name: 'Qwen 3.6',
              contexts: ['32k', '128k'],
              defaultContext: '128k',
              vision: true,
              models: [{ id: 'qwen36', quant: 'IQ4_XS', downloadGb: 20, ramGb: 24, vision: true }],
            },
          ],
        }),
        stderr: '',
        timedOut: false,
        aborted: false,
      }),
    });

    const catalog = await installer.getCatalog({ dataDir: '/data' });
    expect(catalog.ok).toBe(true);
    expect(catalog.families[0]?.models[0]?.installed).toBe(true);
    expect(catalog.gpus).toHaveLength(1);

    // Reject path traversal
    const badRm = await installer.removeModel({ model: '../evil' });
    expect(badRm.ok).toBe(false);

    const rmRes = await installer.removeModel({ model: 'qwen36', deleteFiles: true, dataDir: '/data' });
    expect(rmRes.ok).toBe(true);
    expect(removed).toContain('/state/polystrata/terminal/strata-qwen36.json');
    expect(removed).toContain('/data/models/qwen36');
  });
});
