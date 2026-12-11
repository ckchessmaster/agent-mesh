import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearWindowsRegistryPathCache,
  findExecutableInPath,
  hydrateProcessPathFromWindowsRegistry,
  isBinaryInAllowSet,
  windowsUserBinDirs,
} from './path-resolver.js';

describe('path-resolver', () => {
  let tmpRoot: string | null = null;

  afterEach(async () => {
    clearWindowsRegistryPathCache();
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

  it('includes %LOCALAPPDATA%\\aip\\bin and %USERPROFILE%\\.cargo\\bin in windowsUserBinDirs', () => {
    const dirs = windowsUserBinDirs(
      {
        LOCALAPPDATA: 'C:\\Users\\chris\\AppData\\Local',
        APPDATA: 'C:\\Users\\chris\\AppData\\Roaming',
        USERPROFILE: 'C:\\Users\\chris',
      },
      'win32',
    );
    expect(dirs).toContain('C:\\Users\\chris\\AppData\\Local\\aip\\bin');
    expect(dirs).toContain('C:\\Users\\chris\\.cargo\\bin');
    expect(dirs).toContain('C:\\Users\\chris\\AppData\\Roaming\\npm');
  });

  it('hydrates case-matched Path from Windows registry without case-insensitive duplicates', async () => {
    const env: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\system32;C:\\Users\\chris\\AppData\\Local\\aip\\bin',
      LOCALAPPDATA: 'C:\\Users\\chris\\AppData\\Local',
      USERPROFILE: 'C:\\Users\\chris',
    };

    const merged = await hydrateProcessPathFromWindowsRegistry(env, {
      platform: 'win32',
      readRegistryPathDirsImpl: async (regKey) => {
        if (regKey === 'HKCU\\Environment') {
          return [
            'c:\\users\\chris\\appdata\\local\\aip\\bin',
            'C:\\Users\\chris\\tools',
          ];
        }
        return ['C:\\Windows\\System32', 'C:\\Program Files\\Git\\cmd'];
      },
    });

    expect(env.Path).toBe(merged);
    expect(env.PATH).toBeUndefined();
    const parts = merged.split(';');
    expect(parts[0]).toBe('C:\\Windows\\system32');
    expect(parts).toContain('C:\\Users\\chris\\tools');
    expect(parts).toContain('C:\\Program Files\\Git\\cmd');
    // No duplicate entries differing only by case
    const lowerParts = parts.map((p) => p.toLowerCase());
    expect(new Set(lowerParts).size).toBe(lowerParts.length);
  });

  it.skipIf(process.platform !== 'win32')(
    'resolves aip.exe from %LOCALAPPDATA%\\aip\\bin when missing from PATH',
    async () => {
      const root = await makeTmpRoot('agentmesh-aip-localappdata-');
      const aipBinDir = path.join(root, 'aip', 'bin');
      await fs.mkdir(aipBinDir, { recursive: true });
      const aipPath = path.join(aipBinDir, 'aip.exe');
      await fs.writeFile(aipPath, 'binary');

      const found = await findExecutableInPath('aip', {
        platform: 'win32',
        baseEnv: {
          PATH: '',
          LOCALAPPDATA: root,
          USERPROFILE: root,
        },
        readRegistryPathDirsImpl: async () => [],
      });

      expect(found?.toLowerCase()).toBe(aipPath.toLowerCase());
    },
  );

  it('resolves aip from baseEnv PATH across platforms', async () => {
    const root = await makeTmpRoot('agentmesh-aip-path-');
    const aipBinDir = path.join(root, 'aip', 'bin');
    await fs.mkdir(aipBinDir, { recursive: true });
    const ext = process.platform === 'win32' ? '.exe' : '';
    const aipPath = path.join(aipBinDir, `aip${ext}`);
    await fs.writeFile(aipPath, 'binary');
    if (process.platform !== 'win32') {
      await fs.chmod(aipPath, 0o755);
    }

    const found = await findExecutableInPath('aip', {
      baseEnv: {
        PATH: aipBinDir,
      },
      readRegistryPathDirsImpl: async () => [],
    });

    expect(found?.toLowerCase()).toBe(aipPath.toLowerCase());
  });

  it('normalizes Windows executable extensions in allowlist checks', () => {
    const allowSet = new Set(['aip', 'gh']);
    expect(isBinaryInAllowSet('aip', allowSet, 'win32')).toBe(true);
    expect(isBinaryInAllowSet('aip.exe', allowSet, 'win32')).toBe(true);
    expect(isBinaryInAllowSet('C:\\Users\\chris\\AppData\\Local\\aip\\bin\\aip.EXE', allowSet, 'win32')).toBe(true);
    expect(isBinaryInAllowSet('gh.cmd', allowSet, 'win32')).toBe(true);
    expect(isBinaryInAllowSet('curl.exe', allowSet, 'win32')).toBe(false);
  });
});
