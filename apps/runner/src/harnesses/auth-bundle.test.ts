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
  quarantineCorruptAipSessionFiles,
  readAuthVaultHashes,
  rehashAppliedVaultBundle,
  removeAuthVaultBundle,
  resolveVaultAuthDir,
} from './auth-bundle.js';

function makeAipSessionJson(token: string): string {
  return JSON.stringify({
    access_token: token,
    refresh_token: `refresh_${token}`,
    expires_at: 4_102_444_800,
  });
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
    await fs.writeFile(path.join(homeDir, '.config', 'aip', 'session.json'), makeAipSessionJson('tok'));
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
        contentBase64: Buffer.from(makeAipSessionJson('stale_expired_token')).toString('base64'),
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
      makeAipSessionJson('fresh_login_token'),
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

describe('auth-bundle vault-managed file tracking and Windows aip storage', () => {
  async function readHashesEntry(stateRoot: string, key: string): Promise<Record<string, unknown>> {
    const raw = await fs.readFile(path.join(stateRoot, 'auth-vault', '.hashes.json'), 'utf8');
    return (JSON.parse(raw) as Record<string, Record<string, unknown>>)[key] ?? {};
  }

  it('preserves unmanaged CLI runtime files across applies and prunes only vault-managed files', async () => {
    const root = await makeTempDir('am-auth-runtime-');
    const stateRoot = path.join(root, 'state');

    const filesV1 = [
      {
        relativePath: 'oauth.token',
        contentBase64: Buffer.from('gho_token_v1').toString('base64'),
        mode: 0o600,
      },
    ];
    await applyAuthVaultBundle(stateRoot, {
      scopeType: 'harness',
      scopeKey: 'copilot',
      cliProfile: '',
      contentHash: computeAuthBundleHash(filesV1),
      version: 1,
      files: filesV1,
    });

    // Simulate Copilot CLI runtime state written directly into the vault scope dir
    const scopeDir = getAuthVaultScopeDir(stateRoot, 'harness', 'copilot', '');
    await fs.mkdir(path.join(scopeDir, 'session-state', 'sess-1'), { recursive: true });
    await fs.writeFile(
      path.join(scopeDir, 'session-state', 'sess-1', 'events.jsonl'),
      '{"event":"user_message"}\n',
    );
    await fs.writeFile(
      path.join(scopeDir, 'session-state', 'sess-1', 'workspace.yaml'),
      'workspace: sess-1\n',
    );

    // A newer bundle (token refresh) must not wipe the runtime files
    const filesV2 = [
      {
        relativePath: 'oauth.token',
        contentBase64: Buffer.from('gho_token_v2').toString('base64'),
        mode: 0o600,
      },
    ];
    await applyAuthVaultBundle(stateRoot, {
      scopeType: 'harness',
      scopeKey: 'copilot',
      cliProfile: '',
      contentHash: computeAuthBundleHash(filesV2),
      version: 2,
      files: filesV2,
    });

    expect(
      await fs.readFile(path.join(scopeDir, 'session-state', 'sess-1', 'events.jsonl'), 'utf8'),
    ).toContain('user_message');
    await expect(
      fs.stat(path.join(scopeDir, 'session-state', 'sess-1', 'workspace.yaml')),
    ).resolves.toBeDefined();
    expect(await fs.readFile(path.join(scopeDir, 'oauth.token'), 'utf8')).toBe('gho_token_v2');

    const entry = await readHashesEntry(stateRoot, 'harness:copilot:');
    expect(entry.managedFiles).toEqual(['oauth.token']);
  });

  it('skips pruning once on first upgrade when managedFiles is absent, then records it', async () => {
    const root = await makeTempDir('am-auth-upgrade-');
    const stateRoot = path.join(root, 'state');

    // Legacy state: hashes entry without managedFiles (pre-upgrade runner)
    const vaultRoot = path.join(stateRoot, 'auth-vault');
    await fs.mkdir(vaultRoot, { recursive: true });
    await fs.writeFile(
      path.join(vaultRoot, '.hashes.json'),
      JSON.stringify({
        'harness:codex:': {
          contentHash: 'legacy-hash',
          version: 3,
          accountHint: null,
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      }),
    );
    const scopeDir = getAuthVaultScopeDir(stateRoot, 'harness', 'codex', '');
    await fs.mkdir(path.join(scopeDir, 'rollouts'), { recursive: true });
    await fs.writeFile(path.join(scopeDir, 'rollouts', 'rollout-1.jsonl'), '{"rollout":true}\n');
    await fs.writeFile(path.join(scopeDir, 'auth.json'), '{"tokens":{"access_token":"old"}}');

    const files = [
      {
        relativePath: 'auth.json',
        contentBase64: Buffer.from('{"tokens":{"access_token":"new"}}').toString('base64'),
        mode: 0o600,
      },
    ];
    await applyAuthVaultBundle(stateRoot, {
      scopeType: 'harness',
      scopeKey: 'codex',
      cliProfile: '',
      contentHash: computeAuthBundleHash(files),
      version: 4,
      files,
    });

    // The unmanaged rollout must survive the first upgrade apply...
    expect(await fs.readFile(path.join(scopeDir, 'rollouts', 'rollout-1.jsonl'), 'utf8')).toContain(
      'rollout',
    );
    // ...and managedFiles is now recorded for subsequent syncs
    const entry = await readHashesEntry(stateRoot, 'harness:codex:');
    expect(entry.managedFiles).toEqual(['auth.json']);
    expect(entry.version).toBe(4);
  });

  it('rehash preserves managedFiles so later applies still prune removed auth files', async () => {
    const root = await makeTempDir('am-auth-rehash-');
    const stateRoot = path.join(root, 'state');

    const filesV1 = [
      {
        relativePath: 'auth.json',
        contentBase64: Buffer.from('{"tokens":{"access_token":"tok-1"}}').toString('base64'),
        mode: 0o600,
      },
      {
        relativePath: 'config.toml',
        contentBase64: Buffer.from('model = "gpt-5"\n').toString('base64'),
        mode: 0o600,
      },
    ];
    await applyAuthVaultBundle(stateRoot, {
      scopeType: 'harness',
      scopeKey: 'codex',
      cliProfile: '',
      contentHash: computeAuthBundleHash(filesV1),
      version: 1,
      files: filesV1,
    });

    const scopeDir = getAuthVaultScopeDir(stateRoot, 'harness', 'codex', '');
    await fs.writeFile(path.join(scopeDir, 'session-state.jsonl'), '{"kept":true}\n');

    // In-place OAuth token refresh detected via rehash
    await fs.writeFile(
      path.join(scopeDir, 'auth.json'),
      '{"tokens":{"access_token":"tok-refreshed"}}',
    );
    const refreshed = await rehashAppliedVaultBundle(stateRoot, 'harness', 'codex', '');
    expect(refreshed).not.toBeNull();

    const afterRehash = await readHashesEntry(stateRoot, 'harness:codex:');
    expect(afterRehash.managedFiles).toEqual(['auth.json', 'config.toml']);

    // Newer bundle without config.toml: managed config.toml is pruned, runtime file kept
    const filesV2 = [
      {
        relativePath: 'auth.json',
        contentBase64: Buffer.from('{"tokens":{"access_token":"tok-2"}}').toString('base64'),
        mode: 0o600,
      },
    ];
    await applyAuthVaultBundle(stateRoot, {
      scopeType: 'harness',
      scopeKey: 'codex',
      cliProfile: '',
      contentHash: computeAuthBundleHash(filesV2),
      version: 2,
      files: filesV2,
    });
    await expect(fs.stat(path.join(scopeDir, 'config.toml'))).rejects.toThrow();
    expect(await fs.readFile(path.join(scopeDir, 'session-state.jsonl'), 'utf8')).toContain(
      'kept',
    );
  });

  it('normalizes Windows %APPDATA%\\aip into .config/aip/* when extracting aip bundles', async () => {
    const root = await makeTempDir('am-auth-win-extract-');
    const homeDir = path.join(root, 'home');
    const stateRoot = path.join(root, 'state');
    const appDataDir = path.join(root, 'appdata');

    // Windows layout: credentials live in %APPDATA%\aip; ~/.config/aip is absent
    await fs.mkdir(path.join(homeDir, '.aip'), { recursive: true });
    await fs.mkdir(path.join(appDataDir, 'aip'), { recursive: true });
    await fs.writeFile(path.join(homeDir, '.aip', 'old.json'), '{"stale":true}');
    await fs.writeFile(
      path.join(appDataDir, 'aip', 'session.json'),
      makeAipSessionJson('windows_token'),
    );

    const res = await extractCompanionAuthBundle({
      scopeKey: 'aip',
      stateDirs: ['.aip'],
      stateRoot,
      homeDir,
      binary: 'aip',
      platform: 'win32',
      appDataDir,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.bundle.files.map((f) => f.relativePath)).toContain('.config/aip/session.json');
    const sessionFile = res.bundle.files.find((f) => f.relativePath === '.config/aip/session.json')!;
    expect(Buffer.from(sessionFile.contentBase64, 'base64').toString('utf8')).toContain(
      'windows_token',
    );
  });

  it('rehashes companion aip bundles after in-place token rotation in the vault dir (linux)', async () => {
    const root = await makeTempDir('am-auth-comp-rehash-');
    const stateRoot = path.join(root, 'state');
    const companionUuid = '33333333-4444-4555-8666-777777777777';

    const filesV1 = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('vault_token_v1')).toString('base64'),
        mode: 0o600,
      },
    ];
    const applied = await applyAuthVaultBundle(stateRoot, {
      scopeType: 'companion',
      scopeKey: companionUuid,
      cliProfile: '',
      contentHash: computeAuthBundleHash(filesV1),
      version: 1,
      files: filesV1,
    });

    // No change -> null
    expect(
      await rehashAppliedVaultBundle(stateRoot, 'companion', companionUuid, '', [], {
        companionBinary: 'aip',
        platform: 'linux',
      }),
    ).toBeNull();

    // aip rotates its OAuth token in-place inside the vault .config dir
    await fs.writeFile(
      path.join(applied.dir, '.config', 'aip', 'session.json'),
      makeAipSessionJson('rotated_token_v2'),
    );
    const refreshed = await rehashAppliedVaultBundle(
      stateRoot,
      'companion',
      companionUuid,
      '',
      [],
      { companionBinary: 'aip', platform: 'linux' },
    );
    expect(refreshed).not.toBeNull();
    expect(refreshed!.contentHash).not.toBe(computeAuthBundleHash(filesV1));
    expect(refreshed!.version).toBe(2);
    expect(refreshed!.files.map((f) => f.relativePath)).toEqual(['.config/aip/session.json']);
    expect(
      Buffer.from(refreshed!.files[0]!.contentBase64, 'base64').toString('utf8'),
    ).toContain('rotated_token_v2');

    // Second rehash with no further change is loop-safe
    expect(
      await rehashAppliedVaultBundle(stateRoot, 'companion', companionUuid, '', [], {
        companionBinary: 'aip',
        platform: 'linux',
      }),
    ).toBeNull();
  });

  it('reads rotated %APPDATA%\\aip credentials back into the vault dir on win32 rehash', async () => {
    const root = await makeTempDir('am-auth-comp-win-rehash-');
    const stateRoot = path.join(root, 'state');
    const appDataDir = path.join(root, 'appdata');
    const companionUuid = '44444444-5555-4666-8777-888888888888';

    const filesV1 = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('mirror_token_v1')).toString('base64'),
        mode: 0o600,
      },
    ];
    const applied = await applyAuthVaultBundle(
      stateRoot,
      {
        scopeType: 'companion',
        scopeKey: companionUuid,
        cliProfile: '',
        contentHash: computeAuthBundleHash(filesV1),
        version: 1,
        files: filesV1,
      },
      { platform: 'win32', appDataDir },
    );
    // The apply mirrored the bundle into %APPDATA%\aip
    expect(await fs.readFile(path.join(appDataDir, 'aip', 'session.json'), 'utf8')).toContain(
      'mirror_token_v1',
    );

    // aip.exe rotates its refresh token in %APPDATA%\aip (newer than the vault copy)
    await new Promise((r) => setTimeout(r, 10));
    await fs.writeFile(
      path.join(appDataDir, 'aip', 'session.json'),
      makeAipSessionJson('rotated_windows_token_v2'),
    );

    const refreshed = await rehashAppliedVaultBundle(
      stateRoot,
      'companion',
      companionUuid,
      '',
      [],
      { companionBinary: 'aip', platform: 'win32', appDataDir },
    );
    expect(refreshed).not.toBeNull();
    expect(refreshed!.contentHash).not.toBe(computeAuthBundleHash(filesV1));
    expect(
      Buffer.from(refreshed!.files[0]!.contentBase64, 'base64').toString('utf8'),
    ).toContain('rotated_windows_token_v2');

    // The rotated credential was synced back into the vault dir
    expect(
      await fs.readFile(path.join(applied.dir, '.config', 'aip', 'session.json'), 'utf8'),
    ).toContain('rotated_windows_token_v2');

    // Loop-safe: no further change -> null
    expect(
      await rehashAppliedVaultBundle(stateRoot, 'companion', companionUuid, '', [], {
        companionBinary: 'aip',
        platform: 'win32',
        appDataDir,
      }),
    ).toBeNull();
  });

  it('does not read back %APPDATA%\\aip on non-win32 platforms even when appDataDir is set', async () => {
    const root = await makeTempDir('am-auth-comp-win-skip-');
    const stateRoot = path.join(root, 'state');
    const appDataDir = path.join(root, 'appdata');
    const companionUuid = '55555555-6666-4777-8888-999999999999';

    const filesV1 = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('linux_token')).toString('base64'),
        mode: 0o600,
      },
    ];
    const applied = await applyAuthVaultBundle(stateRoot, {
      scopeType: 'companion',
      scopeKey: companionUuid,
      cliProfile: '',
      contentHash: computeAuthBundleHash(filesV1),
      version: 1,
      files: filesV1,
    });

    // A stale/newer-looking APPDATA mirror must be ignored on Linux
    await fs.mkdir(path.join(appDataDir, 'aip'), { recursive: true });
    await fs.writeFile(
      path.join(appDataDir, 'aip', 'session.json'),
      makeAipSessionJson('stale_windows_token'),
    );

    const refreshed = await rehashAppliedVaultBundle(
      stateRoot,
      'companion',
      companionUuid,
      '',
      [],
      { companionBinary: 'aip', platform: 'linux', appDataDir },
    );
    expect(refreshed).toBeNull();
    expect(
      await fs.readFile(path.join(applied.dir, '.config', 'aip', 'session.json'), 'utf8'),
    ).toContain('linux_token');
  });

  it('tightens pre-existing unmanaged 0660 files in companion vault dir and native mirror dir on POSIX apply', async () => {
    if (process.platform === 'win32') return;
    const root = await makeTempDir('am-auth-lock-chmod-');
    const stateRoot = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    const scopeDir = getAuthVaultScopeDir(stateRoot, 'companion', 'aip-lock-1', 'default');
    const vaultAipDir = path.join(scopeDir, '.config', 'aip');
    const mirrorAipDir = path.join(homeDir, '.config', 'aip');

    await fs.mkdir(vaultAipDir, { recursive: true });
    await fs.mkdir(mirrorAipDir, { recursive: true });
    const vaultLock = path.join(vaultAipDir, 'session.lock');
    const vaultUpdate = path.join(vaultAipDir, 'update-check');
    const mirrorLock = path.join(mirrorAipDir, 'session.lock');
    for (const f of [vaultLock, vaultUpdate, mirrorLock]) {
      await fs.writeFile(f, '');
      await fs.chmod(f, 0o660);
    }

    const files = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('fresh')).toString('base64'),
        mode: 0o600,
      },
    ];
    await applyAuthVaultBundle(
      stateRoot,
      {
        scopeType: 'companion',
        scopeKey: 'aip-lock-1',
        cliProfile: 'default',
        contentHash: computeAuthBundleHash(files),
        version: 1,
        files,
      },
      { platform: 'linux', homeDir },
    );

    expect((await fs.stat(vaultLock)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(vaultUpdate)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(mirrorLock)).mode & 0o777).toBe(0o600);
  });

  it('mirrors companion .config/aip bundles to %APPDATA%\\aip and tightens ACLs on win32 apply', async () => {
    const root = await makeTempDir('am-auth-win-apply-');
    const stateRoot = path.join(root, 'state');
    const appDataDir = path.join(root, 'appdata');

    const files = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('vault_token')).toString('base64'),
        mode: 0o600,
      },
    ];
    const calls: string[][] = [];
    const applied = await applyAuthVaultBundle(
      stateRoot,
      {
        scopeType: 'companion',
        scopeKey: 'aip-1',
        cliProfile: '',
        contentHash: computeAuthBundleHash(files),
        version: 1,
        files,
      },
      {
        platform: 'win32',
        appDataDir,
        execFn: async (command, args) => {
          calls.push([command, ...args]);
          return { exitCode: 0 };
        },
      },
    );

    expect(
      await fs.readFile(path.join(appDataDir, 'aip', 'session.json'), 'utf8'),
    ).toContain('vault_token');
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe('icacls');
    expect(calls[0]!.slice(1, 3)).toEqual([
      path.join(appDataDir, 'aip'),
      '/inheritance:r',
    ]);
    expect(calls[0]![3]).toBe('/grant:r');
    expect(calls[0]![4]).toMatch(/:\(OI\)\(CI\)F$/);
    expect(applied.applied).toBe(true);
  });

  it('prefers %APPDATA%\\aip over stale ~/.config/aip on win32 native capture and emits baseVersion on rehash', async () => {
    const root = await makeTempDir('am-auth-native-win-');
    const homeDir = path.join(root, 'home');
    const stateRoot = path.join(root, 'state');
    const appDataDir = path.join(root, 'appdata');

    // Both stale ~/.config/aip and fresh %APPDATA%\aip exist
    await fs.mkdir(path.join(homeDir, '.config', 'aip'), { recursive: true });
    await fs.writeFile(
      path.join(homeDir, '.config', 'aip', 'session.json'),
      makeAipSessionJson('stale_dot_config'),
    );
    await fs.mkdir(path.join(appDataDir, 'aip'), { recursive: true });
    await fs.writeFile(
      path.join(appDataDir, 'aip', 'session.json'),
      makeAipSessionJson('fresh_appdata'),
    );

    const extracted = await extractCompanionAuthBundle({
      scopeKey: 'aip-uuid',
      stateDirs: ['.aip'],
      stateRoot,
      homeDir,
      binary: 'aip',
      platform: 'win32',
      sourcePreference: 'native',
      appDataDir,
    });
    expect(extracted.ok).toBe(true);
    if (!extracted.ok) return;
    const text = Buffer.from(extracted.bundle.files[0]!.contentBase64, 'base64').toString('utf8');
    expect(text).toContain('fresh_appdata');

    // Applying with explicit xdgConfigHome mirrors on Linux and tracks baseVersion on rehash
    const xdgDir = path.join(root, 'xdg');
    const applied = await applyAuthVaultBundle(
      stateRoot,
      { ...extracted.bundle, version: 4 },
      { platform: 'linux', xdgConfigHome: xdgDir },
    );
    expect(await fs.readFile(path.join(xdgDir, 'aip', 'session.json'), 'utf8')).toContain(
      'fresh_appdata',
    );
    await fs.writeFile(
      path.join(applied.dir, '.config', 'aip', 'session.json'),
      makeAipSessionJson('rotated_v5'),
    );
    const refreshed = await rehashAppliedVaultBundle(
      stateRoot,
      'companion',
      'aip-uuid',
      '',
      ['.aip'],
      { companionBinary: 'aip', platform: 'linux' },
    );
    expect(refreshed?.baseVersion).toBe(4);
    expect(refreshed?.version).toBe(5);
  });

  it('surfaces win32 mirror ACL failures instead of silently marking synced', async () => {
    const root = await makeTempDir('am-auth-win-acl-fail-');
    const stateRoot = path.join(root, 'state');
    const appDataDir = path.join(root, 'appdata');
    const files = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('tok')).toString('base64'),
        mode: 0o600,
      },
    ];
    await expect(
      applyAuthVaultBundle(
        stateRoot,
        {
          scopeType: 'companion',
          scopeKey: 'aip-1',
          cliProfile: '',
          contentHash: computeAuthBundleHash(files),
          version: 1,
          files,
        },
        {
          platform: 'win32',
          appDataDir,
          execFn: async () => ({ exitCode: 1, stderr: 'access denied' }),
        },
      ),
    ).rejects.toThrow(/Failed to tighten NTFS ACLs/);
    expect(await readAuthVaultHashes(stateRoot)).toEqual({});
  });

  it('keeps scopeDir at the previous version on mirror failure and removes mirroredFiles on removeAuthVaultBundle', async () => {
    const root = await makeTempDir('am-auth-atomic-clear-');
    const stateRoot = path.join(root, 'state');
    const appDataDir = path.join(root, 'appdata');
    const filesV1 = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('v1_ok')).toString('base64'),
        mode: 0o600,
      },
    ];
    const hashV1 = computeAuthBundleHash(filesV1);
    const applied = await applyAuthVaultBundle(
      stateRoot,
      {
        scopeType: 'companion',
        scopeKey: 'aip-atomic',
        cliProfile: '',
        contentHash: hashV1,
        version: 1,
        files: filesV1,
      },
      { platform: 'win32', appDataDir, execFn: async () => ({ exitCode: 0 }) },
    );

    // Second apply fails during mirror ACL tightening -> scopeDir must still hold v1
    const filesV2 = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('v2_bad_mirror')).toString('base64'),
        mode: 0o600,
      },
    ];
    await expect(
      applyAuthVaultBundle(
        stateRoot,
        {
          scopeType: 'companion',
          scopeKey: 'aip-atomic',
          cliProfile: '',
          contentHash: computeAuthBundleHash(filesV2),
          version: 2,
          files: filesV2,
        },
        { platform: 'win32', appDataDir, execFn: async () => ({ exitCode: 1, stderr: 'denied' }) },
      ),
    ).rejects.toThrow(/Failed to tighten NTFS ACLs/);

    expect(
      await fs.readFile(path.join(applied.dir, '.config', 'aip', 'session.json'), 'utf8'),
    ).toContain('v1_ok');
    expect(await readAuthVaultHashes(stateRoot)).toEqual({
      'companion:aip-atomic:': hashV1,
    });
    expect(
      await rehashAppliedVaultBundle(stateRoot, 'companion', 'aip-atomic', '', ['.aip'], {
        companionBinary: 'aip',
        platform: 'linux',
      }),
    ).toBeNull();

    // removeAuthVaultBundle must also delete the mirrored native file
    expect(
      await removeAuthVaultBundle(stateRoot, 'companion', 'aip-atomic', '', {
        platform: 'win32',
        appDataDir,
      }),
    ).toBe(true);
    await expect(fs.stat(path.join(appDataDir, 'aip', 'session.json'))).rejects.toThrow();

    // POSIX mirror cleanup on removeAuthVaultBundle
    const xdgDir = path.join(root, 'xdg');
    await applyAuthVaultBundle(
      stateRoot,
      {
        scopeType: 'companion',
        scopeKey: 'aip-posix',
        cliProfile: '',
        contentHash: hashV1,
        version: 1,
        files: filesV1,
      },
      { platform: 'linux', xdgConfigHome: xdgDir },
    );
    expect(await fs.stat(path.join(xdgDir, 'aip', 'session.json'))).toBeDefined();
    await removeAuthVaultBundle(stateRoot, 'companion', 'aip-posix', '', {
      platform: 'linux',
      xdgConfigHome: xdgDir,
    });
    await expect(fs.stat(path.join(xdgDir, 'aip', 'session.json'))).rejects.toThrow();
  });

  it('hardens setgid/group-writable auth-vault ancestor dirs to 0700 on apply', async () => {
    if (process.platform === 'win32') return;
    const root = await makeTempDir('am-auth-harden-');
    const stateRoot = path.join(root, 'state');
    const vaultRoot = path.join(stateRoot, 'auth-vault');
    const companionDir = path.join(vaultRoot, 'companion');
    const scopeDir = getAuthVaultScopeDir(stateRoot, 'companion', 'aip-hardening', '');

    // Simulate the Kubernetes fsGroup mount pathology: the PVC state root is
    // group-writable (2775) and setgid inheritance leaves the pre-existing
    // auth-vault chain group-writable at 2770. `aip` rejects credential
    // storage when any ancestor is group/world-writable without the sticky
    // bit, so every dir in the vault chain must end up 0700 after apply.
    await fs.mkdir(companionDir, { recursive: true });
    await fs.chmod(stateRoot, 0o2775);
    await fs.chmod(vaultRoot, 0o2770);
    await fs.chmod(companionDir, 0o2770);

    const files = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('tok')).toString('base64'),
        mode: 0o600,
      },
    ];
    const applied = await applyAuthVaultBundle(stateRoot, {
      scopeType: 'companion',
      scopeKey: 'aip-hardening',
      cliProfile: '',
      contentHash: computeAuthBundleHash(files),
      version: 1,
      files,
    });
    expect(applied.dir).toBe(scopeDir);

    const chainDirs = [
      vaultRoot,
      companionDir,
      scopeDir,
      path.join(scopeDir, '.config'),
      path.join(scopeDir, '.config', 'aip'),
    ];
    for (const dir of chainDirs) {
      const st = await fs.stat(dir);
      // 0o7777 also catches a lingering setgid (0o2000) bit.
      expect(st.mode & 0o7777, `dir mode for ${dir}`).toBe(0o700);
    }

    // Credential file modes from the bundle are preserved (0600, not 0700).
    const fileSt = await fs.stat(path.join(scopeDir, '.config', 'aip', 'session.json'));
    expect(fileSt.mode & 0o777).toBe(0o600);
  });

  it('never falls back to process.env.APPDATA on win32 when appDataDir is omitted', async () => {
    const root = await makeTempDir('am-auth-no-appdata-fallback-');
    const stateRoot = path.join(root, 'state');
    const ambientAppData = path.join(root, 'ambient-appdata');
    await fs.mkdir(path.join(ambientAppData, 'aip'), { recursive: true });
    await fs.writeFile(
      path.join(ambientAppData, 'aip', 'session.json'),
      makeAipSessionJson('real_host_token'),
    );

    const prevAppData = process.env.APPDATA;
    process.env.APPDATA = ambientAppData;
    try {
      const files = [
        {
          relativePath: '.config/aip/session.json',
          contentBase64: Buffer.from(makeAipSessionJson('test_bundle_token')).toString('base64'),
          mode: 0o600,
        },
      ];
      await applyAuthVaultBundle(
        stateRoot,
        {
          scopeType: 'companion',
          scopeKey: 'aip-iso',
          cliProfile: '',
          contentHash: computeAuthBundleHash(files),
          version: 1,
          files,
        },
        { platform: 'win32' },
      );

      // Ambient %APPDATA%\aip\session.json MUST remain untouched
      expect(
        await fs.readFile(path.join(ambientAppData, 'aip', 'session.json'), 'utf8'),
      ).toContain('real_host_token');

      // rehashAppliedVaultBundle with no appDataDir must NOT read ambient %APPDATA%
      expect(
        await rehashAppliedVaultBundle(stateRoot, 'companion', 'aip-iso', '', ['.aip'], {
          companionBinary: 'aip',
          platform: 'win32',
        }),
      ).toBeNull();

      // extractCompanionAuthBundle with no appDataDir must NOT read ambient %APPDATA%
      const emptyHome = path.join(root, 'empty-home');
      await fs.mkdir(emptyHome, { recursive: true });
      const extracted = await extractCompanionAuthBundle({
        scopeKey: 'aip-iso',
        stateDirs: ['.aip'],
        stateRoot,
        homeDir: emptyHome,
        sourcePreference: 'native',
        binary: 'aip',
        platform: 'win32',
      });
      expect(extracted.ok).toBe(false);

      // removeAuthVaultBundle with no appDataDir must NOT delete ambient %APPDATA%
      await removeAuthVaultBundle(stateRoot, 'companion', 'aip-iso', '', { platform: 'win32' });
      expect(
        await fs.readFile(path.join(ambientAppData, 'aip', 'session.json'), 'utf8'),
      ).toContain('real_host_token');
    } finally {
      process.env.APPDATA = prevAppData;
    }
  });

  it('rejects corrupt, signed_out, and revoked aip sessions at every boundary', async () => {
    const root = await makeTempDir('am-auth-aip-validate-');
    const stateRoot = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    const appDataDir = path.join(root, 'appdata');
    await fs.mkdir(path.join(homeDir, '.config', 'aip'), { recursive: true });
    await fs.mkdir(path.join(appDataDir, 'aip'), { recursive: true });

    const invalidPayloads = [
      '{"access":"v3"}',
      '{}',
      JSON.stringify({
        credential_store: { version: 1, state: 'signed_out' },
        access_token: '',
        refresh_token: '',
        expires_at: 0,
      }),
      JSON.stringify({
        access_token: 'revoked',
        refresh_token: '',
        expires_at: 0,
      }),
    ];

    for (const payload of invalidPayloads) {
      const files = [
        {
          relativePath: '.config/aip/session.json',
          contentBase64: Buffer.from(payload).toString('base64'),
          mode: 0o600,
        },
      ];
      await expect(
        applyAuthVaultBundle(stateRoot, {
          scopeType: 'companion',
          scopeKey: 'aip-invalid',
          cliProfile: '',
          contentHash: computeAuthBundleHash(files),
          version: 1,
          files,
        }),
      ).rejects.toThrow(/Invalid auth bundle/);

      await fs.writeFile(path.join(homeDir, '.config', 'aip', 'session.json'), payload);
      const extracted = await extractCompanionAuthBundle({
        scopeKey: 'aip-invalid',
        stateDirs: [],
        stateRoot,
        homeDir,
        sourcePreference: 'native',
        binary: 'aip',
      });
      expect(extracted.ok).toBe(false);
    }

    // Valid vault copy must never be overwritten by corrupt %APPDATA% during win32 rehash
    const validFiles = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('healthy_v1')).toString('base64'),
        mode: 0o600,
      },
    ];
    const applied = await applyAuthVaultBundle(
      stateRoot,
      {
        scopeType: 'companion',
        scopeKey: 'aip-win-guard',
        cliProfile: '',
        contentHash: computeAuthBundleHash(validFiles),
        version: 1,
        files: validFiles,
      },
      { platform: 'win32', appDataDir },
    );
    await new Promise((r) => setTimeout(r, 10));
    await fs.writeFile(path.join(appDataDir, 'aip', 'session.json'), '{"access":"v3"}');
    expect(
      await rehashAppliedVaultBundle(stateRoot, 'companion', 'aip-win-guard', '', [], {
        companionBinary: 'aip',
        platform: 'win32',
        appDataDir,
      }),
    ).toBeNull();
    expect(
      await fs.readFile(path.join(applied.dir, '.config', 'aip', 'session.json'), 'utf8'),
    ).toContain('healthy_v1');
  });

  it('quarantines corrupt session.json files while preserving valid and clean signed_out files', async () => {
    const root = await makeTempDir('am-auth-quarantine-');
    const stateRoot = path.join(root, 'state');
    const homeDir = path.join(root, 'home');
    const xdgDir = path.join(root, 'xdg');
    const companionUuid = '88888888-9999-4aaa-bbbb-cccccccccccc';
    const vaultAipDir = path.join(
      getAuthVaultScopeDir(stateRoot, 'companion', companionUuid, ''),
      '.config',
      'aip',
    );
    await fs.mkdir(path.join(xdgDir, 'aip'), { recursive: true });
    await fs.mkdir(path.join(homeDir, '.config', 'aip'), { recursive: true });
    await fs.mkdir(path.join(stateRoot, '.config', 'aip'), { recursive: true });
    await fs.mkdir(vaultAipDir, { recursive: true });

    const corruptXdg = path.join(xdgDir, 'aip', 'session.json');
    const corruptPvc = path.join(stateRoot, '.config', 'aip', 'session.json');
    const signedOutHome = path.join(homeDir, '.config', 'aip', 'session.json');
    const validVault = path.join(vaultAipDir, 'session.json');

    await fs.writeFile(corruptXdg, '{"access":"v3"}');
    await fs.writeFile(corruptPvc, '{broken');
    await fs.writeFile(
      signedOutHome,
      JSON.stringify({
        credential_store: { version: 1, state: 'signed_out' },
        access_token: '',
        refresh_token: '',
        expires_at: 0,
      }),
    );
    await fs.writeFile(validVault, makeAipSessionJson('valid_keep'));

    const res = await quarantineCorruptAipSessionFiles({
      stateRoot,
      companionKeys: [companionUuid],
      platform: 'linux',
      xdgConfigHome: xdgDir,
      homeDir,
    });
    expect(res.quarantinedPaths).toHaveLength(2);
    expect(res.quarantinedPaths).toContain(path.resolve(corruptXdg));
    expect(res.quarantinedPaths).toContain(path.resolve(corruptPvc));
    await expect(fs.stat(corruptXdg)).rejects.toThrow();
    await expect(fs.stat(corruptPvc)).rejects.toThrow();
    expect(await fs.readFile(signedOutHome, 'utf8')).toContain('signed_out');
    expect(await fs.readFile(validVault, 'utf8')).toContain('valid_keep');
  });

  it('prunes $STATE_ROOT/.config/aip on removeAuthVaultBundle and mirrors POSIX rotations back', async () => {
    if (process.platform === 'win32') return;
    const root = await makeTempDir('am-auth-posix-pvc-');
    const stateRoot = path.join(root, 'state');
    const xdgDir = path.join(root, 'xdg');
    await fs.mkdir(path.join(stateRoot, '.config', 'aip'), { recursive: true });
    await fs.writeFile(
      path.join(stateRoot, '.config', 'aip', 'session.json'),
      makeAipSessionJson('pvc_stale'),
    );

    const files = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(makeAipSessionJson('v1_posix')).toString('base64'),
        mode: 0o600,
      },
    ];
    const applied = await applyAuthVaultBundle(
      stateRoot,
      {
        scopeType: 'companion',
        scopeKey: 'aip-posix-mirror',
        cliProfile: '',
        contentHash: computeAuthBundleHash(files),
        version: 1,
        files,
      },
      { platform: 'linux', xdgConfigHome: xdgDir },
    );

    await fs.writeFile(
      path.join(applied.dir, '.config', 'aip', 'session.json'),
      makeAipSessionJson('v2_posix_rotated'),
    );
    const refreshed = await rehashAppliedVaultBundle(
      stateRoot,
      'companion',
      'aip-posix-mirror',
      '',
      ['.aip'],
      { companionBinary: 'aip', platform: 'linux', xdgConfigHome: xdgDir },
    );
    expect(refreshed).not.toBeNull();
    expect(await fs.readFile(path.join(xdgDir, 'aip', 'session.json'), 'utf8')).toContain(
      'v2_posix_rotated',
    );

    await removeAuthVaultBundle(stateRoot, 'companion', 'aip-posix-mirror', '', {
      platform: 'linux',
      xdgConfigHome: xdgDir,
    });
    await expect(fs.stat(path.join(xdgDir, 'aip', 'session.json'))).rejects.toThrow();
    await expect(
      fs.stat(path.join(stateRoot, '.config', 'aip', 'session.json')),
    ).rejects.toThrow();
  });
});
