import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { StrataInstallJobStatus } from '@agentmesh/shared';
import { execInProcessGroup } from '../process/kill-tree.js';
import { PolyStrataBootstrap } from './polystrata-bootstrap.js';
import {
  CATALOG_PROBE_SCRIPT,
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

    // Real setup.py schema uses `"event"` (not `"type"`) and `"n"` for step numbers
    const realStep = applySetupJsonlLine(
      base,
      JSON.stringify({ schema_version: 1, event: 'step', n: 5, title: 'downloading Qwen4' }),
      '2026-12-15T00:00:05.000Z',
    );
    expect(realStep.immediate).toBe(true);
    expect(realStep.updated.step).toBe('5');
    expect(realStep.updated.stepTitle).toBe('downloading Qwen4');

    const realProg = applySetupJsonlLine(
      realStep.updated,
      JSON.stringify({
        schema_version: 1,
        event: 'progress',
        label: 'UD-IQ4_XS.gguf',
        done_bytes: 1024,
        total_bytes: 4096,
      }),
      '2026-12-15T00:00:06.000Z',
    );
    expect(realProg.updated.progressLabel).toBe('UD-IQ4_XS.gguf');
    expect(realProg.updated.doneBytes).toBe(1024);
    expect(realProg.updated.totalBytes).toBe(4096);

    const realErr = applySetupJsonlLine(
      realProg.updated,
      JSON.stringify({ schema_version: 1, event: 'error', message: 'Network timeout', hint: 'Retry' }),
      '2026-12-15T00:00:07.000Z',
    );
    expect(realErr.immediate).toBe(true);
    expect(realErr.updated.error).toBe('Network timeout');
    expect(realErr.updated.hint).toBe('Retry');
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

    const spawnMock = vi.fn(() => child as never);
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
      spawnImpl: spawnMock as never,
      progressThrottleMs: 0,
    });

    const progressUpdates: StrataInstallJobStatus[] = [];
    const installPromise = installer.installModel(
      { family: 'qwen4', model: 'UD-Q4_K_XL', contextTokens: 131072, vision: 'gpu' },
      (job) => progressUpdates.push(job),
    );

    await new Promise((r) => setTimeout(r, 10));
    const spawnedArgs = (spawnMock.mock.calls[0] as unknown[] | undefined)?.[1] as string[] | undefined;
    expect(spawnedArgs).toContain('--family');
    expect(spawnedArgs).toContain('qwen4');
    expect(spawnedArgs).toContain('--context');
    const ctxIdx = spawnedArgs?.indexOf('--context') ?? -1;
    expect(spawnedArgs?.[ctxIdx + 1]).toBe('131072');
    const visionIdx = spawnedArgs?.indexOf('--vision') ?? -1;
    expect(visionIdx).toBeGreaterThanOrEqual(0);
    expect(spawnedArgs?.[visionIdx + 1]).toBe('gpu');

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

  it('CATALOG_PROBE_SCRIPT discovers FAMILIES, QWEN4_FAMILIES, OWN_PATH_FAMILIES, HY4_FAMILIES and dict/tuple MODELS', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'polystrata-catalog-test-'));
    try {
      const terminalDir = path.join(tmpDir, 'terminal');
      await fs.mkdir(terminalDir, { recursive: true });
      await fs.writeFile(
        path.join(terminalDir, 'setup.py'),
        [
          'CONTEXTS = [8192, 131072, 262144]',
          'POLY_CONTEXTS = [8192, 131072]',
          'MODELS = {',
          '    "IQ3_S": {"about": "default qwen+swift", "download_gb": 83.6, "ram_gb": 62},',
          '    "UD-Q4_K_XL": {"about": "unsloth", "download_gb": 111.3, "ram_gb": 48, "families": ("unsloth",), "vision": True},',
          '}',
          'FAMILIES = {',
          '    "qwen": {"title": "Qwen3.8-Flash-Next", "name": "qwen3.8-flash-next", "tag": "", "about": "base"},',
          '    "swift": {"title": "Swift 1.5", "name": "swift-1.5", "tag": "swift-", "about": "swift"},',
          '    "unsloth": {"title": "Qwen3.8-Flash-Next (Unsloth)", "name": "qwen3.8-flash-next-unsloth", "tag": "unsloth-", "vision": True},',
          '    "qwen36": {"title": "Qwen3.6-35B-A3B", "name": "qwen3.6-35b-a3b", "tag": "qwen36-", "engine": "poly", "vision": True, "models": {"UD-Q3_K_M": {"download_gb": 17.5, "ram_gb": 24}}},',
          '}',
          'OWN_PATH_FAMILIES = {',
          '    "qwen36-strata": {"title": "Qwen3.6-35B-A3B", "name": "qwen3.6-35b-a3b", "tag": "qwen36s-", "vision": True, "models": {"UD-Q4_K_XL": {"ram_gb": 32}}},',
          '}',
          'HY4_FAMILIES = {',
          '    "hy4-flash": {"title": "Tencent Hy4-Flash", "name": "hy4-flash", "tag": "hy4-flash-", "vision": True, "models": {"SQ-64": {"ram_gb": 64}}},',
          '}',
          'QWEN4_FAMILIES = {',
          '    "qwen4": {"title": "Qwen4-35B-A3B", "name": "qwen4-35b-a3b", "tag": "qwen4-", "engine": "poly", "vision": True, "models": {"UD-IQ2_XS": {"download_gb": 24.5, "ram_gb": 16}, "UD-Q4_K_XL": {"download_gb": 36.2, "ram_gb": 32}}},',
          '    "qwen4-gsq": {"title": "Qwen4-35B-A3B GSQ-RCO", "name": "qwen4-35b-a3b-gsq-rco", "tag": "qwen4-gsq-", "engine": "poly", "vision": True, "models": {"IQ2_S": {"download_gb": 35.1, "ram_gb": 16}}},',
          '}',
        ].join('\n'),
        'utf8',
      );
      await fs.writeFile(path.join(terminalDir, 'serve', 'server.py'), '# server', 'utf8').catch(async () => {
        await fs.mkdir(path.join(terminalDir, 'serve'), { recursive: true });
        await fs.writeFile(path.join(terminalDir, 'serve', 'server.py'), '# server', 'utf8');
      });
      await fs.writeFile(path.join(terminalDir, 'strata-iq3_s.json'), '{}', 'utf8');
      await fs.writeFile(path.join(terminalDir, 'strata-qwen4-ud-q4_k_xl.json'), '{}', 'utf8');

      // Find a working python interpreter for the probe test
      let pyCmd: string | null = null;
      for (const cand of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
        const ver = await execInProcessGroup(cand, ['--version'], { timeoutMs: 5_000 }).catch(() => null);
        if (ver && ver.exitCode === 0) {
          pyCmd = cand;
          break;
        }
      }
      if (!pyCmd) return;

      const bootstrap = new PolyStrataBootstrap({
        polystrataDir: tmpDir,
        repoUrl: 'https://github.com/simplexai-labs/PolyStrata.git',
        repoRef: 'main',
      });
      // Point resolveVenvPython to the discovered system python for the test
      vi.spyOn(bootstrap, 'resolveVenvPython').mockResolvedValue(pyCmd);

      const installer = new PolyStrataInstaller({
        bootstrap,
        polystrataDir: tmpDir,
        stateRoot: tmpDir,
        defaultDataDir: path.join(tmpDir, 'data'),
        detectGpusImpl: async () => [],
      });

      const catalog = await installer.getCatalog();
      expect(catalog.ok).toBe(true);

      const byId = new Map(catalog.families.map((f) => [f.id, f]));
      expect(byId.get('qwen')?.name).toBe('Qwen3.8-Flash-Next');
      expect(byId.get('qwen')?.models.find((m) => m.id === 'IQ3_S')?.installed).toBe(true);
      expect(byId.get('swift')?.models.find((m) => m.id === 'IQ3_S')?.installed).toBe(false);
      expect(byId.get('unsloth')?.models.map((m) => m.id)).toEqual(['UD-Q4_K_XL']);
      expect(byId.get('qwen36')?.name).toBe('Qwen3.6-35B-A3B (qwen36)');
      expect(byId.get('qwen36-strata')?.name).toBe('Qwen3.6-35B-A3B (qwen36-strata)');
      expect(byId.get('hy4-flash')?.models.map((m) => m.id)).toEqual(['SQ-64']);

      const qwen4 = byId.get('qwen4');
      expect(qwen4?.name).toBe('Qwen4-35B-A3B');
      expect(qwen4?.models.map((m) => m.id)).toEqual(['UD-IQ2_XS', 'UD-Q4_K_XL']);
      expect(qwen4?.models.find((m) => m.id === 'UD-Q4_K_XL')?.installed).toBe(true);
      expect(qwen4?.models.find((m) => m.id === 'UD-IQ2_XS')?.installed).toBe(false);
      expect(qwen4?.contexts).toContain('256k');

      const qwen4Gsq = byId.get('qwen4-gsq');
      expect(qwen4Gsq?.name).toBe('Qwen4-35B-A3B GSQ-RCO');
      expect(qwen4Gsq?.models.map((m) => m.id)).toEqual(['IQ2_S']);
      expect(CATALOG_PROBE_SCRIPT).toContain('QWEN4_FAMILIES');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('defaults --vision to yes when vision is omitted in installModel', async () => {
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
    child.pid = 9992;
    child.stdout = stdout;
    child.stderr = stderr;
    child.kill = () => undefined;

    const spawnMock = vi.fn(() => child as never);
    const installer = new PolyStrataInstaller({
      bootstrap,
      polystrataDir: '/state/polystrata',
      stateRoot: '/state',
      defaultDataDir: '/state/polystrata-data',
      platform: 'linux',
      fileExistsImpl: async (p) => files.has(p),
      mkdirImpl: async () => undefined,
      appendFileImpl: async () => undefined,
      spawnImpl: spawnMock as never,
      progressThrottleMs: 0,
    });

    const installPromise = installer.installModel({
      family: 'qwen4',
      model: 'UD-IQ4_XS',
      contextTokens: 131072,
    });

    await new Promise((r) => setTimeout(r, 10));
    const spawnedArgs = (spawnMock.mock.calls[0] as unknown[] | undefined)?.[1] as string[] | undefined;
    const visionIdx = spawnedArgs?.indexOf('--vision') ?? -1;
    expect(visionIdx).toBeGreaterThanOrEqual(0);
    expect(spawnedArgs?.[visionIdx + 1]).toBe('yes');

    stdout.write(`${JSON.stringify({ type: 'done', exit_code: 0 })}\n`);
    stdout.end();
    child.emit('close', 0);

    const finalJob = await installPromise;
    expect(finalJob.state).toBe('completed');
  });
});
