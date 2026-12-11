import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectRunnerCapabilities,
  expandWindowsEnvVars,
  findExecutableInPath,
} from './runner-daemon.js';

describe('runner CLI capability discovery', () => {
  const originalPath = process.env.PATH;
  let tmpRoot: string | null = null;

  afterEach(async () => {
    process.env.PATH = originalPath;
    if (tmpRoot) {
      await fs.rm(tmpRoot, { recursive: true, force: true });
      tmpRoot = null;
    }
  });

  async function makeTmpRoot(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tmpRoot = dir;
    return dir;
  }

  it('finds executables on PATH and rejects directory name collisions', async () => {
    const root = await makeTmpRoot('agentmesh-discovery-');
    const binDir = path.join(root, 'bin');
    const decoyDir = path.join(root, 'decoys');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(path.join(decoyDir, 'faketool'), { recursive: true });

    const toolPath = path.join(binDir, 'faketool');
    await fs.writeFile(toolPath, '#!/bin/sh\necho faketool 1.2.3\n');
    await fs.chmod(toolPath, 0o755);

    // The decoy directory must not win: matches require fs.stat().isFile().
    process.env.PATH = `${decoyDir}:${binDir}`;
    await expect(findExecutableInPath('faketool')).resolves.toBe(toolPath);
    await expect(findExecutableInPath('missing-tool')).resolves.toBeNull();
  });

  it('strips surrounding quotes from PATH entries', async () => {
    const root = await makeTmpRoot('agentmesh-discovery-quoted-');
    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    const toolPath = path.join(binDir, 'quotedtool');
    await fs.writeFile(toolPath, '#!/bin/sh\necho ok\n');
    await fs.chmod(toolPath, 0o755);

    process.env.PATH = `"${binDir}"`;
    await expect(findExecutableInPath('quotedtool')).resolves.toBe(toolPath);
  });

  it('detects all four harness CLIs with versions and resolved binary paths', async () => {
    const root = await makeTmpRoot('agentmesh-discovery-harnesses-');
    const binDir = path.join(root, 'bin');
    await fs.mkdir(binDir, { recursive: true });
    for (const harness of ['agy', 'copilot', 'claude', 'codex']) {
      const toolPath = path.join(binDir, harness);
      await fs.writeFile(toolPath, `#!/bin/sh\necho "${harness} 9.9.9"\n`);
      await fs.chmod(toolPath, 0o755);
    }
    process.env.PATH = binDir;

    const caps = await detectRunnerCapabilities();
    expect(caps.map((c) => c.harness).sort()).toEqual(['agy', 'claude', 'codex', 'copilot']);
    for (const cap of caps) {
      expect(cap.available, `${cap.harness} should be available`).toBe(true);
      expect(cap.version).toContain('9.9.9');
      expect(cap.binaryPath).toBe(path.join(binDir, cap.harness));
    }
  });

  it('expands %VAR% placeholders case-insensitively for Windows registry Path entries', () => {
    const expanded = expandWindowsEnvVars(
      '%localappdata%\\Microsoft\\WinGet\\Links;%APPDATA%\\npm;%UNKNOWN_KEEP%',
      {
        LOCALAPPDATA: 'C:\\Users\\chris\\AppData\\Local',
        appdata: 'C:\\Users\\chris\\AppData\\Roaming',
      },
    );
    expect(expanded).toBe(
      'C:\\Users\\chris\\AppData\\Local\\Microsoft\\WinGet\\Links;C:\\Users\\chris\\AppData\\Roaming\\npm;%UNKNOWN_KEEP%',
    );
  });
});
