import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../deploy/docker/entrypoint.runner.sh',
);

/**
 * Extract a top-level shell function (`name() { ... }`) from the real runner
 * entrypoint so tests exercise the shipped script rather than a copy.
 */
function extractShellFunction(source: string, name: string): string {
  const startIdx = source.indexOf(`${name}() {`);
  expect(startIdx, `${name} function must exist in entrypoint`).toBeGreaterThan(-1);
  const bodyStart = source.indexOf('{', startIdx);
  let depth = 0;
  let endIdx = -1;
  for (let i = bodyStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        endIdx = i + 1;
        break;
      }
    }
  }
  expect(endIdx, `${name} function must be closed`).toBeGreaterThan(-1);
  return source.slice(startIdx, endIdx);
}

async function buildRunner(dir: string): Promise<string> {
  const source = await fs.readFile(scriptPath, 'utf8');
  const fn = extractShellFunction(source, 'harden_credential_ancestors');
  const runnerPath = path.join(dir, 'runner.sh');
  await fs.writeFile(
    runnerPath,
    `#!/usr/bin/env bash\nset -euo pipefail\n${fn}\nharden_credential_ancestors\necho HARDENED\n`,
    { encoding: 'utf8', mode: 0o755 },
  );
  return runnerPath;
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

async function runHardening(
  runnerPath: string,
  env: { HOME_DIR: string; WORKSPACES_ROOT: string; STATE_ROOT: string },
): Promise<void> {
  const { stdout } = await execFileAsync('bash', [runnerPath], {
    env: { PATH: process.env.PATH, ...env },
  });
  expect(stdout).toContain('HARDENED');
}

async function dirMode(dir: string): Promise<string> {
  const { stdout } = await execFileAsync('stat', ['-c', '%a', dir]);
  return stdout.trim();
}

async function chmodTree(dir: string, mode: string): Promise<void> {
  await execFileAsync('find', [dir, '-type', 'd', '-exec', 'chmod', mode, '{}', '+']);
}

describe('entrypoint harden_credential_ancestors', () => {
  it(
    'clears g+w/o+w/setgid on HOME and workspaces roots and tightens auth-vault to 0700',
    async () => {
      if (process.platform === 'win32') return;
      const root = await makeTempDir('agentmesh-hardening-');
      const homeDir = path.join(root, 'home');
      const workspaces = path.join(root, 'workspaces');
      const stateRoot = path.join(workspaces, '.state');
      const vaultDir = path.join(
        stateRoot,
        'auth-vault',
        'companion',
        '11111111-2222-4333-8444-555555555555',
        'default',
        '.config',
        'aip',
      );
      const tailscaleDir = path.join(stateRoot, 'tailscale');
      for (const dir of [homeDir, workspaces, stateRoot, vaultDir, tailscaleDir]) {
        await fs.mkdir(dir, { recursive: true });
      }

      // Reproduce the Kubernetes fsGroup mount pathology: emptyDir HOME at
      // 2777, PVC workspaces at 2775, and setgid-inherited 2770 vault dirs.
      await fs.chmod(homeDir, 0o2777);
      await fs.chmod(workspaces, 0o2775);
      await fs.chmod(stateRoot, 0o700);
      await chmodTree(path.join(stateRoot, 'auth-vault'), '2770');
      await fs.chmod(tailscaleDir, 0o2770);

      // Reproduce pre-existing group-writable unmanaged files inside the aip vault dir
      // and ensure tailscale files are left untouched.
      const sessionLock = path.join(vaultDir, 'session.lock');
      const updateCheck = path.join(vaultDir, 'update-check');
      const tailscaleState = path.join(tailscaleDir, 'tailscaled.state');
      await fs.writeFile(sessionLock, '');
      await fs.writeFile(updateCheck, '');
      await fs.writeFile(tailscaleState, '');
      await fs.chmod(sessionLock, 0o660);
      await fs.chmod(updateCheck, 0o660);
      await fs.chmod(tailscaleState, 0o660);

      const runnerPath = await buildRunner(root);
      await runHardening(runnerPath, {
        HOME_DIR: homeDir,
        WORKSPACES_ROOT: workspaces,
        STATE_ROOT: stateRoot,
      });

      // Roots are traversable but not group/world-writable, and setgid is gone
      // (plain `chmod 0755` in GNU coreutils can preserve the setgid bit).
      expect(await dirMode(homeDir)).toBe('755');
      expect(await dirMode(workspaces)).toBe('755');
      expect(await dirMode(stateRoot)).toBe('700');

      // Every directory under auth-vault is tightened to 0700 (no setgid).
      const { stdout } = await execFileAsync('find', [
        path.join(stateRoot, 'auth-vault'),
        '-type',
        'd',
        '-printf',
        '%m\n',
      ]);
      const modes = stdout.trim().split('\n');
      expect(modes.length).toBeGreaterThan(1);
      for (const mode of modes) {
        expect(mode).toBe('700');
      }

      // Unmanaged regular files in companion aip vault dir are tightened to 0600.
      expect(await dirMode(sessionLock)).toBe('600');
      expect(await dirMode(updateCheck)).toBe('600');

      // The tailscale sidecar dir and files are deliberately left untouched.
      expect(await dirMode(tailscaleDir)).toBe('2770');
      expect(await dirMode(tailscaleState)).toBe('660');
    },
  );

  it('succeeds when auth-vault does not exist yet (fresh boot)', async () => {
    if (process.platform === 'win32') return;
    const root = await makeTempDir('agentmesh-hardening-fresh-');
    const homeDir = path.join(root, 'home');
    const workspaces = path.join(root, 'workspaces');
    const stateRoot = path.join(workspaces, '.state');
    for (const dir of [homeDir, workspaces, stateRoot]) {
      await fs.mkdir(dir, { recursive: true });
    }
    await fs.chmod(homeDir, 0o2777);
    await fs.chmod(workspaces, 0o2775);

    const runnerPath = await buildRunner(root);
    await runHardening(runnerPath, {
      HOME_DIR: homeDir,
      WORKSPACES_ROOT: workspaces,
      STATE_ROOT: stateRoot,
    });

    expect(await dirMode(homeDir)).toBe('755');
    expect(await dirMode(workspaces)).toBe('755');
  });
});

describe('entrypoint atomic state sync and aip session guard', () => {
  it('atomically syncs valid files with 0600 mode and skips corrupt session.json', async () => {
    if (process.platform === 'win32') return;
    const root = await makeTempDir('agentmesh-sync-guard-');
    const homeDir = path.join(root, 'home');
    const stateRoot = path.join(root, 'state');
    await fs.mkdir(path.join(homeDir, '.config', 'aip'), { recursive: true });
    await fs.mkdir(path.join(stateRoot, '.config', 'aip'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.config', 'aip', 'session.json'),
      '{"access":"v3"}',
    );
    await fs.writeFile(
      path.join(stateRoot, '.config', 'aip', 'session.json'),
      JSON.stringify({
        access_token: 'good-existing',
        refresh_token: 'good-refresh',
        expires_at: 4_102_444_800,
      }),
    );
    await fs.writeFile(
      path.join(homeDir, '.config', 'aip', 'config.json'),
      '{"endpoint":"https://example.invalid"}',
    );

    const source = await fs.readFile(scriptPath, 'utf8');
    const fn = extractShellFunction(source, 'sync_runner_state');
    const runnerPath = path.join(root, 'sync.sh');
    await fs.writeFile(
      runnerPath,
      `#!/usr/bin/env bash\nset -euo pipefail\nSTATE_DIRS=(.config .aip)\n${fn}\nsync_runner_state\necho SYNCED\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const { stdout } = await execFileAsync('bash', [runnerPath], {
      env: { PATH: process.env.PATH, HOME_DIR: homeDir, STATE_ROOT: stateRoot },
    });
    expect(stdout).toContain('SYNCED');

    // Corrupt session.json in HOME must NOT overwrite healthy PVC copy
    const pvcSession = await fs.readFile(
      path.join(stateRoot, '.config', 'aip', 'session.json'),
      'utf8',
    );
    expect(pvcSession).toContain('good-existing');

    // Valid sibling config.json WAS synced atomically with 0600 mode
    const syncedConfig = path.join(stateRoot, '.config', 'aip', 'config.json');
    expect(await fs.readFile(syncedConfig, 'utf8')).toContain('example.invalid');
    expect(await dirMode(syncedConfig)).toBe('600');
  });

  it('restores files atomically with 0600 mode and leaves no .tmp files', async () => {
    if (process.platform === 'win32') return;
    const root = await makeTempDir('agentmesh-restore-atomic-');
    const homeDir = path.join(root, 'home');
    const stateRoot = path.join(root, 'state');
    await fs.mkdir(path.join(stateRoot, '.config', 'aip'), { recursive: true });
    await fs.mkdir(path.join(homeDir, '.config', 'aip'), { recursive: true });
    await fs.writeFile(
      path.join(stateRoot, '.config', 'aip', 'session.json'),
      JSON.stringify({
        access_token: 'restored-ok',
        refresh_token: 'refresh-ok',
        expires_at: 4_102_444_800,
      }),
    );

    const source = await fs.readFile(scriptPath, 'utf8');
    const fn = extractShellFunction(source, 'restore_runner_state');
    const runnerPath = path.join(root, 'restore.sh');
    await fs.writeFile(
      runnerPath,
      `#!/usr/bin/env bash\nset -euo pipefail\nSTATE_DIRS=(.config .aip)\n${fn}\nrestore_runner_state\necho RESTORED\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    const { stdout } = await execFileAsync('bash', [runnerPath], {
      env: { PATH: process.env.PATH, HOME_DIR: homeDir, STATE_ROOT: stateRoot },
    });
    expect(stdout).toContain('RESTORED');

    const restoredPath = path.join(homeDir, '.config', 'aip', 'session.json');
    expect(await fs.readFile(restoredPath, 'utf8')).toContain('restored-ok');
    expect(await dirMode(restoredPath)).toBe('600');
    const entries = await fs.readdir(path.join(homeDir, '.config', 'aip'));
    expect(entries).toEqual(['session.json']);
  });
});