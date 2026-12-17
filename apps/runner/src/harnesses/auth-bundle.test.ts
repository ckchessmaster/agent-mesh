import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyAuthVaultBundle,
  buildCompanionVaultEnv,
  computeAuthBundleHash,
  extractCompanionAuthBundle,
  extractHarnessAuthBundle,
  getAuthVaultScopeDir,
  readAuthVaultHashes,
  rehashAppliedVaultBundle,
  removeAuthVaultBundle,
  resolveVaultAuthDir,
} from './auth-bundle.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe('auth-bundle extraction, isolation, and rehash', () => {
  it('extracts allowlisted claude credentials and filters out non-auth fields from .claude.json', async () => {
    const root = await makeTempDir('am-auth-claude-');
    const homeDir = path.join(root, 'home');
    const stateRoot = path.join(root, 'state');
    const claudeDir = path.join(homeDir, '.claude');
    await fs.mkdir(claudeDir, { recursive: true });
    await fs.writeFile(
      path.join(claudeDir, '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'acc-1', refreshToken: 'ref-1' } }),
    );
    await fs.writeFile(
      path.join(claudeDir, '.claude.json'),
      JSON.stringify({
        oauthAccount: { emailAddress: 'chris@example.com' },
        userID: 'u-123',
        projects: { '/secret/huge/history': { allowedTools: [] } },
      }),
    );
    // Non-allowlisted file should never be included
    await fs.writeFile(path.join(claudeDir, 'history.jsonl'), '{"msg":"private"}\n');

    const res = await extractHarnessAuthBundle({
      harness: 'claude',
      stateRoot,
      homeDir,
      // Isolate from the host env: a real CLAUDE_CONFIG_DIR would otherwise
      // take precedence over the temp homeDir in the candidate list.
      baseEnv: {},
      platform: 'linux',
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.bundle.accountHint).toBe('chris@example.com');
    expect(res.bundle.files.map((f) => f.relativePath).sort()).toEqual([
      '.claude.json',
      '.credentials.json',
    ]);
    const cjFile = res.bundle.files.find((f) => f.relativePath === '.claude.json')!;
    const cjParsed = JSON.parse(Buffer.from(cjFile.contentBase64, 'base64').toString('utf8'));
    expect(cjParsed.oauthAccount).toEqual({ emailAddress: 'chris@example.com' });
    expect(cjParsed.projects).toBeUndefined();
  });

  it('detects OS-keyring-only credentials on win32/darwin and marks portable=false', async () => {
    const root = await makeTempDir('am-auth-keyring-');
    const homeDir = path.join(root, 'home');
    const stateRoot = path.join(root, 'state');
    const copilotDir = path.join(homeDir, '.copilot');
    await fs.mkdir(copilotDir, { recursive: true });
    await fs.writeFile(
      path.join(copilotDir, 'config.json'),
      JSON.stringify({ lastLoggedInUser: { login: 'octocat' } }),
    );

    const res = await extractHarnessAuthBundle({
      harness: 'copilot',
      stateRoot,
      homeDir,
      baseEnv: {},
      platform: 'win32',
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.portable).toBe(false);
    expect(res.detail).toContain('OS keyring');
  });

  it('applies bundles atomically under STATE_ROOT/auth-vault, prunes stale files, and detects refresh', async () => {
    const root = await makeTempDir('am-auth-apply-');
    const stateRoot = path.join(root, 'state');

    const filesV1 = [
      {
        relativePath: 'auth.json',
        contentBase64: Buffer.from(
          JSON.stringify({ tokens: { access_token: 'tok-1', refresh_token: 'rt-1' } }),
        ).toString('base64'),
        mode: 0o600,
      },
      {
        relativePath: 'config.toml',
        contentBase64: Buffer.from('model = "gpt-5"\n').toString('base64'),
        mode: 0o600,
      },
    ];
    const hashV1 = computeAuthBundleHash(filesV1);

    const applied = await applyAuthVaultBundle(stateRoot, {
      scopeType: 'harness',
      scopeKey: 'codex',
      cliProfile: 'work',
      contentHash: hashV1,
      version: 1,
      accountHint: null,
      files: filesV1,
    });
    expect(applied.applied).toBe(true);
    expect(applied.dir).toBe(getAuthVaultScopeDir(stateRoot, 'harness', 'codex', 'work'));
    expect(await resolveVaultAuthDir(stateRoot, 'harness', 'codex', 'work')).toBe(applied.dir);
    expect(await readAuthVaultHashes(stateRoot)).toEqual({
      'harness:codex:work': hashV1,
    });

    // No change -> rehash returns null
    expect(await rehashAppliedVaultBundle(stateRoot, 'harness', 'codex', 'work')).toBeNull();

    // Simulate CLI refreshing its OAuth token in-place
    await fs.writeFile(
      path.join(applied.dir, 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'tok-2', refresh_token: 'rt-2' } }),
    );
    const refreshed = await rehashAppliedVaultBundle(stateRoot, 'harness', 'codex', 'work');
    expect(refreshed).not.toBeNull();
    expect(refreshed!.contentHash).not.toBe(hashV1);
    expect(refreshed!.version).toBe(2);

    // Second rehash with no further change returns null (loop-safe)
    expect(await rehashAppliedVaultBundle(stateRoot, 'harness', 'codex', 'work')).toBeNull();

    // Applying a bundle without config.toml prunes stale config.toml
    const filesV3 = [filesV1[0]!];
    await applyAuthVaultBundle(stateRoot, {
      scopeType: 'harness',
      scopeKey: 'codex',
      cliProfile: 'work',
      contentHash: computeAuthBundleHash(filesV3),
      version: 3,
      files: filesV3,
    });
    await expect(fs.stat(path.join(applied.dir, 'config.toml'))).rejects.toThrow();

    // Remove cleans up directory and hash entry
    expect(await removeAuthVaultBundle(stateRoot, 'harness', 'codex', 'work')).toBe(true);
    expect(await resolveVaultAuthDir(stateRoot, 'harness', 'codex', 'work')).toBeNull();
    expect(await readAuthVaultHashes(stateRoot)).toEqual({});
  });

  it('rejects path traversal in applyAuthVaultBundle', async () => {
    const root = await makeTempDir('am-auth-trav-');
    await expect(
      applyAuthVaultBundle(root, {
        scopeType: 'harness',
        scopeKey: 'claude',
        cliProfile: '',
        contentHash: 'bad',
        version: 1,
        files: [{ relativePath: '../../outside.json', contentBase64: 'e30=' }],
      }),
    ).rejects.toThrow(/Unsafe relativePath/);
  });

  it('extracts companion stateDirs while skipping logs/caches/sqlite files', async () => {
    const root = await makeTempDir('am-auth-comp-');
    const homeDir = path.join(root, 'home');
    const stateRoot = path.join(root, 'state');
    await fs.mkdir(path.join(homeDir, '.aip', 'logs'), { recursive: true });
    await fs.writeFile(path.join(homeDir, '.aip', 'credentials.json'), '{"token":"abc"}');
    await fs.writeFile(path.join(homeDir, '.aip', 'logs', 'debug.log'), 'noisy log');
    await fs.writeFile(path.join(homeDir, '.aip', 'cache.sqlite'), 'sqlite-bytes');

    const res = await extractCompanionAuthBundle({
      scopeKey: 'aip',
      stateDirs: ['.aip'],
      stateRoot,
      homeDir,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.bundle.files.map((f) => f.relativePath)).toEqual(['.aip/credentials.json']);
  });

  it('extracts copilot v1 camelCase authTokens and aip .config/aip with 0700 dir permissions', async () => {
    const root = await makeTempDir('am-auth-v1-');
    const homeDir = path.join(root, 'home');
    const stateRoot = path.join(root, 'state');

    await fs.mkdir(path.join(homeDir, '.copilot'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.copilot', 'config.json'),
      JSON.stringify({
        firstLaunchAt: '2026-01-01T00:00:00Z',
        lastLoggedInUser: { host: 'https://github.com', login: 'CKingdon_bee' },
        loggedInUsers: [{ host: 'https://github.com', login: 'CKingdon_bee' }],
        authTokens: { 'https://github.com:CKingdon_bee': 'gho_test_token' },
      }),
    );

    const copilotRes = await extractHarnessAuthBundle({
      harness: 'copilot',
      stateRoot,
      homeDir,
      baseEnv: {},
      platform: 'linux',
    });
    expect(copilotRes.ok).toBe(true);
    if (!copilotRes.ok) return;
    expect(copilotRes.bundle.accountHint).toBe('CKingdon_bee');
    const cfgFile = copilotRes.bundle.files.find((f) => f.relativePath === 'config.json')!;
    const cfgJson = JSON.parse(Buffer.from(cfgFile.contentBase64, 'base64').toString('utf8'));
    expect(cfgJson.authTokens).toEqual({ 'https://github.com:CKingdon_bee': 'gho_test_token' });
    expect(cfgJson.firstLaunchAt).toBeUndefined();

    // aip companion includes .config/aip/session.json, skips locks, and applies with 0700
    await fs.mkdir(path.join(homeDir, '.config', 'aip'), { recursive: true });
    await fs.writeFile(path.join(homeDir, '.config', 'aip', 'session.json'), '{"access":"tok"}');
    await fs.writeFile(path.join(homeDir, '.config', 'aip', 'session.lock'), '');
    await fs.writeFile(path.join(homeDir, '.config', 'aip', 'update-check'), '123');

    const aipRes = await extractCompanionAuthBundle({
      scopeKey: 'aip',
      stateDirs: ['.aip'],
      stateRoot,
      homeDir,
    });
    expect(aipRes.ok).toBe(true);
    if (!aipRes.ok) return;
    expect(aipRes.bundle.files.map((f) => f.relativePath)).toEqual(['.config/aip/session.json']);

    const applied = await applyAuthVaultBundle(stateRoot, aipRes.bundle);
    if (process.platform !== 'win32') {
      const st = await fs.stat(path.join(applied.dir, '.config', 'aip'));
      expect(st.mode & 0o777).toBe(0o700);
    }

    const vaultEnv = await buildCompanionVaultEnv(stateRoot, ['aip'], {});
    expect(vaultEnv.XDG_CONFIG_HOME).toBe(path.join(applied.dir, '.config'));
  });

  it('auto-includes .config/aip for UUID scopeKey when binary is aip and prefers sourceDir over stale vault on re-login', async () => {
    const root = await makeTempDir('am-auth-aip-relogin-');
    const homeDir = path.join(root, 'home');
    const stateRoot = path.join(root, 'state');
    const companionUuid = '11111111-2222-4333-8444-555555555555';

    // 1. Seed a stale/expired vault bundle under the companion UUID
    const staleFiles = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from('{"access":"stale_expired_token"}').toString('base64'),
      },
    ];
    await applyAuthVaultBundle(stateRoot, {
      scopeType: 'companion',
      scopeKey: companionUuid,
      cliProfile: '',
      contentHash: computeAuthBundleHash(staleFiles),
      version: 1,
      files: staleFiles,
    });

    // 2. Fresh login writes new credentials to $HOME/.config/aip/session.json
    await fs.mkdir(path.join(homeDir, '.config', 'aip'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.config', 'aip', 'session.json'),
      '{"access":"fresh_login_token"}',
    );

    // 3. Extract with binary: 'aip', empty stateDirs, and sourceDir: homeDir
    const extracted = await extractCompanionAuthBundle({
      scopeKey: companionUuid,
      stateDirs: [],
      stateRoot,
      binary: 'aip',
      sourceDir: homeDir,
    });
    expect(extracted.ok).toBe(true);
    if (!extracted.ok) return;
    expect(extracted.bundle.files.map((f) => f.relativePath)).toEqual(['.config/aip/session.json']);
    const capturedJson = Buffer.from(extracted.bundle.files[0]!.contentBase64, 'base64').toString(
      'utf8',
    );
    expect(capturedJson).toContain('fresh_login_token');
    expect(capturedJson).not.toContain('stale_expired_token');
  });
});
