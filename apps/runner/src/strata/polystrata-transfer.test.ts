import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PolyStrataBootstrap } from './polystrata-bootstrap.js';
import { PolyStrataInstaller } from './polystrata-installer.js';
import {
  PolyStrataExportManager,
  collectModelExportFiles,
  rewriteConfigDataDir,
} from './polystrata-transfer.js';

describe('polystrata-transfer', () => {
  it('rewrites source dataDir paths to target dataDir across config keys and args', () => {
    const raw = JSON.stringify({
      model: 'qwen4-gsq-iq2_s',
      model_dir: 'E:\\AI\\LLM\\PolyStrata-data\\models\\qwen4-gsq',
      args: [
        '--model',
        'E:\\AI\\LLM\\PolyStrata-data\\models\\qwen4-gsq\\trunk.gguf',
        '--mtp',
        'E:/AI/LLM/PolyStrata-data/packs/mtp-rt-blk40',
      ],
    });
    const rewritten = rewriteConfigDataDir(
      raw,
      'E:\\AI\\LLM\\PolyStrata-data',
      'C:\\AgentMesh\\PolyStrata-data',
      'win32',
    );
    const parsed = JSON.parse(rewritten) as { model_dir: string; args: string[] };
    expect(parsed.model_dir).toBe('C:\\AgentMesh\\PolyStrata-data\\models\\qwen4-gsq');
    expect(parsed.args[1]).toBe(
      'C:\\AgentMesh\\PolyStrata-data\\models\\qwen4-gsq\\trunk.gguf',
    );
    expect(parsed.args[3]).toBe('C:/AgentMesh/PolyStrata-data/packs/mtp-rt-blk40');
  });

  it('collects model files, serves them over token-protected HTTP, and pulls them to target', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'polystrata-transfer-test-'));
    const exportManager = new PolyStrataExportManager();
    try {
      const srcTerminal = path.join(tmpRoot, 'src', 'polystrata', 'terminal');
      const srcData = path.join(tmpRoot, 'src', 'data');
      const dstPolystrata = path.join(tmpRoot, 'dst', 'polystrata');
      const dstTerminal = path.join(dstPolystrata, 'terminal');
      const dstData = path.join(tmpRoot, 'dst', 'data');

      await fs.mkdir(path.join(srcData, 'models', 'qwen4-gsq'), { recursive: true });
      await fs.mkdir(srcTerminal, { recursive: true });
      const weightPath = path.join(srcData, 'models', 'qwen4-gsq', 'weights.gguf');
      await fs.writeFile(weightPath, 'FAKE_GGUF_PAYLOAD_123456', 'utf8');
      await fs.writeFile(
        path.join(srcTerminal, 'strata-qwen4-gsq-iq2_s.json'),
        JSON.stringify({
          model: 'qwen4-gsq-iq2_s',
          model_dir: path.join(srcData, 'models', 'qwen4-gsq'),
          args: ['--model', weightPath, '--max-context', '262144'],
        }),
        'utf8',
      );

      // Prepare destination bootstrap files
      await fs.mkdir(path.join(dstTerminal, 'serve'), { recursive: true });
      await fs.mkdir(path.join(dstTerminal, '.venv', 'bin'), { recursive: true });
      await fs.mkdir(path.join(dstTerminal, '.venv', 'Scripts'), { recursive: true });
      await fs.writeFile(path.join(dstTerminal, 'setup.py'), '# setup', 'utf8');
      await fs.writeFile(path.join(dstTerminal, 'serve', 'server.py'), '# server', 'utf8');
      await fs.writeFile(path.join(dstTerminal, '.venv', 'bin', 'python'), '', 'utf8');
      await fs.writeFile(path.join(dstTerminal, '.venv', 'Scripts', 'python.exe'), '', 'utf8');

      const manifest = await collectModelExportFiles({
        terminalDir: srcTerminal,
        dataDir: srcData,
        model: 'qwen4-gsq-iq2_s',
      });
      expect(manifest.files.map((f) => f.entry.relativePath)).toEqual([
        'strata-qwen4-gsq-iq2_s.json',
        'models/qwen4-gsq/weights.gguf',
      ]);

      const session = await exportManager.createExportSession(manifest);
      const unauthorized = await fetch(`http://127.0.0.1:${session.port}/manifest`);
      expect(unauthorized.status).toBe(401);

      const bootstrap = new PolyStrataBootstrap({
        polystrataDir: dstPolystrata,
        repoUrl: 'https://github.com/simplexai-labs/PolyStrata.git',
        repoRef: 'latest',
        stateRoot: path.join(tmpRoot, 'dst'),
      });
      const installer = new PolyStrataInstaller({
        bootstrap,
        polystrataDir: dstPolystrata,
        stateRoot: path.join(tmpRoot, 'dst'),
        defaultDataDir: dstData,
        progressThrottleMs: 0,
        execImpl: async () => ({
          exitCode: 0,
          signal: null,
          stdout: '{"type":"done","exit_code":0}\n',
          stderr: '',
          timedOut: false,
          aborted: false,
        }),
      });

      const progressStates: string[] = [];
      const job = await installer.pullModel(
        {
          model: 'qwen4-gsq-iq2_s',
          sourceRunnerId: 'chris-desktop',
          sourceHostname: 'CHRIS-DESKTOP',
          sourceUrls: ['http://127.0.0.1:1', `http://127.0.0.1:${session.port}`],
          token: session.token,
          sourceDataDir: srcData,
          targetDataDir: dstData,
          totalBytes: manifest.totalBytes,
          files: manifest.files.map((f) => f.entry),
        },
        (update) => {
          progressStates.push(`${update.state}:${update.step ?? ''}`);
        },
      );

      expect(job.state).toBe('completed');
      expect(progressStates).toContain('running:download');
      expect(progressStates).toContain('completed:done');

      const pulledWeights = await fs.readFile(
        path.join(dstData, 'models', 'qwen4-gsq', 'weights.gguf'),
        'utf8',
      );
      expect(pulledWeights).toBe('FAKE_GGUF_PAYLOAD_123456');

      const pulledConfig = JSON.parse(
        await fs.readFile(path.join(dstTerminal, 'strata-qwen4-gsq-iq2_s.json'), 'utf8'),
      ) as { model_dir: string; args: string[] };
      expect(pulledConfig.model_dir).toBe(path.join(dstData, 'models', 'qwen4-gsq'));
      expect(pulledConfig.args[1]).toBe(
        path.join(dstData, 'models', 'qwen4-gsq', 'weights.gguf'),
      );
    } finally {
      await exportManager.closeAll();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
