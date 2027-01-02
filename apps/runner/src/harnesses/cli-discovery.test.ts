import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyAuthVaultBundle, computeAuthBundleHash, getAuthVaultScopeDir } from './auth-bundle.js';
import {
  CLAUDE_CLI_ALIASES,
  buildCliLoginLaunchSpec,
  buildCompanionLoginLaunchSpec,
  buildHarnessAuthEnv,
  checkCliAuthStatus,
  checkCompanionAuthStatus,
  checkCompanionsAuthStatus,
  clearAipContextWindowCache,
  clearDiscoveredModelContextWindowCache,
  discoverCliModels,
  discoverCopilotModelsViaAcp,
  extractContextWindowTokens,
  getDiscoveredModelContextWindow,
  parseAgyModelsOutput,
  parseApiModelsPayload,
  parseCodexModelsOutput,
  parseCompanionModelsOutput,
  parseCopilotAcpModels,
  parseCopilotConfigModels,
  recordDiscoveredModelContextWindows,
  resolveAipModelContextWindows,
  restoreExtraStateDirs,
  syncCliAuthState,
  tightenAipCredentialDirs,
  tightenSensitiveDirPermissions,
  type ExecFileFn,
} from './cli-discovery.js';

async function writeCrossPlatformNodeStub(
  dir: string,
  name: string,
  jsBody: string,
): Promise<string> {
  if (process.platform === 'win32') {
    const scriptPath = path.join(dir, `${name}.cjs`);
    const cmdPath = path.join(dir, `${name}.cmd`);
    await fs.writeFile(scriptPath, jsBody, 'utf8');
    await fs.writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.cjs" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const binPath = path.join(dir, name);
  await fs.writeFile(binPath, `#!${process.execPath}\n${jsBody}`, {
    encoding: 'utf8',
    mode: 0o755,
  });
  await fs.chmod(binPath, 0o755);
  return binPath;
}

describe('CLI auth status, model discovery & interactive login specs', () => {
  let rootDir: string;
  let stateDir: string;
  let fakeHomeDir: string;
  // Stub binaries must live outside the repo: the workspace package.json sets
  // `"type": "module"`, which would force CJS `require`-based stubs into ESM scope.
  let stubTmpDirs: string[] = [];

  beforeEach(async () => {
    clearAipContextWindowCache();
    clearDiscoveredModelContextWindowCache();
    stubTmpDirs = [];
    rootDir = path.resolve(
      process.cwd(),
      `.test-tmp-cli-discovery-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    stateDir = path.join(rootDir, 'state');
    fakeHomeDir = path.join(rootDir, 'home');
    await Promise.all([
      fs.mkdir(stateDir, { recursive: true }),
      fs.mkdir(fakeHomeDir, { recursive: true }),
    ]);
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
    await Promise.all(
      stubTmpDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
  });

  it('buildHarnessAuthEnv builds per-harness auth/profile isolation matching adapters', async () => {
    const copilotEnv = await buildHarnessAuthEnv({
      harness: 'copilot',
      stateRoot: stateDir,
      baseEnv: {
        GH_TOKEN: 'ghp_classic_pat_123',
        GITHUB_TOKEN: 'ghp_classic_pat_456',
        COPILOT_GITHUB_TOKEN: 'ghp_classic_pat_789',
      },
    });
    expect(copilotEnv.GH_TOKEN).toBeUndefined();
    expect(copilotEnv.GITHUB_TOKEN).toBeUndefined();
    expect(copilotEnv.COPILOT_GITHUB_TOKEN).toBeUndefined();
    expect(copilotEnv.GH_CONFIG_DIR).toContain(stateDir);

    const claudeDefault = await buildHarnessAuthEnv({
      harness: 'claude',
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir },
    });
    expect(claudeDefault.CLAUDE_CONFIG_DIR).toBeUndefined();

    const claudeProfile = await buildHarnessAuthEnv({
      harness: 'claude',
      cliProfile: 'work-acct',
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir },
    });
    expect(claudeProfile.CLAUDE_CONFIG_DIR).toBe(path.join(stateDir, 'claude', 'work-acct'));

    const codexProfile = await buildHarnessAuthEnv({
      harness: 'codex',
      cliProfile: 'codex-pro',
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir },
    });
    expect(codexProfile.CODEX_HOME).toBe(path.join(stateDir, 'codex', 'codex-pro'));

    const agyDefault = await buildHarnessAuthEnv({
      harness: 'agy',
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir, XDG_CONFIG_HOME: path.join(fakeHomeDir, '.config') },
    });
    expect(agyDefault.HOME).toBe(fakeHomeDir);
    expect(agyDefault.XDG_CONFIG_HOME).toBe(path.join(fakeHomeDir, '.config'));

    const agyProfile = await buildHarnessAuthEnv({
      harness: 'agy',
      cliProfile: 'personal',
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir, XDG_CONFIG_HOME: path.join(fakeHomeDir, '.config') },
    });
    expect(agyProfile.XDG_CONFIG_HOME).toBe(path.join(stateDir, 'agy', 'personal', 'config'));
    expect(agyProfile.HOME).toBe(path.join(stateDir, 'agy', 'personal', 'home'));

    // Traversal profile segments must never escape the harness subdirectory
    const traversalProfile = await buildHarnessAuthEnv({
      harness: 'claude',
      cliProfile: '..',
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir, CLAUDE_CONFIG_DIR: '/should/be/overridden' },
    });
    expect(traversalProfile.CLAUDE_CONFIG_DIR).toBe(path.join(stateDir, 'claude', 'default'));
  });

  it('buildCliLoginLaunchSpec returns allowlisted commands and strips PATs + isolates GH_CONFIG_DIR for copilot', async () => {
    const agySpec = await buildCliLoginLaunchSpec({
      harness: 'agy',
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(agySpec.command).toBe('agy');
    expect(agySpec.args).toEqual(['login', '--no-browser']);
    expect(agySpec.env.BROWSER).toBe('false');
    expect(agySpec.cwd).toBeTruthy();
    const agyCwdBefore = await fs.stat(agySpec.cwd!);
    expect(agyCwdBefore.isDirectory()).toBe(true);
    await agySpec.cleanup?.();
    const agyCwdAfter = await fs.stat(agySpec.cwd!).catch(() => null);
    expect(agyCwdAfter).toBeNull();

    const claudeSpec = await buildCliLoginLaunchSpec({
      harness: 'claude',
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(claudeSpec.command).toBe('claude');
    expect(claudeSpec.args).toEqual(['auth', 'login']);

    const codexSpec = await buildCliLoginLaunchSpec({
      harness: 'codex',
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(codexSpec.command).toBe('codex');
    expect(codexSpec.args).toEqual(['login', '--device-auth']);

    const copilotSpec = await buildCliLoginLaunchSpec({
      harness: 'copilot',
      stateRoot: stateDir,
      baseEnv: {
        GH_TOKEN: 'ghp_123',
        GITHUB_TOKEN: 'ghp_456',
        COPILOT_GITHUB_TOKEN: 'gho_existing',
        COPILOT_OAUTH_TOKEN: 'gho_oauth',
      },
    });
    expect(copilotSpec.command).toBe('copilot');
    expect(copilotSpec.args).toEqual(['login', '--device-code']);
    expect(copilotSpec.env.GH_TOKEN).toBeUndefined();
    expect(copilotSpec.env.GITHUB_TOKEN).toBeUndefined();
    expect(copilotSpec.env.COPILOT_GITHUB_TOKEN).toBeUndefined();
    expect(copilotSpec.env.COPILOT_OAUTH_TOKEN).toBeUndefined();
    expect(copilotSpec.env.GH_CONFIG_DIR).toContain('.copilot-gh-iso-');

    const statBefore = await fs.stat(copilotSpec.env.GH_CONFIG_DIR!);
    expect(statBefore.isDirectory()).toBe(true);
    await copilotSpec.cleanup?.();
    const statAfter = await fs.stat(copilotSpec.env.GH_CONFIG_DIR!).catch(() => null);
    expect(statAfter).toBeNull();
  });

  it('buildCliLoginLaunchSpec strips ANTIGRAVITY_OAUTH_TOKEN from Auth Vault and baseEnv for agy login and reauthenticate', async () => {
    // Seed an Auth Vault bundle containing an existing agy token
    const vaultScopeDir = getAuthVaultScopeDir(stateDir, 'harness', 'agy');
    const vaultHome = path.join(vaultScopeDir, 'home');
    const vaultTokenPath = path.join(vaultHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    await fs.mkdir(path.dirname(vaultTokenPath), { recursive: true });
    await fs.writeFile(vaultTokenPath, 'stale-vault-token');

    const freshLoginSpec = await buildCliLoginLaunchSpec({
      harness: 'agy',
      stateRoot: stateDir,
      baseEnv: { ANTIGRAVITY_OAUTH_TOKEN: 'stale-env-token' },
    });
    expect(freshLoginSpec.env.ANTIGRAVITY_OAUTH_TOKEN).toBeUndefined();

    const reauthSpec = await buildCliLoginLaunchSpec({
      harness: 'agy',
      reauthenticate: true,
      stateRoot: stateDir,
      baseEnv: { ANTIGRAVITY_OAUTH_TOKEN: 'stale-env-token' },
    });
    expect(reauthSpec.env.ANTIGRAVITY_OAUTH_TOKEN).toBeUndefined();
    const tokenExistsAfterReauth = await fs.stat(vaultTokenPath).catch(() => null);
    expect(tokenExistsAfterReauth).toBeNull();
  });

  it('syncCliAuthState copies auth dirs while skipping antigravity-cli/{log,crashes,cache} and safely no-ops on missing source', async () => {
    await fs.mkdir(path.join(fakeHomeDir, '.gemini', 'antigravity-cli', 'log'), { recursive: true });
    await fs.mkdir(path.join(fakeHomeDir, '.gemini', 'antigravity-cli', 'crashes'), { recursive: true });
    await fs.mkdir(path.join(fakeHomeDir, '.gemini', 'antigravity-cli', 'cache'), { recursive: true });
    await fs.mkdir(path.join(fakeHomeDir, '.copilot'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHomeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'tok-123',
    );
    await fs.writeFile(
      path.join(fakeHomeDir, '.gemini', 'antigravity-cli', 'log', 'debug.log'),
      'skip-me',
    );
    await fs.writeFile(
      path.join(fakeHomeDir, '.gemini', 'antigravity-cli', 'crashes', 'dump.bin'),
      'skip-me',
    );
    await fs.writeFile(
      path.join(fakeHomeDir, '.gemini', 'antigravity-cli', 'cache', 'item.bin'),
      'skip-me',
    );
    await fs.writeFile(
      path.join(fakeHomeDir, '.copilot', 'config.json'),
      JSON.stringify({ oauth_token: 'gho_saved' }),
    );

    await syncCliAuthState(stateDir, fakeHomeDir);

    expect(
      await fs.readFile(
        path.join(stateDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        'utf8',
      ),
    ).toBe('tok-123');
    expect(
      await fs.readFile(path.join(stateDir, '.copilot', 'config.json'), 'utf8'),
    ).toContain('gho_saved');
    expect(
      await fs.stat(path.join(stateDir, '.gemini', 'antigravity-cli', 'log')).catch(() => null),
    ).toBeNull();
    expect(
      await fs.stat(path.join(stateDir, '.gemini', 'antigravity-cli', 'crashes')).catch(() => null),
    ).toBeNull();
    expect(
      await fs.stat(path.join(stateDir, '.gemini', 'antigravity-cli', 'cache')).catch(() => null),
    ).toBeNull();

    // Missing source home safely no-ops
    await expect(
      syncCliAuthState(stateDir, path.join(rootDir, 'does-not-exist')),
    ).resolves.toBeUndefined();
  });

  it('syncCliAuthState and restoreExtraStateDirs default to process.env.HOME instead of hardcoded /root', async () => {
    const previousHome = process.env.HOME;
    process.env.HOME = fakeHomeDir;
    try {
      await fs.mkdir(path.join(fakeHomeDir, '.copilot'), { recursive: true });
      await fs.writeFile(
        path.join(fakeHomeDir, '.copilot', 'config.json'),
        JSON.stringify({ oauth_token: 'home_default_token' }),
      );

      // syncCliAuthState(stateRoot) with no sourceHome syncs from process.env.HOME
      await syncCliAuthState(stateDir);
      expect(
        await fs.readFile(path.join(stateDir, '.copilot', 'config.json'), 'utf8'),
      ).toContain('home_default_token');

      // restoreExtraStateDirs(stateRoot, dirs) with no targetHome restores into process.env.HOME
      await fs.rm(path.join(fakeHomeDir, '.copilot'), { recursive: true, force: true });
      await fs.mkdir(path.join(stateDir, '.codex'), { recursive: true });
      await fs.writeFile(path.join(stateDir, '.codex', 'config.toml'), 'model = "gpt-5"');
      await restoreExtraStateDirs(stateDir, ['.codex']);
      expect(await fs.readFile(path.join(fakeHomeDir, '.codex', 'config.toml'), 'utf8')).toContain(
        'gpt-5',
      );
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
  });

  it('checkCliAuthStatus parses Copilot JSONC config.json comments and buildCliLoginLaunchSpec clears agy token on reauthenticate', async () => {
    await fs.mkdir(path.join(fakeHomeDir, '.copilot'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHomeDir, '.copilot', 'config.json'),
      `// User settings belong in settings.json\n${JSON.stringify({
        authTokens: {
          'https://github.com:CKingdon_bee': { token: 'gho_copilot_jsonc_token' },
        },
        lastLoggedInUser: { host: 'https://github.com', login: 'CKingdon_bee' },
      })}`,
    );

    const [copilotStatus] = await checkCliAuthStatus({
      harnesses: ['copilot'],
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir },
      execFileImpl: async () => ({ exitCode: 0, stdout: '1.0.112\n', stderr: '' }),
    });
    expect(copilotStatus).toMatchObject({
      harness: 'copilot',
      available: true,
      authenticated: true,
      authMethod: 'oauth_file',
      detail: 'Signed in as CKingdon_bee · 1.0.112',
    });

    const agyTokenPath = path.join(fakeHomeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    await fs.mkdir(path.dirname(agyTokenPath), { recursive: true });
    await fs.writeFile(agyTokenPath, 'old-token');

    await buildCliLoginLaunchSpec({
      harness: 'agy',
      reauthenticate: true,
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir },
    });
    await expect(fs.stat(agyTokenPath)).rejects.toThrow();
  });

  it('checkCliAuthStatus checks claude, codex, copilot, and agy accurately', async () => {
    // Seed copilot stored OAuth token in fakeHome/.copilot/hosts.json
    await fs.mkdir(path.join(fakeHomeDir, '.copilot'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHomeDir, '.copilot', 'hosts.json'),
      JSON.stringify({ 'github.com': { oauth_token: 'gho_copilot_stored_token' } }),
    );

    const execMock: ExecFileFn = async (cmd, args) => {
      if (cmd === 'claude' && args[0] === 'auth') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            loggedIn: true,
            authMethod: 'claude.ai',
            subscriptionType: 'max',
          }),
          stderr: '',
        };
      }
      if (cmd === 'codex' && args[0] === 'login') {
        return {
          exitCode: 0,
          stdout: 'Logged in using ChatGPT\n',
          stderr: '',
        };
      }
      if (cmd === 'copilot' && args[0] === '--version') {
        return { exitCode: 0, stdout: '1.0.0\n', stderr: '' };
      }
      if (cmd === 'agy' && args[0] === 'models') {
        return { exitCode: 1, stdout: '', stderr: 'Please sign in first' };
      }
      return { exitCode: 127, stdout: '', stderr: 'not found', errorCode: 'ENOENT' };
    };

    const statuses = await checkCliAuthStatus({
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir },
      execFileImpl: execMock,
    });

    const byHarness = Object.fromEntries(statuses.map((s) => [s.harness, s]));
    expect(byHarness.claude).toMatchObject({
      available: true,
      authenticated: true,
      authMethod: 'claude.ai',
    });
    expect(byHarness.codex).toMatchObject({
      available: true,
      authenticated: true,
      authMethod: 'chatgpt',
      detail: 'Logged in using ChatGPT',
    });
    expect(byHarness.copilot).toMatchObject({
      available: true,
      authenticated: true,
      authMethod: 'oauth_file',
    });
    expect(byHarness.agy).toMatchObject({
      available: true,
      authenticated: false,
    });

    // Classic ghp_ PAT in copilot config must NOT count as authenticated
    await fs.writeFile(
      path.join(fakeHomeDir, '.copilot', 'hosts.json'),
      JSON.stringify({ 'github.com': { oauth_token: 'ghp_classic_pat_rejected' } }),
    );
    const [copilotRejected] = await checkCliAuthStatus({
      harnesses: ['copilot'],
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir, GH_TOKEN: 'ghp_classic_pat_rejected' },
      execFileImpl: execMock,
    });
    expect(copilotRejected?.authenticated).toBe(false);

    // Agy token file counts as authenticated without calling `agy models`
    await fs.mkdir(path.join(fakeHomeDir, '.gemini', 'antigravity-cli'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHomeDir, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
      'agy-token-xyz',
    );
    const [agyAuthed] = await checkCliAuthStatus({
      harnesses: ['agy'],
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir },
      execFileImpl: async (cmd, args) =>
        cmd === 'agy' && args[0] === '--version'
          ? { exitCode: 0, stdout: '0.4.0', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: 'unexpected' },
    });
    expect(agyAuthed).toMatchObject({
      available: true,
      authenticated: true,
      authMethod: 'oauth_file',
    });
  });

  it('parses agy models (JSON, table/list, and requiresAuth sign-in prompt)', async () => {
    const tableOutput = [
      'Fetching available models...',
      '',
      'Model                    Display Name           Description',
      '---------------------------------------------------------------',
      'gemini-2.5-pro           Gemini 2.5 Pro         Deep reasoning',
      'claude-sonnet-4-5        Claude Sonnet 4.5      Fast coding',
      '- gemini-2.5-flash (Gemini 2.5 Flash) - Low latency',
    ].join('\n');

    const parsedTable = parseAgyModelsOutput(tableOutput);
    expect(parsedTable.map((m) => m.id)).toEqual([
      'gemini-2.5-pro',
      'claude-sonnet-4-5',
      'gemini-2.5-flash',
    ]);
    expect(parsedTable[0]).toMatchObject({
      id: 'gemini-2.5-pro',
      displayName: 'Gemini 2.5 Pro',
      description: 'Deep reasoning',
      source: 'cli',
    });

    const parsedJson = parseAgyModelsOutput(
      JSON.stringify([
        { id: 'gemini-3-pro', display_name: 'Gemini 3 Pro' },
        'gemini-3-flash',
      ]),
    );
    expect(parsedJson.map((m) => m.id)).toEqual(['gemini-3-pro', 'gemini-3-flash']);

    const authRequired = await discoverCliModels({
      harness: 'agy',
      stateRoot: stateDir,
      execFileImpl: async () => ({
        exitCode: 1,
        stdout: 'Fetching available models...\n',
        stderr: 'Please sign in by running `agy` interactively.',
      }),
    });
    expect(authRequired.requiresAuth).toBe(true);
    expect(authRequired.models).toEqual([]);
  });

  it('parses codex debug models JSON and skips hidden entries', async () => {
    const codexJson = JSON.stringify({
      models: [
        {
          slug: 'gpt-5.3-codex',
          display_name: 'GPT-5.3 Codex',
          description: 'Flagship coding model',
          visibility: 'list',
        },
        {
          slug: 'internal-hidden-model',
          display_name: 'Hidden',
          visibility: 'hide',
        },
        {
          slug: 'gpt-5.1-codex-mini',
          display_name: 'GPT-5.1 Codex Mini',
          description: 'Fast model',
        },
      ],
    });

    expect(parseCodexModelsOutput(codexJson)).toEqual([
      {
        id: 'gpt-5.3-codex',
        displayName: 'GPT-5.3 Codex',
        description: 'Flagship coding model',
        source: 'cli',
      },
      {
        id: 'gpt-5.1-codex-mini',
        displayName: 'GPT-5.1 Codex Mini',
        description: 'Fast model',
        source: 'cli',
      },
    ]);

    const discovered = await discoverCliModels({
      harness: 'codex',
      stateRoot: stateDir,
      execFileImpl: async (cmd, args) => {
        expect(cmd).toBe('codex');
        expect(args).toEqual(['debug', 'models']);
        return { exitCode: 0, stdout: codexJson, stderr: '' };
      },
    });
    expect(discovered.requiresAuth).toBe(false);
    expect(discovered.models.map((m) => m.id)).toEqual(['gpt-5.3-codex', 'gpt-5.1-codex-mini']);
  });

  it('parses copilot help config model section and prepends deduplicated auto (static fallback when ACP is unavailable)', async () => {
    const helpOutput = `
Configuration options:

  \`theme\`: Color theme
    - "dark"
    - "light"

  \`model\`: AI model to use for Copilot CLI
    - "claude-sonnet-4.5"
    - "gpt-5.2"
    - "auto"
    - "gemini-2.5-pro"

  \`log_level\`: Logging verbosity
    - "info"
    - "debug"
`;

    const parsed = parseCopilotConfigModels(helpOutput);
    expect(parsed.map((m) => m.id)).toEqual([
      'auto',
      'claude-sonnet-4.5',
      'gpt-5.2',
      'gemini-2.5-pro',
    ]);
    expect(parsed[0]).toEqual({
      id: 'auto',
      displayName: 'Auto',
      description: 'Let Copilot pick automatically',
      source: 'cli',
    });

    const discovered = await discoverCliModels({
      harness: 'copilot',
      stateRoot: stateDir,
      discoverCopilotModelsAcpImpl: async () => ({
        models: [],
        requiresAuth: false,
        detail: 'copilot ACP unavailable',
      }),
      execFileImpl: async (cmd, args) => {
        expect(cmd).toBe('copilot');
        expect(args).toEqual(['help', 'config']);
        return { exitCode: 0, stdout: helpOutput, stderr: '' };
      },
    });
    expect(discovered.models.map((m) => m.id)).toEqual([
      'auto',
      'claude-sonnet-4.5',
      'gpt-5.2',
      'gemini-2.5-pro',
    ]);
    expect(discovered.detail).toContain('fell back to static copilot config');
  });

  it('parseCopilotAcpModels normalizes availableModels, filters disabled entries, dedupes auto, and falls back to configOptions', async () => {
    const sessionResult = {
      models: {
        currentModelId: 'claude-sonnet-4.5',
        availableModels: [
          {
            modelId: 'auto',
            name: 'Auto',
            description: 'Auto',
            _meta: { copilotEnablement: 'enabled' },
          },
          {
            modelId: 'auto',
            name: 'Auto',
            description: 'Let Copilot pick the best model for your prompt',
            _meta: { copilotEnablement: 'enabled' },
          },
          {
            modelId: 'claude-sonnet-4.5',
            name: 'Claude Sonnet 4.5',
            description: 'Versatile · Medium cost',
          },
          {
            modelId: 'gemini-helium',
            name: 'Gemini Helium',
            description: 'Versatile · Medium cost',
          },
          {
            modelId: 'retired-model',
            name: 'Retired Model',
            _meta: { copilotEnablement: 'disabled' },
          },
        ],
      },
    };

    const parsed = parseCopilotAcpModels(sessionResult);
    expect(parsed.map((m) => m.id)).toEqual(['auto', 'claude-sonnet-4.5', 'gemini-helium']);
    expect(parsed[0]).toEqual({
      id: 'auto',
      displayName: 'Auto',
      description: 'Let Copilot pick the best model for your prompt',
      source: 'cli',
    });
    expect(parsed[2]).toEqual({
      id: 'gemini-helium',
      displayName: 'Gemini Helium',
      description: 'Versatile · Medium cost',
      source: 'cli',
    });

    // `auto` moves to the front even when the catalog lists it last, and a
    // missing `name` falls back to the `Auto` display name.
    const autoLast = parseCopilotAcpModels({
      models: {
        availableModels: [
          { modelId: 'gpt-5.2', name: 'GPT-5.2' },
          { modelId: 'auto' },
        ],
      },
    });
    expect(autoLast.map((m) => m.id)).toEqual(['auto', 'gpt-5.2']);
    expect(autoLast[0]!.displayName).toBe('Auto');

    // configOptions fallback when `models.availableModels` is missing
    const fallback = parseCopilotAcpModels({
      configOptions: [
        { id: 'model', name: 'Model', currentValue: 'auto' },
        {
          id: 'model',
          name: 'Model',
          options: [
            { value: 'gpt-5.2-codex', name: 'GPT-5.2 Codex' },
            { value: 'auto' },
          ],
        },
      ],
    });
    expect(fallback.map((m) => m.id)).toEqual(['auto', 'gpt-5.2-codex']);
    expect(fallback[0]!.displayName).toBe('Auto');

    expect(parseCopilotAcpModels(null)).toEqual([]);
    expect(parseCopilotAcpModels({ models: { availableModels: [] } })).toEqual([]);
  });

  it('discoverCliModels returns live copilot ACP models without invoking help config', async () => {
    const discovered = await discoverCliModels({
      harness: 'copilot',
      stateRoot: stateDir,
      discoverCopilotModelsAcpImpl: async (opts) => {
        expect(opts.harnessBin).toBe('copilot');
        expect(opts.timeoutMs).toBeGreaterThan(0);
        return {
          models: parseCopilotAcpModels({
            models: {
              availableModels: [
                { modelId: 'auto', name: 'Auto' },
                {
                  modelId: 'gemini-helium',
                  name: 'Gemini Helium',
                  description: 'Versatile · Medium cost',
                },
              ],
            },
          }),
          requiresAuth: false,
          detail: 'Discovered 2 model(s) from copilot ACP',
        };
      },
      execFileImpl: async () => {
        throw new Error('help config fallback should not run when ACP succeeds');
      },
    });
    expect(discovered.requiresAuth).toBe(false);
    expect(discovered.models.map((m) => m.id)).toEqual(['auto', 'gemini-helium']);
    expect(discovered.detail).toBe('Discovered 2 model(s) from copilot ACP');
  });

  it('discoverCliModels surfaces copilot ACP auth errors without falling back to help config', async () => {
    const discovered = await discoverCliModels({
      harness: 'copilot',
      stateRoot: stateDir,
      discoverCopilotModelsAcpImpl: async () => ({
        models: [],
        requiresAuth: true,
        detail: 'Authentication required',
      }),
      execFileImpl: async () => {
        throw new Error('help config fallback should not run when ACP reports auth required');
      },
    });
    expect(discovered.models).toEqual([]);
    expect(discovered.requiresAuth).toBe(true);
    expect(discovered.detail).toBe('Authentication required');
  });

  it('discoverCliModels falls back to copilot help config when ACP fails for non-auth reasons', async () => {
    const discovered = await discoverCliModels({
      harness: 'copilot',
      stateRoot: stateDir,
      discoverCopilotModelsAcpImpl: async () => ({
        models: [],
        requiresAuth: false,
        detail: 'copilot ACP request "session/new" timed out after 15000ms',
      }),
      execFileImpl: async (cmd, args) => {
        expect(cmd).toBe('copilot');
        expect(args).toEqual(['help', 'config']);
        return {
          exitCode: 0,
          stdout: [
            '  `model`: AI model to use for Copilot CLI',
            '    - "claude-sonnet-4.5"',
            '    - "gpt-5.2"',
          ].join('\n'),
          stderr: '',
        };
      },
    });
    expect(discovered.requiresAuth).toBe(false);
    expect(discovered.models.map((m) => m.id)).toEqual(['auto', 'claude-sonnet-4.5', 'gpt-5.2']);
    expect(discovered.detail).toContain('timed out');
    expect(discovered.detail).toContain('fell back to static copilot config');
  });

  it('discoverCliModels returns immediately when the copilot binary is missing', async () => {
    const discovered = await discoverCliModels({
      harness: 'copilot',
      stateRoot: stateDir,
      discoverCopilotModelsAcpImpl: async () => ({
        models: [],
        requiresAuth: false,
        binaryMissing: true,
        detail: 'copilot CLI not found on PATH',
      }),
      execFileImpl: async () => {
        throw new Error('help config should not run when the copilot binary is missing');
      },
    });
    expect(discovered.models).toEqual([]);
    expect(discovered.requiresAuth).toBe(false);
    expect(discovered.detail).toBe('copilot CLI not found on PATH');
  });

  it('discoverCopilotModelsViaAcp completes the initialize/session/new handshake against a fake ACP binary', async () => {
    const stubDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-copilot-acp-stub-'));
    stubTmpDirs.push(stubDir);
    const capturePath = path.join(stubDir, 'copilot-acp-capture.json');
    const stubBin = await writeCrossPlatformNodeStub(
      stubDir,
      'fake-copilot-acp',
      `
      const fs = require('node:fs');
      const readline = require('node:readline');

      const capturePath = ${JSON.stringify(capturePath)};
      const recorded = { argv: process.argv.slice(2), methods: [] };
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

      rl.on('line', (line) => {
        if (!line.trim()) return;
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.method) recorded.methods.push(msg.method);

        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'sess-copilot-1',
              models: {
                currentModelId: 'gemini-helium',
                availableModels: [
                  { modelId: 'auto', name: 'Auto' },
                  { modelId: 'gemini-helium', name: 'Gemini Helium', description: 'Versatile · Medium cost' },
                  { modelId: 'retired-model', name: 'Retired', _meta: { copilotEnablement: 'disabled' } },
                ],
              },
            },
          });
        } else if (msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
          fs.writeFileSync(capturePath, JSON.stringify(recorded));
          process.exit(0);
        }
      });
      `,
    );

    const outcome = await discoverCopilotModelsViaAcp({
      harnessBin: stubBin,
      env: { ...process.env },
      timeoutMs: 10_000,
    });

    expect(outcome.requiresAuth).toBe(false);
    expect(outcome.binaryMissing).toBeUndefined();
    expect(outcome.models.map((m) => m.id)).toEqual(['auto', 'gemini-helium']);
    expect(outcome.detail).toContain('copilot ACP');

    const capture = JSON.parse(await fs.readFile(capturePath, 'utf8')) as {
      argv: string[];
      methods: string[];
    };
    expect(capture.argv).toEqual(['--acp', '--no-auto-update']);
    expect(capture.methods).toEqual(['initialize', 'session/new', 'session/close']);
  });

  it('discoverCopilotModelsViaAcp maps JSON-RPC auth errors to requiresAuth', async () => {
    const stubDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-copilot-acp-stub-'));
    stubTmpDirs.push(stubDir);
    const stubBin = await writeCrossPlatformNodeStub(
      stubDir,
      'fake-copilot-acp-unauth',
      `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

      rl.on('line', (line) => {
        if (!line.trim()) return;
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg.id !== undefined) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } });
          if (msg.method === 'initialize') {
            setTimeout(() => process.exit(0), 10);
          }
        }
      });
      `,
    );

    const outcome = await discoverCopilotModelsViaAcp({
      harnessBin: stubBin,
      env: { ...process.env },
      timeoutMs: 10_000,
    });

    expect(outcome.models).toEqual([]);
    expect(outcome.requiresAuth).toBe(true);
    expect(outcome.detail).toBe('Authentication required');
  });

  it('discovers claude aliases and merges Anthropic API models when apiKey is supplied', async () => {
    const aliasOnly = await discoverCliModels({
      harness: 'claude',
      stateRoot: stateDir,
    });
    expect(aliasOnly.requiresAuth).toBe(false);
    expect(aliasOnly.models).toEqual(CLAUDE_CLI_ALIASES);

    const seenRequests: Array<{ url: string; headers: HeadersInit | undefined }> = [];
    const withApi = await discoverCliModels({
      harness: 'claude',
      apiKey: 'sk-ant-test-key',
      stateRoot: stateDir,
      fetchImpl: async (input, init) => {
        seenRequests.push({ url: String(input), headers: init?.headers });
        return new Response(
          JSON.stringify({
            data: [
              { id: 'claude-sonnet-4-5-20250929', display_name: 'Claude Sonnet 4.5' },
              { id: 'claude-opus-4-1-20250805', display_name: 'Claude Opus 4.1' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.url).toBe('https://api.anthropic.com/v1/models');
    expect(seenRequests[0]?.headers).toMatchObject({
      'x-api-key': 'sk-ant-test-key',
      'anthropic-version': '2023-06-01',
    });
    expect(withApi.models.slice(0, 2)).toEqual([
      {
        id: 'claude-sonnet-4-5-20250929',
        displayName: 'Claude Sonnet 4.5',
        description: null,
        source: 'api',
      },
      {
        id: 'claude-opus-4-1-20250805',
        displayName: 'Claude Opus 4.1',
        description: null,
        source: 'api',
      },
    ]);
    // Aliases are always included
    for (const alias of CLAUDE_CLI_ALIASES) {
      expect(withApi.models.some((m) => m.id === alias.id && m.source === 'alias')).toBe(true);
    }
  });

  it('discovers models from custom baseUrl (OpenRouter/OpenAI /models and Ollama /api/tags fallback)', async () => {
    // 1. OpenRouter / OpenAI style `/models`
    const openRouterRes = await discoverCliModels({
      harness: 'claude',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-or-v1-test',
      stateRoot: stateDir,
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe('https://openrouter.ai/api/v1/models');
        expect(init?.headers).toMatchObject({
          Authorization: 'Bearer sk-or-v1-test',
          'x-api-key': 'sk-or-v1-test',
        });
        return new Response(
          JSON.stringify({
            data: [
              { id: 'qwen/qwen3-coder', name: 'Qwen3 Coder', description: 'Code model' },
              { id: 'deepseek/deepseek-r1', name: 'DeepSeek R1' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });
    expect(openRouterRes.requiresAuth).toBe(false);
    expect(openRouterRes.models).toEqual([
      {
        id: 'qwen/qwen3-coder',
        displayName: 'Qwen3 Coder',
        description: 'Code model',
        source: 'api',
      },
      {
        id: 'deepseek/deepseek-r1',
        displayName: 'DeepSeek R1',
        description: null,
        source: 'api',
      },
    ]);

    // 2. Ollama fallback to `/api/tags` when `/models` and `/v1/models` return 404
    const requestedUrls: string[] = [];
    const ollamaRes = await discoverCliModels({
      harness: 'codex',
      baseUrl: 'http://127.0.0.1:11434',
      stateRoot: stateDir,
      fetchImpl: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.endsWith('/api/tags')) {
          return new Response(
            JSON.stringify({
              models: [
                { name: 'qwen3:32b', model: 'qwen3:32b' },
                { name: 'llama3.3:latest', model: 'llama3.3:latest' },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('Not Found', { status: 404 });
      },
    });
    expect(requestedUrls).toEqual([
      'http://127.0.0.1:11434/models',
      'http://127.0.0.1:11434/v1/models',
      'http://127.0.0.1:11434/api/tags',
    ]);
    expect(ollamaRes.requiresAuth).toBe(false);
    expect(ollamaRes.models).toEqual([
      { id: 'qwen3:32b', displayName: 'qwen3:32b', description: null, source: 'api' },
      { id: 'llama3.3:latest', displayName: 'llama3.3:latest', description: null, source: 'api' },
    ]);
  });

  it('builds companion login launch spec, reports companion auth status, and syncs .aip state', async () => {
    expect(() => buildCompanionLoginLaunchSpec({})).toThrow(/Companion login command is not configured/);
    expect(() =>
      buildCompanionLoginLaunchSpec({ loginCommand: ['aip', 'login;rm'] }),
    ).toThrow(/Invalid companion login command token/);

    const spec = buildCompanionLoginLaunchSpec({
      loginCommand: ['aip', 'login', '--device'],
      baseEnv: { PATH: '/usr/bin', CUSTOM: '1' },
    });
    expect(spec.command).toBe('aip');
    expect(spec.args).toEqual(['login', '--device']);
    expect(spec.env.CUSTOM).toBe('1');

    // Accepts a runner-resolved Windows absolute executable path with backslashes
    // while still validating the configured loginCommand tokens strictly.
    const winResolvedSpec = buildCompanionLoginLaunchSpec({
      loginCommand: ['aip', 'login'],
      resolvedBinary: 'C:\\Users\\ckche\\.local\\bin\\aip.EXE',
      baseEnv: { PATH: 'C:\\Windows\\System32' },
    });
    expect(winResolvedSpec.command).toBe('C:\\Users\\ckche\\.local\\bin\\aip.EXE');
    expect(winResolvedSpec.args).toEqual(['login']);

    // Unconfigured companion returns null
    expect(await checkCompanionAuthStatus({})).toBeNull();

    // Configured login without authCheckCommand reports authenticated: null
    const noCheck = await checkCompanionAuthStatus({
      companionName: 'aip',
      loginCommand: ['aip', 'login'],
      baseEnv: { PATH: '' },
      execFileImpl: async (cmd, args) => {
        expect(cmd).toBe('aip');
        expect(args).toEqual(['--version']);
        return { exitCode: 0, stdout: 'aip 1.0.0', stderr: '' };
      },
    });
    expect(noCheck).toEqual({
      configured: true,
      name: 'aip',
      binary: 'aip',
      available: true,
      authenticated: null,
      detail: 'Companion login configured',
    });

    // Configured authCheckCommand exit 0 -> authenticated: true (preserving multi-line status); non-zero -> false
    const authed = await checkCompanionAuthStatus({
      companionName: 'aip',
      loginCommand: ['aip', 'login'],
      authCheckCommand: ['aip', 'status'],
      execFileImpl: async (cmd, args) => {
        expect(cmd === 'aip' || /[\\/]aip(?:\.exe)?$/i.test(cmd)).toBe(true);
        expect(args).toEqual(['status']);
        return {
          exitCode: 0,
          stdout: 'signed in as ckchessmaster\npolicy accepted: yes\ntokens used today: 0 of 100000000\n',
          stderr: '',
        };
      },
    });
    expect(authed).toEqual({
      configured: true,
      name: 'aip',
      binary: 'aip',
      available: true,
      authenticated: true,
      detail: 'signed in as ckchessmaster\npolicy accepted: yes\ntokens used today: 0 of 100000000',
    });

    // Multi-companion status checks DB companions
    const multi = await checkCompanionsAuthStatus({
      dbCompanions: [
        {
          id: 'comp-aip',
          name: 'AIP',
          binary: 'aip',
          installCommand: 'curl -fsSL https://example.com/install | sh',
          loginCommand: ['aip', 'login'],
          authCheckCommand: ['aip', 'status'],
          stateDirs: ['.aip'],
        },
      ],
      execFileImpl: async () => ({ exitCode: 0, stdout: 'signed in as alice\n', stderr: '' }),
    });
    expect(multi).toHaveLength(1);
    expect(multi[0]).toMatchObject({
      id: 'comp-aip',
      name: 'AIP',
      binary: 'aip',
      source: 'db',
      installConfigured: true,
      authenticated: true,
    });

    const unauthed = await checkCompanionAuthStatus({
      companionName: 'aip',
      loginCommand: ['aip', 'login'],
      authCheckCommand: ['aip', 'whoami'],
      execFileImpl: async () => ({ exitCode: 1, stdout: '', stderr: 'not logged in' }),
    });
    expect(unauthed?.authenticated).toBe(false);
    expect(unauthed?.detail).toBe('not logged in');

    // syncCliAuthState persists ~/.aip and dynamic extraStateDirs (and restoreExtraStateDirs restores them)
    await fs.mkdir(path.join(fakeHomeDir, '.aip'), { recursive: true });
    await fs.writeFile(path.join(fakeHomeDir, '.aip', 'token.json'), '{"ok":true}', 'utf8');
    await fs.mkdir(path.join(fakeHomeDir, '.custom-cli'), { recursive: true });
    await fs.writeFile(path.join(fakeHomeDir, '.custom-cli', 'auth.json'), '{"user":"bob"}', 'utf8');
    await syncCliAuthState(stateDir, fakeHomeDir, ['.custom-cli', '../escape-ignored']);
    const synced = await fs.readFile(path.join(stateDir, '.aip', 'token.json'), 'utf8');
    expect(synced).toBe('{"ok":true}');
    const syncedCustom = await fs.readFile(path.join(stateDir, '.custom-cli', 'auth.json'), 'utf8');
    expect(syncedCustom).toBe('{"user":"bob"}');

    const freshHome = path.join(rootDir, 'fresh-home');
    await fs.mkdir(freshHome, { recursive: true });
    await restoreExtraStateDirs(stateDir, ['.custom-cli'], freshHome);
    const restoredCustom = await fs.readFile(path.join(freshHome, '.custom-cli', 'auth.json'), 'utf8');
    expect(restoredCustom).toBe('{"user":"bob"}');
  });

  it('discovers custom models from companion modelsCommand and never falls back to built-in harness models', async () => {
    const plainModels = parseCompanionModelsOutput(
      'qwen4-35b-a3b\nqwen3.8-flash-next\nflash-next-abliterated\n',
    );
    expect(plainModels.map((m) => m.id)).toEqual([
      'qwen4-35b-a3b',
      'qwen3.8-flash-next',
      'flash-next-abliterated',
    ]);

    const jsonModels = parseCompanionModelsOutput(
      JSON.stringify({ data: [{ id: 'qwen4-35b-a3b', name: 'Qwen 4 35B' }] }),
    );
    expect(jsonModels).toEqual([
      { id: 'qwen4-35b-a3b', displayName: 'Qwen 4 35B', description: null, source: 'cli' },
    ]);

    // 1. With modelsCommand -> returns ONLY companion models
    const customResult = await discoverCliModels({
      harness: 'codex',
      modelsCommand: ['aip', 'models'],
      companionName: 'aip',
      companionLinked: true,
      allowedWrapperBinaries: ['aip'],
      stateRoot: stateDir,
      execFileImpl: async () => ({
        exitCode: 0,
        stdout: 'qwen4-35b-a3b\nqwen3.8-flash-next\nflash-next-abliterated\n',
        stderr: '',
      }),
    });
    expect(customResult.requiresAuth).toBe(false);
    expect(customResult.models.map((m) => m.id)).toEqual([
      'qwen4-35b-a3b',
      'qwen3.8-flash-next',
      'flash-next-abliterated',
    ]);

    // 2. With companionLinked=true and NO modelsCommand -> returns empty list + hint (no built-in codex models)
    let cliInvoked = false;
    const unconfiguredResult = await discoverCliModels({
      harness: 'codex',
      companionLinked: true,
      companionName: 'aip',
      stateRoot: stateDir,
      execFileImpl: async () => {
        cliInvoked = true;
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    expect(cliInvoked).toBe(false);
    expect(unconfiguredResult.models).toEqual([]);
    expect(unconfiguredResult.requiresAuth).toBe(false);
    expect(unconfiguredResult.detail).toContain('No Models Command configured');

    // 3. When modelsCommand requires sign-in -> sets requiresAuth=true
    const authNeeded = await discoverCliModels({
      harness: 'codex',
      modelsCommand: ['aip', 'models'],
      companionName: 'aip',
      companionLinked: true,
      stateRoot: stateDir,
      execFileImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Please run aip login to sign in',
      }),
    });
    expect(authNeeded.models).toEqual([]);
    expect(authNeeded.requiresAuth).toBe(true);
  });

  it('extracts contextWindowTokens from API, Codex, and Agy JSON model payloads and prefers non-null during deduplication', () => {
    expect(extractContextWindowTokens({ context_length: 1_000_000 })).toBe(1_000_000);
    expect(extractContextWindowTokens({ max_model_len: 262_144 })).toBe(262_144);
    expect(extractContextWindowTokens({ context_window: 128_000 })).toBe(128_000);
    expect(extractContextWindowTokens({ max_context_tokens: 512_000 })).toBe(512_000);
    expect(extractContextWindowTokens({ contextWindow: 400_000 })).toBe(400_000);
    expect(extractContextWindowTokens({ maxContextTokens: '65536' })).toBe(65_536);
    expect(extractContextWindowTokens({ top_provider: { context_length: 32_768 } })).toBe(32_768);
    expect(extractContextWindowTokens({ context_length: 0 })).toBeNull();
    expect(extractContextWindowTokens({ context_length: -10 })).toBeNull();

    const apiModels = parseApiModelsPayload({
      data: [
        { id: 'qwen4-35b-a3b', max_model_len: 512_000 },
        { id: 'qwen4-35b-a3b' },
        { id: 'or-model', top_provider: { context_length: 1_000_000 } },
        { id: 'dup-upgraded' },
        { id: 'dup-upgraded', context_length: 256_000 },
      ],
    });
    expect(apiModels).toEqual([
      {
        id: 'qwen4-35b-a3b',
        displayName: null,
        description: null,
        source: 'api',
        contextWindowTokens: 512_000,
      },
      {
        id: 'or-model',
        displayName: null,
        description: null,
        source: 'api',
        contextWindowTokens: 1_000_000,
      },
      {
        id: 'dup-upgraded',
        displayName: null,
        description: null,
        source: 'api',
        contextWindowTokens: 256_000,
      },
    ]);

    const codexModels = parseCodexModelsOutput(
      JSON.stringify({
        models: [{ slug: 'gpt-5.3-codex', context_window: 400_000 }],
      }),
    );
    expect(codexModels[0]?.contextWindowTokens).toBe(400_000);

    const agyModels = parseAgyModelsOutput(
      JSON.stringify([{ id: 'gemini-2.5-pro', contextLengthIgnored: 1, context_length: 1_048_576 }]),
    );
    expect(agyModels[0]?.contextWindowTokens).toBe(1_048_576);
  });

  it('enriches aip companion models via claude-settings + token + /v1/models, falls back gracefully, and caches with TTL', async () => {
    let settingsCalls = 0;
    let tokenCalls = 0;
    let fetchCalls = 0;

    const execMock: ExecFileFn = async (cmd, args) => {
      if (cmd !== 'aip' && !/[\\/]aip(?:\.exe)?$/i.test(cmd)) {
        return { exitCode: 127, stdout: '', stderr: 'not found', errorCode: 'ENOENT' };
      }
      if (args[0] === 'models') {
        return {
          exitCode: 0,
          stdout: 'qwen4-35b-a3b\nqwen3.8-flash-next\nflash-next-abliterated\n',
          stderr: '',
        };
      }
      if (args[0] === 'claude-settings') {
        settingsCalls += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://aip.example.test/' } }),
          stderr: '',
        };
      }
      if (args[0] === 'token') {
        tokenCalls += 1;
        return { exitCode: 0, stdout: 'aip-secret-bearer\n', stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unknown subcommand' };
    };

    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls += 1;
      expect(String(input)).toBe('https://aip.example.test/v1/models');
      expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer aip-secret-bearer');
      return new Response(
        JSON.stringify({
          data: [
            { id: 'qwen4-35b-a3b', context_length: 1_000_000 },
            { id: 'qwen3.8-flash-next', max_model_len: 512_000 },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const enriched = await discoverCliModels({
      harness: 'claude',
      modelsCommand: ['aip', 'models'],
      companionName: 'aip',
      companionLinked: true,
      allowedWrapperBinaries: ['aip'],
      stateRoot: stateDir,
      execFileImpl: execMock,
      fetchImpl: fetchMock,
    });
    expect(enriched.models).toEqual([
      {
        id: 'qwen4-35b-a3b',
        displayName: null,
        description: null,
        source: 'cli',
        contextWindowTokens: 1_000_000,
      },
      {
        id: 'qwen3.8-flash-next',
        displayName: null,
        description: null,
        source: 'cli',
        contextWindowTokens: 512_000,
      },
      {
        id: 'flash-next-abliterated',
        displayName: null,
        description: null,
        source: 'cli',
      },
    ]);
    expect(settingsCalls).toBe(1);
    expect(tokenCalls).toBe(1);
    expect(fetchCalls).toBe(1);

    // Second discovery within 5m TTL hits cache without re-running claude-settings/token/fetch
    const cachedRes = await resolveAipModelContextWindows({
      binary: 'aip',
      allowedWrapperBinaries: ['aip'],
      execFileImpl: execMock,
      fetchImpl: fetchMock,
      nowMs: Date.now() + 60_000,
    });
    expect(cachedRes.get('qwen4-35b-a3b')).toBe(1_000_000);
    expect(settingsCalls).toBe(1);
    expect(tokenCalls).toBe(1);
    expect(fetchCalls).toBe(1);

    // After 5m TTL expiry, refreshes cleanly
    await resolveAipModelContextWindows({
      binary: 'aip',
      allowedWrapperBinaries: ['aip'],
      execFileImpl: execMock,
      fetchImpl: fetchMock,
      nowMs: Date.now() + 6 * 60_000,
    });
    expect(settingsCalls).toBe(2);
    expect(fetchCalls).toBe(2);

    // Graceful fallback when /v1/models fails (and 30s backoff prevents stampede)
    clearAipContextWindowCache();
    let failingFetches = 0;
    const fallbackResult = await discoverCliModels({
      harness: 'codex',
      modelsCommand: ['aip', 'models'],
      companionName: 'aip',
      companionLinked: true,
      allowedWrapperBinaries: ['aip'],
      stateRoot: stateDir,
      execFileImpl: execMock,
      fetchImpl: (async () => {
        failingFetches += 1;
        throw new Error('network down');
      }) as unknown as typeof fetch,
    });
    expect(fallbackResult.requiresAuth).toBe(false);
    expect(fallbackResult.models.map((m) => m.id)).toEqual([
      'qwen4-35b-a3b',
      'qwen3.8-flash-next',
      'flash-next-abliterated',
    ]);
    expect(failingFetches).toBe(1);

    // Disallowed binary is ignored without executing
    const disallowedWindows = await resolveAipModelContextWindows({
      binary: 'aip',
      allowedWrapperBinaries: ['other-bin'],
      execFileImpl: execMock,
      fetchImpl: fetchMock,
    });
    expect(disallowedWindows.size).toBe(0);
  });

  it('caches discovered model contextWindowTokens per harness with 15m TTL', async () => {
    const t0 = 1_700_000_000_000;
    recordDiscoveredModelContextWindows(
      'agy',
      [
        { id: 'future-gemini-5', displayName: null, description: null, source: 'cli', contextWindowTokens: 2_000_000 },
        { id: 'no-window-model', displayName: null, description: null, source: 'cli' },
      ],
      t0,
    );

    expect(getDiscoveredModelContextWindow('agy', 'future-gemini-5', t0 + 1_000)).toBe(2_000_000);
    expect(getDiscoveredModelContextWindow('agy', 'FUTURE-GEMINI-5', t0 + 1_000)).toBe(2_000_000);
    expect(getDiscoveredModelContextWindow('codex', 'future-gemini-5', t0 + 1_000)).toBeNull();
    expect(getDiscoveredModelContextWindow('agy', 'no-window-model', t0 + 1_000)).toBeNull();
    // Expired after 15 minutes
    expect(getDiscoveredModelContextWindow('agy', 'future-gemini-5', t0 + 15 * 60 * 1_000)).toBeNull();

    // discoverCliModels automatically populates the cache
    await discoverCliModels({
      harness: 'agy',
      stateRoot: stateDir,
      execFileImpl: async () => ({
        exitCode: 0,
        stdout: JSON.stringify([{ id: 'gemini-next-ultra', context_length: 1_500_000 }]),
        stderr: '',
      }),
    });
    expect(getDiscoveredModelContextWindow('agy', 'gemini-next-ultra')).toBe(1_500_000);
  });

  it('detects Windows OS-keyring Copilot auth via config.json, forwards binaryOverrides, and skips ephemeral dirs in syncCliAuthState', async () => {
    const winHome = path.join(rootDir, 'win-profile');
    await fs.mkdir(path.join(winHome, '.copilot'), { recursive: true });
    await fs.writeFile(
      path.join(winHome, '.copilot', 'config.json'),
      `// managed by copilot\n${JSON.stringify({
        lastLoggedInUser: { host: 'https://github.com', login: 'chris_beeline' },
      })}`,
    );

    const seenCommands: string[] = [];
    const [keyringStatus] = await checkCliAuthStatus({
      harnesses: ['copilot'],
      stateRoot: stateDir,
      baseEnv: { USERPROFILE: winHome },
      binaryOverrides: { copilot: 'C:\\npm\\copilot.cmd' },
      execFileImpl: async (cmd) => {
        seenCommands.push(cmd);
        return { exitCode: 0, stdout: 'GitHub Copilot CLI 1.0.124.\n', stderr: '' };
      },
    });
    expect(seenCommands).toEqual(['C:\\npm\\copilot.cmd']);
    expect(keyringStatus).toMatchObject({
      harness: 'copilot',
      available: true,
      authenticated: true,
      authMethod: 'keyring',
      detail: 'Signed in as chris_beeline (OS keyring) · GitHub Copilot CLI 1.0.124.',
    });

    const discovered = await discoverCliModels({
      harness: 'copilot',
      stateRoot: stateDir,
      binaryOverrides: { copilot: 'C:\\npm\\copilot.cmd' },
      discoverCopilotModelsAcpImpl: async (opts) => {
        expect(opts.harnessBin).toBe('C:\\npm\\copilot.cmd');
        return { models: [], requiresAuth: false, detail: 'copilot ACP unavailable' };
      },
      execFileImpl: async (cmd) => {
        seenCommands.push(cmd);
        return { exitCode: 0, stdout: '  `model`:\n    - "gpt-6.2-sol"\n', stderr: '' };
      },
    });
    expect(seenCommands).toEqual(['C:\\npm\\copilot.cmd', 'C:\\npm\\copilot.cmd']);
    expect(discovered.models.map((m) => m.id)).toEqual(['auto', 'gpt-6.2-sol']);

    const loginSpec = await buildCliLoginLaunchSpec({
      harness: 'copilot',
      stateRoot: stateDir,
      binaryOverrides: { copilot: 'C:\\npm\\copilot.cmd' },
    });
    expect(loginSpec.command).toBe('C:\\npm\\copilot.cmd');
    await loginSpec.cleanup?.();

    // syncCliAuthState skips .codex/tmp, .codex/.tmp, and logs across all dotdirs
    await fs.mkdir(path.join(winHome, '.codex', 'tmp'), { recursive: true });
    await fs.mkdir(path.join(winHome, '.codex', '.tmp'), { recursive: true });
    await fs.mkdir(path.join(winHome, '.copilot', 'logs'), { recursive: true });
    await fs.writeFile(path.join(winHome, '.codex', 'tmp', 'big.bin'), 'junk');
    await fs.writeFile(path.join(winHome, '.codex', '.tmp', 'big2.bin'), 'junk');
    await fs.writeFile(path.join(winHome, '.copilot', 'logs', 'cli.log'), 'junk');
    await fs.writeFile(path.join(winHome, '.codex', 'auth.json'), '{"ok":true}');

    await syncCliAuthState(stateDir, winHome);

    expect(await fs.readFile(path.join(stateDir, '.codex', 'auth.json'), 'utf8')).toBe('{"ok":true}');
    await expect(fs.stat(path.join(stateDir, '.codex', 'tmp'))).rejects.toThrow();
    await expect(fs.stat(path.join(stateDir, '.codex', '.tmp'))).rejects.toThrow();
    await expect(fs.stat(path.join(stateDir, '.copilot', 'logs'))).rejects.toThrow();
  });

  it('syncCliAuthState skips transient .local/bin artifacts, prunes stale .old, and skips unchanged binaries', async () => {
    const homeBin = path.join(fakeHomeDir, '.local', 'bin');
    const stateBin = path.join(stateDir, '.local', 'bin');
    await fs.mkdir(homeBin, { recursive: true });
    await fs.mkdir(stateBin, { recursive: true });

    const active = ['agy', 'aip', 'uv', 'uvx'];
    const transient = ['agy.123.old', 'aip.new', 'aip.tmp', 'aip.tmp.42'];
    for (const name of [...active, ...transient]) {
      await fs.writeFile(path.join(homeBin, name), `bin-${name}`);
    }
    await fs.writeFile(path.join(stateBin, 'agy.stale.old'), 'old-data');

    await syncCliAuthState(stateDir, fakeHomeDir);

    expect((await fs.readdir(stateBin)).sort()).toEqual([...active].sort());
    expect((await fs.readdir(homeBin)).sort()).toEqual([...active, ...transient].sort());
    if (process.platform !== 'win32') {
      const mode = (await fs.stat(path.join(stateBin, 'agy'))).mode & 0o777;
      expect(mode).toBe(0o755);
    }

    const firstInode = (await fs.stat(path.join(stateBin, 'agy'))).ino;
    await syncCliAuthState(stateDir, fakeHomeDir);
    const secondInode = (await fs.stat(path.join(stateBin, 'agy'))).ino;
    expect(secondInode).toBe(firstInode);
  });

  it('syncCliAuthState validates aip/session.json and writes atomically with 0600 permissions', async () => {
    const homeAip = path.join(fakeHomeDir, '.config', 'aip');
    const stateAip = path.join(stateDir, '.config', 'aip');
    await fs.mkdir(homeAip, { recursive: true });
    await fs.mkdir(stateAip, { recursive: true });

    const healthyJson = JSON.stringify({
      access_token: 'healthy-token',
      refresh_token: 'healthy-refresh',
      expires_at: 4_102_444_800,
    });
    await fs.writeFile(path.join(stateAip, 'session.json'), healthyJson);
    await fs.writeFile(path.join(homeAip, 'session.json'), '{"access":"corrupt"}');
    await fs.writeFile(path.join(homeAip, 'config.json'), '{"endpoint":"https://example.invalid"}');

    await syncCliAuthState(stateDir, fakeHomeDir);

    // Corrupt HOME session.json must not overwrite healthy PVC copy
    expect(await fs.readFile(path.join(stateAip, 'session.json'), 'utf8')).toBe(healthyJson);
    expect(await fs.readFile(path.join(stateAip, 'config.json'), 'utf8')).toContain(
      'example.invalid',
    );
    expect((await fs.readdir(stateAip)).some((name) => name.includes('.tmp-'))).toBe(false);
    if (process.platform !== 'win32') {
      expect((await fs.stat(path.join(stateAip, 'config.json'))).mode & 0o777).toBe(0o600);
    }

    // Valid HOME session.json updates PVC copy atomically with 0600 permissions
    const updatedJson = JSON.stringify({
      access_token: 'rotated-access-token',
      refresh_token: 'rotated-refresh-token',
      expires_at: 4_102_444_900,
    });
    await fs.writeFile(path.join(homeAip, 'session.json'), updatedJson);
    await syncCliAuthState(stateDir, fakeHomeDir);

    expect(await fs.readFile(path.join(stateAip, 'session.json'), 'utf8')).toBe(updatedJson);
    expect((await fs.readdir(stateAip)).some((name) => name.includes('.tmp-'))).toBe(false);
    if (process.platform !== 'win32') {
      expect((await fs.stat(path.join(stateAip, 'session.json'))).mode & 0o777).toBe(0o600);
    }
  });

  it('points buildHarnessAuthEnv to synced auth-vault directories unless AGENTMESH_AUTH_SYNC=false', async () => {
    const claudeFiles = [
      {
        relativePath: '.credentials.json',
        contentBase64: Buffer.from('{"claudeAiOauth":{"accessToken":"t"}}').toString('base64'),
      },
    ];
    await applyAuthVaultBundle(stateDir, {
      scopeType: 'harness',
      scopeKey: 'claude',
      cliProfile: '',
      contentHash: computeAuthBundleHash(claudeFiles),
      version: 1,
      files: claudeFiles,
    });

    const copilotFiles = [
      {
        relativePath: 'oauth.token',
        contentBase64: Buffer.from('gho_vault_oauth_token_123').toString('base64'),
      },
    ];
    await applyAuthVaultBundle(stateDir, {
      scopeType: 'harness',
      scopeKey: 'copilot',
      cliProfile: '',
      contentHash: computeAuthBundleHash(copilotFiles),
      version: 1,
      files: copilotFiles,
    });

    const claudeVaultEnv = await buildHarnessAuthEnv({
      harness: 'claude',
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir },
    });
    expect(claudeVaultEnv.CLAUDE_CONFIG_DIR).toBe(
      getAuthVaultScopeDir(stateDir, 'harness', 'claude', ''),
    );

    const copilotVaultEnv = await buildHarnessAuthEnv({
      harness: 'copilot',
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir },
    });
    expect(copilotVaultEnv.COPILOT_HOME).toBe(
      getAuthVaultScopeDir(stateDir, 'harness', 'copilot', ''),
    );
    expect(copilotVaultEnv.COPILOT_GITHUB_TOKEN).toBe('gho_vault_oauth_token_123');

    // AGENTMESH_AUTH_SYNC=false opts out of vault injection
    const optedOutClaude = await buildHarnessAuthEnv({
      harness: 'claude',
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHomeDir, AGENTMESH_AUTH_SYNC: 'false' },
    });
    expect(optedOutClaude.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it('injects XDG_CONFIG_HOME from UUID-keyed companion vault bundle during discoverCliModels', async () => {
    const companionUuid = '33333333-4444-4555-8666-777777777777';
    const files = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(
          JSON.stringify({
            access_token: 'uuid_models_token',
            refresh_token: 'refresh_models',
            expires_at: 4_102_444_800,
          }),
        ).toString('base64'),
      },
    ];
    await applyAuthVaultBundle(stateDir, {
      scopeType: 'companion',
      scopeKey: companionUuid,
      cliProfile: '',
      contentHash: computeAuthBundleHash(files),
      version: 1,
      files,
    });

    let seenEnv: NodeJS.ProcessEnv | undefined;
    const res = await discoverCliModels({
      harness: 'codex',
      modelsCommand: ['aip', 'models', '--json'],
      companionName: 'SpenceAI',
      companionVaultKeys: [companionUuid, 'SpenceAI', 'aip'],
      allowedWrapperBinaries: ['aip'],
      stateRoot: stateDir,
      // Simulate K8s runner container where XDG_CONFIG_HOME is always set
      baseEnv: { HOME: fakeHomeDir, XDG_CONFIG_HOME: '/home/node/.config' },
      execFileImpl: async (_cmd, _args, opts) => {
        seenEnv = opts?.env;
        return {
          exitCode: 0,
          stdout: JSON.stringify([{ id: 'spence-model-1', name: 'Spence Model 1' }]),
          stderr: '',
        };
      },
    });

    expect(res.requiresAuth).toBe(false);
    expect(res.models.map((m) => m.id)).toEqual(['spence-model-1']);
    expect(seenEnv?.XDG_CONFIG_HOME).toBe(
      path.join(getAuthVaultScopeDir(stateDir, 'companion', companionUuid, ''), '.config'),
    );
  });
});

describe('tightenSensitiveDirPermissions Windows ACL hardening', () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = path.resolve(
      process.cwd(),
      `.test-tmp-acl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    await fs.mkdir(path.join(rootDir, 'appdata', 'aip'), { recursive: true });
    await fs.mkdir(path.join(rootDir, 'home', '.config', 'aip'), { recursive: true });
    await fs.mkdir(path.join(rootDir, 'home', '.aip'), { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('invokes icacls with /inheritance:r and a current-user grant on win32', async () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    await tightenSensitiveDirPermissions(path.join(rootDir, 'appdata', 'aip'), {
      platform: 'win32',
      env: { USERNAME: 'chloe', USERDOMAIN: 'CHLOES-LAPTOP' },
      execFn: async (command, args) => {
        calls.push({ command, args: [...args] });
        return { exitCode: 0 };
      },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe('icacls');
    expect(calls[0]!.args[0]).toBe(path.join(rootDir, 'appdata', 'aip'));
    expect(calls[0]!.args).toContain('/inheritance:r');
    expect(calls[0]!.args).toContain('/grant:r');
    expect(calls[0]!.args.at(-1)).toBe('CHLOES-LAPTOP\\chloe:(OI)(CI)F');
  });

  it('also tightens the aip subdirectory of the target dir on win32', async () => {
    const calls: string[][] = [];
    await tightenSensitiveDirPermissions(path.join(rootDir, 'appdata'), {
      platform: 'win32',
      env: { USERNAME: 'chloe', USERDOMAIN: 'CHLOES-LAPTOP' },
      execFn: async (_command, args) => {
        calls.push([...args]);
        return { exitCode: 0 };
      },
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]![0]).toBe(path.join(rootDir, 'appdata'));
    expect(calls[1]![0]).toBe(path.join(rootDir, 'appdata', 'aip'));
  });

  it('skips cleanly when the directory does not exist', async () => {
    let callCount = 0;
    await tightenSensitiveDirPermissions(path.join(rootDir, 'missing'), {
      platform: 'win32',
      env: { USERNAME: 'chloe', USERDOMAIN: 'CHLOES-LAPTOP' },
      execFn: async () => {
        callCount += 1;
        return { exitCode: 0 };
      },
    });
    expect(callCount).toBe(0);
  });

  it('tightenAipCredentialDirs covers ~/.config, ~/.aip, and %APPDATA%\\aip', async () => {
    const calls: string[][] = [];
    await tightenAipCredentialDirs(
      {
        HOME: path.join(rootDir, 'home'),
        APPDATA: path.join(rootDir, 'appdata'),
        USERNAME: 'chloe',
        USERDOMAIN: 'CHLOES-LAPTOP',
      } as NodeJS.ProcessEnv,
      {
        platform: 'win32',
        execFn: async (_command, args) => {
          calls.push([...args]);
          return { exitCode: 0 };
        },
      },
    );

    expect(calls.map((args) => args[0])).toEqual([
      path.join(rootDir, 'home', '.config'),
      path.join(rootDir, 'home', '.config', 'aip'),
      path.join(rootDir, 'home', '.aip'),
      path.join(rootDir, 'appdata', 'aip'),
    ]);
    for (const args of calls) {
      expect(args).toContain('/inheritance:r');
      expect(args).toContain('CHLOES-LAPTOP\\chloe:(OI)(CI)F');
    }
  });

  it('tightenAipCredentialDirs tightens env.XDG_CONFIG_HOME/aip and its 0660 files on POSIX', async () => {
    if (process.platform === 'win32') return;
    const homeDir = path.join(rootDir, 'home-posix');
    const xdgConfig = path.join(rootDir, 'vault', 'default', '.config');
    const aipDir = path.join(xdgConfig, 'aip');
    await fs.mkdir(homeDir, { recursive: true });
    await fs.mkdir(aipDir, { recursive: true });
    await fs.chmod(xdgConfig, 0o770);
    await fs.chmod(aipDir, 0o770);
    const lockFile = path.join(aipDir, 'session.lock');
    const updateCheck = path.join(aipDir, 'update-check');
    await fs.writeFile(lockFile, '');
    await fs.writeFile(updateCheck, '');
    await fs.chmod(lockFile, 0o660);
    await fs.chmod(updateCheck, 0o660);

    await tightenAipCredentialDirs(
      { HOME: homeDir, XDG_CONFIG_HOME: xdgConfig } as NodeJS.ProcessEnv,
      { platform: 'linux' },
    );

    expect((await fs.stat(xdgConfig)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(aipDir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(lockFile)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(updateCheck)).mode & 0o777).toBe(0o600);
  });
});
