import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installCompanion } from './cli-discovery.js';
import {
  classifyInstallFailure,
  detectExistingInstallMethod,
  installOrUpdateHarness,
} from './harness-installer.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('classifyInstallFailure', () => {
  it('classifies DNS, connection, timeout, and TLS errors as unreachable', () => {
    expect(classifyInstallFailure(1, '', 'getaddrinfo ENOTFOUND internal.corp').unreachable).toBe(
      true,
    );
    expect(
      classifyInstallFailure(1, '', 'Invoke-RestMethod: The remote name could not be resolved')
        .unreachable,
    ).toBe(true);
    expect(
      classifyInstallFailure(6, '', 'curl: (6) Could not resolve host: registry.internal')
        .unreachable,
    ).toBe(true);
    expect(
      classifyInstallFailure(60, '', 'curl: (60) SSL certificate problem: self-signed certificate')
        .unreachable,
    ).toBe(true);
    expect(classifyInstallFailure(1, '', 'ETIMEDOUT', 'ETIMEDOUT').unreachable).toBe(true);
  });

  it('does not misclassify ordinary script errors as unreachable', () => {
    expect(classifyInstallFailure(1, '', 'SyntaxError: unexpected token').unreachable).toBe(
      false,
    );
    expect(classifyInstallFailure(2, 'invalid flag --bad', '').unreachable).toBe(false);
  });
});

describe('detectExistingInstallMethod', () => {
  it('identifies npm, winget, and native install paths across platforms', () => {
    expect(
      detectExistingInstallMethod(
        'codex',
        '/usr/local/lib/node_modules/@openai/codex/bin/codex.js',
        'linux',
      ),
    ).toBe('npm');
    expect(
      detectExistingInstallMethod(
        'copilot',
        'C:\\Users\\chris\\AppData\\Roaming\\npm\\copilot.cmd',
        'win32',
      ),
    ).toBe('npm');
    expect(
      detectExistingInstallMethod(
        'copilot',
        'C:\\Users\\chris\\AppData\\Local\\Microsoft\\WinGet\\Links\\copilot.exe',
        'win32',
      ),
    ).toBe('winget');
    expect(detectExistingInstallMethod('claude', '/home/user/.local/bin/claude', 'linux')).toBe(
      'native',
    );
    expect(detectExistingInstallMethod('agy', null, 'linux')).toBe('unknown');
  });

  it('resolves POSIX symlinks pointing into node_modules as npm installs', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'symlink-detect-'));
    tempDirs.push(tmpRoot);

    const binDir = path.join(tmpRoot, 'bin');
    const pkgDir = path.join(tmpRoot, 'lib', 'node_modules', '@anthropic-ai', 'claude-code');
    await fs.mkdir(binDir, { recursive: true });
    await fs.mkdir(pkgDir, { recursive: true });
    const targetFile = path.join(pkgDir, 'cli.js');
    await fs.writeFile(targetFile, '#!/usr/bin/env node\n', 'utf8');
    const symlinkPath = path.join(binDir, 'claude');
    await fs.symlink(path.relative(binDir, targetFile), symlinkPath);

    expect(detectExistingInstallMethod('claude', symlinkPath, 'linux')).toBe('npm');

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const res = await installOrUpdateHarness({
      harness: 'claude',
      action: 'update',
      existingBinaryPath: symlinkPath,
      platform: 'linux',
      homeDir: tmpRoot,
      findExecutableImpl: async (bin) => (bin === 'npm' ? '/usr/local/bin/npm' : null),
      checkWritableDirImpl: async () => true,
      execFileImpl: async (cmd, args) => {
        calls.push({ cmd, args });
        return { exitCode: 0, stdout: 'updated', stderr: '' };
      },
    });
    expect(res.ok).toBe(true);
    expect(res.method).toBe('npm');
    expect(calls).toEqual([
      { cmd: '/usr/local/bin/npm', args: ['install', '-g', '@anthropic-ai/claude-code@latest'] },
    ]);
  });
});

describe('installOrUpdateHarness', () => {
  it('installs agy to ~/.local/bin on Linux with optional version pin', async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-home-'));
    tempDirs.push(tmpHome);

    const calls: Array<{ cmd: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
    const res = await installOrUpdateHarness({
      harness: 'agy',
      action: 'install',
      platform: 'linux',
      homeDir: tmpHome,
      versionPin: '1.2.3',
      execFileImpl: async (cmd, args, opts) => {
        calls.push({ cmd, args, env: opts.env });
        return { exitCode: 0, stdout: 'installed agy 1.2.3', stderr: '' };
      },
    });

    expect(res.ok).toBe(true);
    expect(res.method).toBe('native');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe('bash');
    expect(calls[0]!.args[1]).toContain('https://antigravity.google/cli/install.sh');
    expect(calls[0]!.args[1]).toContain('--dir "$ANTIGRAVITY_INSTALL_DIR"');
    expect(calls[0]!.args[1]).toContain('--version 1.2.3');
    expect(calls[0]!.env?.ANTIGRAVITY_INSTALL_DIR).toBe(path.posix.join(tmpHome, '.local', 'bin'));
  });

  it('uses NPM_CONFIG_PREFIX/npm_config_prefix global installs when the default npm prefix is read-only', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'npm-prefix-'));
    tempDirs.push(tmpRoot);
    const writablePrefix = path.join(tmpRoot, 'state', '.npm-global');
    await fs.mkdir(path.join(writablePrefix, 'lib', 'node_modules'), { recursive: true });

    for (const prefixKey of ['NPM_CONFIG_PREFIX', 'npm_config_prefix'] as const) {
      const checkedDirs: string[] = [];
      const calls: Array<{ cmd: string; args: readonly string[] }> = [];
      const res = await installOrUpdateHarness({
        harness: 'claude',
        action: 'install',
        platform: 'linux',
        homeDir: tmpRoot,
        baseEnv: { [prefixKey]: writablePrefix },
        findExecutableImpl: async (bin) => (bin === 'npm' ? '/usr/local/bin/npm' : null),
        // Simulates a read-only /usr/local: only the PVC-backed prefix is writable.
        checkWritableDirImpl: async (dir) => {
          checkedDirs.push(dir);
          return dir === path.posix.join(writablePrefix, 'lib', 'node_modules');
        },
        execFileImpl: async (cmd, args) => {
          calls.push({ cmd, args });
          if (args[0] === 'prefix') {
            // `npm prefix -g` must never be probed when a prefix env var is set,
            // and the read-only default prefix must not be inferred as writable.
            return { exitCode: 1, stdout: '', stderr: 'EACCES: permission denied' };
          }
          return { exitCode: 0, stdout: 'added 1 package', stderr: '' };
        },
      });

      expect(res.ok, `${prefixKey} should enable npm global installs`).toBe(true);
      expect(res.method).toBe('npm');
      expect(checkedDirs).toContain(path.posix.join(writablePrefix, 'lib', 'node_modules'));
      expect(calls.every((call) => call.args[0] === 'install')).toBe(true);
      expect(calls[0]!.args).toEqual(['install', '-g', '@anthropic-ai/claude-code@latest']);
    }
  });

  it('installs agy via PowerShell on Windows', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const res = await installOrUpdateHarness({
      harness: 'agy',
      action: 'install',
      platform: 'win32',
      homeDir: 'C:\\Users\\chris',
      execFileImpl: async (cmd, args) => {
        calls.push({ cmd, args });
        return { exitCode: 0, stdout: 'ok', stderr: '' };
      },
    });

    expect(res.ok).toBe(true);
    expect(calls[0]!.cmd).toBe('powershell.exe');
    expect(calls[0]!.args.at(-1)).toContain('https://antigravity.google/cli/install.ps1');
  });

  it('updates existing agy via `agy update` (POSIX & Windows), stops on unreachable, and fails if fallback installer skips existing binary', async () => {
    const winCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const winOk = await installOrUpdateHarness({
      harness: 'agy',
      action: 'update',
      existingBinaryPath: 'C:\\Users\\chris\\AppData\\Local\\agy\\bin\\agy.exe',
      platform: 'win32',
      homeDir: 'C:\\Users\\chris',
      execFileImpl: async (cmd, args) => {
        winCalls.push({ cmd, args });
        return { exitCode: 0, stdout: 'Already up to date', stderr: '' };
      },
    });
    expect(winOk.ok).toBe(true);
    expect(winOk.upToDate).toBe(true);
    expect(winOk.method).toBe('native');
    expect(winCalls).toEqual([
      { cmd: 'C:\\Users\\chris\\AppData\\Local\\agy\\bin\\agy.exe', args: ['update'] },
    ]);

    // POSIX `agy update` network failure must NOT fall back to install.sh
    const netCalls: string[] = [];
    const netRes = await installOrUpdateHarness({
      harness: 'agy',
      action: 'update',
      existingBinaryPath: '/home/dev/.local/bin/agy',
      platform: 'linux',
      homeDir: '/home/dev',
      execFileImpl: async (cmd) => {
        netCalls.push(cmd);
        return { exitCode: 1, stdout: '', stderr: 'ENOTFOUND antigravity.google' };
      },
    });
    expect(netRes.ok).toBe(false);
    expect(netRes.unreachable).toBe(true);
    expect(netCalls).toEqual(['/home/dev/.local/bin/agy']);

    // Non-network failure falls back to installer; if installer skips existing binary, report failure instead of false success
    const fallbackCalls: string[] = [];
    const skippedRes = await installOrUpdateHarness({
      harness: 'agy',
      action: 'update',
      existingBinaryPath: 'C:\\Users\\chris\\AppData\\Local\\agy\\bin\\agy.exe',
      platform: 'win32',
      homeDir: 'C:\\Users\\chris',
      execFileImpl: async (cmd) => {
        fallbackCalls.push(cmd);
        if (cmd.endsWith('agy.exe')) {
          return { exitCode: 2, stdout: '', stderr: 'unknown subcommand: update' };
        }
        return {
          exitCode: 0,
          stdout: "Notice: 'agy.exe' is already installed at C:\\Users\\chris\\AppData\\Local\\agy\\bin\\agy.exe.",
          stderr: '',
        };
      },
    });
    expect(skippedRes.ok).toBe(false);
    expect(skippedRes.error).toContain('already present');
    expect(fallbackCalls).toEqual([
      'C:\\Users\\chris\\AppData\\Local\\agy\\bin\\agy.exe',
      'powershell.exe',
    ]);
  });

  it('updates existing native claude via `claude update` and falls back to install.sh only on non-network failure', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const okRes = await installOrUpdateHarness({
      harness: 'claude',
      action: 'update',
      existingBinaryPath: '/home/dev/.local/bin/claude',
      platform: 'linux',
      homeDir: '/home/dev',
      execFileImpl: async (cmd, args) => {
        calls.push({ cmd, args });
        return { exitCode: 0, stdout: 'Claude Code is already up to date', stderr: '' };
      },
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.upToDate).toBe(true);
    expect(calls).toEqual([{ cmd: '/home/dev/.local/bin/claude', args: ['update'] }]);

    // Network error does NOT fall back
    const netCalls: string[] = [];
    const netRes = await installOrUpdateHarness({
      harness: 'claude',
      action: 'update',
      existingBinaryPath: '/home/dev/.local/bin/claude',
      platform: 'linux',
      homeDir: '/home/dev',
      execFileImpl: async (cmd) => {
        netCalls.push(cmd);
        return { exitCode: 1, stdout: '', stderr: 'ENOTFOUND claude.ai' };
      },
    });
    expect(netRes.ok).toBe(false);
    expect(netRes.unreachable).toBe(true);
    expect(netCalls).toEqual(['/home/dev/.local/bin/claude']);

    // Non-network failure falls back to native installer
    const fallbackCalls: string[] = [];
    const fallbackRes = await installOrUpdateHarness({
      harness: 'claude',
      action: 'update',
      existingBinaryPath: '/home/dev/.local/bin/claude',
      platform: 'linux',
      homeDir: '/home/dev',
      findExecutableImpl: async () => null,
      execFileImpl: async (cmd) => {
        fallbackCalls.push(cmd);
        if (cmd === '/home/dev/.local/bin/claude') {
          return { exitCode: 1, stdout: '', stderr: 'self-update disabled' };
        }
        return { exitCode: 0, stdout: 'reinstalled', stderr: '' };
      },
    });
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackCalls).toEqual(['/home/dev/.local/bin/claude', 'bash']);
  });

  it('installs codex via npm when writable and falls back to PowerShell on Windows without npm', async () => {
    const npmCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const npmRes = await installOrUpdateHarness({
      harness: 'codex',
      action: 'install',
      platform: 'linux',
      versionPin: '0.45.0',
      findExecutableImpl: async (bin) => (bin === 'npm' ? '/usr/local/bin/npm' : null),
      checkWritableDirImpl: async () => true,
      execFileImpl: async (cmd, args) => {
        npmCalls.push({ cmd, args });
        return { exitCode: 0, stdout: 'added @openai/codex', stderr: '' };
      },
    });
    expect(npmRes.ok).toBe(true);
    expect(npmRes.method).toBe('npm');
    expect(npmCalls[0]).toEqual({
      cmd: '/usr/local/bin/npm',
      args: ['install', '-g', '@openai/codex@0.45.0'],
    });

    const winCalls: Array<{ cmd: string; args: readonly string[] }> = [];
    const winRes = await installOrUpdateHarness({
      harness: 'codex',
      action: 'install',
      platform: 'win32',
      findExecutableImpl: async () => null,
      execFileImpl: async (cmd, args) => {
        winCalls.push({ cmd, args });
        return { exitCode: 0, stdout: 'installed codex', stderr: '' };
      },
    });
    expect(winRes.ok).toBe(true);
    expect(winRes.method).toBe('native');
    expect(winCalls[0]!.cmd).toBe('powershell.exe');
    expect(winCalls[0]!.args.at(-1)).toContain('https://chatgpt.com/codex/install.ps1');
  });

  it('unpins copilot to latest via npm and treats winget no-upgrade as upToDate', async () => {
    const npmArgs: string[] = [];
    const npmRes = await installOrUpdateHarness({
      harness: 'copilot',
      action: 'update',
      platform: 'win32',
      findExecutableImpl: async (bin) =>
        bin === 'npm' ? 'C:\\Program Files\\nodejs\\npm.cmd' : null,
      execFileImpl: async (_cmd, args) => {
        npmArgs.push(...args);
        return { exitCode: 0, stdout: 'updated', stderr: '' };
      },
    });
    expect(npmRes.ok).toBe(true);
    expect(npmArgs).toEqual(['install', '-g', '@github/copilot@latest']);

    const wingetRes = await installOrUpdateHarness({
      harness: 'copilot',
      action: 'update',
      existingBinaryPath: 'C:\\Users\\chris\\AppData\\Local\\Microsoft\\WinGet\\Links\\copilot.exe',
      platform: 'win32',
      findExecutableImpl: async (bin) =>
        bin === 'winget' ? 'C:\\Users\\chris\\AppData\\Local\\Microsoft\\WindowsApps\\winget.exe' : null,
      execFileImpl: async () => ({
        exitCode: -1978335189,
        stdout: 'No available upgrade found.',
        stderr: '',
      }),
    });
    expect(wingetRes.ok).toBe(true);
    expect(wingetRes.upToDate).toBe(true);
    expect(wingetRes.method).toBe('winget');
  });
});

describe('cross-platform installCompanion', () => {
  it('runs PowerShell on Windows when installCommandWindows is provided and skips when missing', async () => {
    const tmpState = await fs.mkdtemp(path.join(os.tmpdir(), 'comp-state-'));
    tempDirs.push(tmpState);

    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const winRes = await installCompanion({
      name: 'aip',
      binary: 'aip',
      installCommand: 'curl -fsSL https://corp.internal/aip.sh | bash',
      installCommandWindows: 'irm https://corp.internal/aip.ps1 | iex',
      stateRoot: tmpState,
      platform: 'win32',
      homeDir: 'C:\\Users\\chris',
      execFileImpl: async (cmd, args) => {
        calls.push({ cmd, args });
        return { exitCode: 0, stdout: 'aip installed', stderr: '' };
      },
    });
    expect(winRes.ok).toBe(true);
    expect(calls[0]!.cmd).toBe('powershell.exe');
    expect(calls[0]!.args.at(-1)).toBe('irm https://corp.internal/aip.ps1 | iex');

    const skippedWin = await installCompanion({
      name: 'posix-only',
      binary: 'posixtool',
      installCommand: 'curl -fsSL https://example.com/install.sh | bash',
      stateRoot: tmpState,
      platform: 'win32',
      homeDir: 'C:\\Users\\chris',
      findExecutableImpl: async () => null,
      execFileImpl: vi.fn(),
    });
    expect(skippedWin.ok).toBe(false);
    expect(skippedWin.skipped).toBe(true);

    const skippedPosix = await installCompanion({
      name: 'win-only',
      binary: 'wintool',
      installCommandWindows: 'irm https://example.com/install.ps1 | iex',
      stateRoot: tmpState,
      platform: 'linux',
      homeDir: '/tmp',
      execFileImpl: vi.fn(),
    });
    expect(skippedPosix.ok).toBe(false);
    expect(skippedPosix.skipped).toBe(true);
  });

  it('classifies DNS/VPN failure in installCompanion as unreachable', async () => {
    const tmpState = await fs.mkdtemp(path.join(os.tmpdir(), 'comp-net-'));
    tempDirs.push(tmpState);

    const res = await installCompanion({
      name: 'aip',
      binary: 'aip',
      installCommand: 'curl -fsSL https://aip.internal/install.sh | bash',
      stateRoot: tmpState,
      platform: 'linux',
      homeDir: tmpState,
      execFileImpl: async () => ({
        exitCode: 6,
        stdout: '',
        stderr: 'curl: (6) Could not resolve host: aip.internal',
      }),
    });

    expect(res.ok).toBe(false);
    expect(res.unreachable).toBe(true);
  });

  it('falls back to PowerShell install.ps1 (not bash) when npm claude fails on Windows', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const res = await installOrUpdateHarness({
      harness: 'claude',
      action: 'update',
      existingBinaryPath: 'C:\\Users\\chris\\AppData\\Roaming\\npm\\claude.cmd',
      platform: 'win32',
      homeDir: 'C:\\Users\\chris',
      findExecutableImpl: async (bin) =>
        bin === 'npm' ? 'C:\\Program Files\\nodejs\\npm.cmd' : null,
      execFileImpl: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd.toLowerCase().includes('npm')) {
          return { exitCode: 1, stdout: '', stderr: 'npm ERR! code EBUSY' };
        }
        return { exitCode: 0, stdout: 'installed via ps1', stderr: '' };
      },
    });

    expect(res.ok).toBe(true);
    expect(res.method).toBe('native');
    expect(calls[0]!.cmd).toContain('npm.cmd');
    expect(calls[1]!.cmd).toBe('powershell.exe');
    expect(calls[1]!.args.at(-1)).toContain('https://claude.ai/install.ps1');
  });

  it('honors RUNNER_CLAUDE_VERSION on Windows via npm even when claude is not yet installed, rejects leading-dash pins, and preserves Windows Path casing', async () => {
    const calls: Array<{ cmd: string; args: readonly string[]; envKeys: string[] }> = [];
    const pinnedWin = await installOrUpdateHarness({
      harness: 'claude',
      action: 'install',
      platform: 'win32',
      versionPin: '2.1.0',
      homeDir: 'C:\\Users\\chris',
      baseEnv: { Path: 'C:\\Windows\\System32' },
      findExecutableImpl: async (bin) =>
        bin === 'npm' ? 'C:\\Program Files\\nodejs\\npm.cmd' : null,
      checkWritableDirImpl: async () => true,
      execFileImpl: async (cmd, args, opts) => {
        calls.push({ cmd, args, envKeys: Object.keys(opts.env ?? {}) });
        return { exitCode: 0, stdout: 'added @anthropic-ai/claude-code@2.1.0', stderr: '' };
      },
    });

    expect(pinnedWin.ok).toBe(true);
    expect(pinnedWin.method).toBe('npm');
    expect(calls[0]!.args).toEqual(['install', '-g', '@anthropic-ai/claude-code@2.1.0']);
    // Must update existing `Path` rather than adding duplicate `PATH`
    expect(calls[0]!.envKeys.filter((k) => k.toUpperCase() === 'PATH')).toEqual(['Path']);

    await expect(
      installOrUpdateHarness({
        harness: 'codex',
        action: 'install',
        platform: 'linux',
        versionPin: '--malicious-flag',
        execFileImpl: vi.fn(),
      }),
    ).rejects.toThrow('Invalid harness version pin');
  });
});
