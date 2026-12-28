import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecFileFn } from './cli-discovery.js';
import {
  DEFAULT_AGY_CLOUD_CODE_ENDPOINT,
  DEFAULT_CLAUDE_USAGE_URL,
  DEFAULT_CODEX_USAGE_URL,
  DEFAULT_COPILOT_USER_URL,
  parseGenericQuotaOutput,
  probeProviderQuotas,
} from './quota-probe.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('probeProviderQuotas', () => {
  let tmpDir: string;
  let stateDir: string;
  let fakeHome: string;
  const fixedNow = new Date('2026-12-03T12:00:00.000Z');

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-quota-probe-'));
    stateDir = path.join(tmpDir, 'state');
    fakeHome = path.join(tmpDir, 'home');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(fakeHome, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('probes Antigravity (agy) quota, deduplicates per profile, and filters windows by model family', async () => {
    const tokenPath = path.join(fakeHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    await fs.mkdir(path.dirname(tokenPath), { recursive: true });
    await fs.writeFile(
      tokenPath,
      JSON.stringify({
        token: {
          access_token: 'agy-access-token-123',
          expiry: '2026-12-03T13:00:00.000000000Z',
        },
      }),
    );

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const targetUrl = String(url);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer agy-access-token-123');
      expect(headers.get('user-agent')).toBe('antigravity/cli/1.6.2');

      if (targetUrl === `${DEFAULT_AGY_CLOUD_CODE_ENDPOINT}/v1internal:loadCodeAssist`) {
        return jsonResponse({
          cloudaicompanionProject: 'proj-agy-1',
          paidTier: { name: 'Google AI Ultra' },
        });
      }
      if (targetUrl === `${DEFAULT_AGY_CLOUD_CODE_ENDPOINT}/v1internal:retrieveUserQuotaSummary`) {
        expect(JSON.parse(String(init?.body))).toEqual({ project: 'proj-agy-1' });
        return jsonResponse({
          groups: [
            {
              displayName: 'Gemini',
              buckets: [
                {
                  bucketId: 'gemini-5h',
                  window: '5h',
                  remainingFraction: 0.825,
                  resetTime: '2026-12-03T16:30:00Z',
                },
                {
                  bucketId: 'gemini-weekly',
                  window: 'weekly',
                  remainingFraction: 0.91,
                  resetTime: '2026-12-09T00:00:00Z',
                },
              ],
            },
            {
              displayName: 'Third-party',
              buckets: [
                {
                  bucketId: '3p-5h',
                  window: '5h',
                  remainingFraction: 0.4,
                  resetTime: '2026-12-03T15:00:00Z',
                },
                {
                  bucketId: '3p-disabled',
                  window: 'weekly',
                  disabled: true,
                  remainingFraction: 0,
                },
              ],
            },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    const execFileMock: ExecFileFn = vi.fn(async (cmd, args) => {
      if (cmd === 'agy' && args[0] === '--version') {
        return { exitCode: 0, stdout: 'agy version 1.6.2\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    const snapshots = await probeProviderQuotas({
      targets: [
        { providerId: 'agy-gemini', harness: 'agy', modelId: 'gemini-3-pro' },
        { providerId: 'agy-claude', harness: 'agy', modelId: 'claude-sonnet-5' },
      ],
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHome },
      homeDir: fakeHome,
      fetchImpl: fetchMock as unknown as typeof fetch,
      execFileImpl: execFileMock,
      now: () => fixedNow,
    });

    // Only 1 loadCodeAssist + 1 retrieveUserQuotaSummary call for both providers
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(snapshots).toHaveLength(2);

    const geminiSnap = snapshots.find((s) => s.providerId === 'agy-gemini')!;
    expect(geminiSnap.supported).toBe(true);
    expect(geminiSnap.plan).toBe('Google AI Ultra');
    expect(geminiSnap.windows).toEqual([
      {
        id: 'gemini-5h',
        label: 'Gemini · 5h',
        remainingPct: 82.5,
        unit: 'percent',
        unlimited: false,
        resetsAt: '2026-12-03T16:30:00.000Z',
      },
      {
        id: 'gemini-weekly',
        label: 'Gemini · Weekly',
        remainingPct: 91,
        unit: 'percent',
        unlimited: false,
        resetsAt: '2026-12-09T00:00:00.000Z',
      },
    ]);

    const thirdPartySnap = snapshots.find((s) => s.providerId === 'agy-claude')!;
    expect(thirdPartySnap.supported).toBe(true);
    expect(thirdPartySnap.windows).toEqual([
      {
        id: '3p-5h',
        label: 'Third-party · 5h',
        remainingPct: 40,
        unit: 'percent',
        unlimited: false,
        resetsAt: '2026-12-03T15:00:00.000Z',
      },
    ]);
  });

  it('refreshes expired agy token via `agy models` and falls back to retrieveUserQuota for Starter Gemini', async () => {
    const tokenPath = path.join(fakeHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    await fs.mkdir(path.dirname(tokenPath), { recursive: true });
    await fs.writeFile(
      tokenPath,
      JSON.stringify({
        token: {
          access_token: 'expired-token',
          expiry: '2026-12-03T11:00:00Z',
        },
      }),
    );

    const execFileMock: ExecFileFn = vi.fn(async (cmd, args) => {
      if (cmd === 'agy' && args[0] === 'models') {
        await fs.writeFile(
          tokenPath,
          JSON.stringify({
            token: {
              access_token: 'refreshed-token',
              expiry: '2026-12-03T14:00:00Z',
            },
          }),
        );
        return { exitCode: 0, stdout: 'gemini-3-pro\n', stderr: '' };
      }
      return { exitCode: 127, stdout: '', stderr: '' };
    });

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const targetUrl = String(url);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer refreshed-token');

      if (targetUrl.endsWith(':loadCodeAssist')) {
        return jsonResponse({ currentTier: { name: 'Starter' } });
      }
      if (targetUrl.endsWith(':retrieveUserQuotaSummary')) {
        return jsonResponse({ groups: [] });
      }
      if (targetUrl.endsWith(':retrieveUserQuota')) {
        return jsonResponse({
          buckets: [
            { modelId: 'gemini-3-pro', remainingFraction: 0.65, resetTime: '2026-12-03T17:00:00Z' },
            { modelId: 'gemini-3-flash', remainingFraction: 0.9, resetTime: '2026-12-03T17:00:00Z' },
          ],
        });
      }
      return jsonResponse({}, 404);
    });

    const [snap] = await probeProviderQuotas({
      targets: [{ providerId: 'agy-starter', harness: 'agy', modelId: 'gemini-3-pro' }],
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHome },
      homeDir: fakeHome,
      fetchImpl: fetchMock as unknown as typeof fetch,
      execFileImpl: execFileMock,
      now: () => fixedNow,
    });

    expect(snap?.supported).toBe(true);
    expect(snap?.plan).toBe('Starter');
    expect(snap?.windows).toEqual([
      {
        id: 'gemini-model-limit',
        label: 'Gemini models',
        remainingPct: 65,
        unit: 'percent',
        unlimited: false,
        resetsAt: '2026-12-03T17:00:00.000Z',
      },
    ]);
  });

  it('prefers native `agy usage --output-format json` over direct Cloud Code RPCs', async () => {
    const cliPayload = {
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 0.7617,
                  reset_time: '2026-12-21T04:59:14Z',
                },
                {
                  id: 'gemini-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.9235,
                  reset_time: '2026-12-15T17:46:03Z',
                },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [
                {
                  id: '3p-weekly',
                  name: 'Weekly Limit Remaining',
                  window: 'weekly',
                  remaining_fraction: 1,
                },
                {
                  id: '3p-5h',
                  name: 'Five Hour Limit Remaining',
                  window: '5h',
                  remaining_fraction: 0.85,
                  reset_time: '2026-12-15T19:00:00Z',
                },
              ],
            },
          ],
        },
      },
    };

    const execFileMock: ExecFileFn = vi.fn(async (cmd, args) => {
      if (cmd === 'agy' && args[0] === 'usage' && args.includes('--output-format')) {
        return { exitCode: 0, stdout: JSON.stringify(cliPayload), stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: '' };
    });

    const fetchMock = vi.fn(async () => {
      throw new Error('fetch should not be called when agy usage CLI succeeds');
    });

    const snapshots = await probeProviderQuotas({
      targets: [
        { providerId: 'agy-gemini', harness: 'agy', modelId: 'gemini-4-neon-high' },
        { providerId: 'agy-claude', harness: 'agy', modelId: 'claude-opus-5-5' },
      ],
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHome },
      homeDir: fakeHome,
      fetchImpl: fetchMock as unknown as typeof fetch,
      execFileImpl: execFileMock,
      now: () => fixedNow,
    });

    expect(fetchMock).not.toHaveBeenCalled();
    const geminiSnap = snapshots.find((s) => s.providerId === 'agy-gemini')!;
    const claudeSnap = snapshots.find((s) => s.providerId === 'agy-claude')!;

    expect(geminiSnap.supported).toBe(true);
    expect(geminiSnap.windows).toEqual([
      {
        id: 'gemini-weekly',
        label: 'Gemini Models · Weekly',
        remainingPct: 76.2,
        unit: 'percent',
        unlimited: false,
        resetsAt: '2026-12-21T04:59:14.000Z',
      },
      {
        id: 'gemini-5h',
        label: 'Gemini Models · 5h',
        remainingPct: 92.4,
        unit: 'percent',
        unlimited: false,
        resetsAt: '2026-12-15T17:46:03.000Z',
      },
    ]);

    expect(claudeSnap.supported).toBe(true);
    expect(claudeSnap.windows).toEqual([
      {
        id: '3p-weekly',
        label: 'Claude and GPT models · Weekly',
        remainingPct: 100,
        unit: 'percent',
        unlimited: false,
        resetsAt: null,
      },
      {
        id: '3p-5h',
        label: 'Claude and GPT models · 5h',
        remainingPct: 85,
        unit: 'percent',
        unlimited: false,
        resetsAt: '2026-12-15T19:00:00.000Z',
      },
    ]);
  });

  it('probes GitHub Copilot quota from stored OAuth token', async () => {
    const copilotDir = path.join(fakeHome, '.copilot');
    await fs.mkdir(copilotDir, { recursive: true });
    await fs.writeFile(
      path.join(copilotDir, 'config.json'),
      JSON.stringify({ oauth_token: 'gho_copilot_secret_token' }),
    );

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(DEFAULT_COPILOT_USER_URL);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('token gho_copilot_secret_token');
      return jsonResponse({
        copilot_plan: 'individual',
        quota_reset_date_utc: '2027-01-01T00:00:00Z',
        quota_snapshots: {
          chat: { unlimited: true },
          completions: { unlimited: true },
          premium_interactions: {
            entitlement: 300,
            remaining: 210,
            percent_remaining: 70,
            unlimited: false,
          },
        },
      });
    });

    const [snap] = await probeProviderQuotas({
      targets: [{ providerId: 'copilot-main', harness: 'copilot' }],
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHome },
      homeDir: fakeHome,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => fixedNow,
    });

    expect(snap).toMatchObject({
      providerId: 'copilot-main',
      source: 'copilot',
      supported: true,
      plan: 'individual',
      windows: [
        {
          id: 'premium_interactions',
          label: 'Premium requests',
          remainingPct: 70,
          used: 90,
          remaining: 210,
          limit: 300,
          unit: 'requests',
          unlimited: false,
          resetsAt: '2027-01-01T00:00:00.000Z',
        },
      ],
    });
  });

  it('probes Claude OAuth usage and returns unsupported for API-key-only Claude', async () => {
    const claudeProfileDir = path.join(stateDir, 'claude', 'work');
    await fs.mkdir(claudeProfileDir, { recursive: true });
    await fs.writeFile(
      path.join(claudeProfileDir, '.credentials.json'),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: 'claude-oauth-token',
          subscriptionType: 'max',
        },
      }),
    );

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(DEFAULT_CLAUDE_USAGE_URL);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer claude-oauth-token');
      expect(headers.get('anthropic-beta')).toBe('oauth-2025-04-20');
      return jsonResponse({
        five_hour: { utilization: 24.5, resets_at: '2026-12-03T16:00:00Z' },
        seven_day: { utilization: 60, resets_at: '2026-12-08T00:00:00Z' },
        extra_usage: {
          is_enabled: true,
          monthly_limit: 5000,
          used_credits: 1250,
          utilization: 25,
        },
      });
    });

    const snapshots = await probeProviderQuotas({
      targets: [
        { providerId: 'claude-oauth', harness: 'claude', cliProfile: 'work' },
        { providerId: 'claude-apikey', harness: 'claude' },
      ],
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHome },
      homeDir: fakeHome,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => fixedNow,
    });

    const oauthSnap = snapshots.find((s) => s.providerId === 'claude-oauth')!;
    expect(oauthSnap.supported).toBe(true);
    expect(oauthSnap.plan).toBe('max');
    expect(oauthSnap.windows).toEqual([
      {
        id: 'five_hour',
        label: '5h session',
        remainingPct: 75.5,
        unit: 'percent',
        unlimited: false,
        resetsAt: '2026-12-03T16:00:00.000Z',
      },
      {
        id: 'seven_day',
        label: '7d weekly',
        remainingPct: 40,
        unit: 'percent',
        unlimited: false,
        resetsAt: '2026-12-08T00:00:00.000Z',
      },
      {
        id: 'extra_usage',
        label: 'Extra usage',
        remainingPct: 75,
        used: 12.5,
        remaining: 37.5,
        limit: 50,
        unit: 'usd',
        unlimited: false,
        resetsAt: null,
      },
    ]);

    const apiKeySnap = snapshots.find((s) => s.providerId === 'claude-apikey')!;
    expect(apiKeySnap.supported).toBe(false);
    expect(apiKeySnap.windows).toEqual([]);
  });

  it('probes Codex ChatGPT OAuth usage and skips custom baseUrl providers', async () => {
    const codexDir = path.join(fakeHome, '.codex');
    await fs.mkdir(codexDir, { recursive: true });
    await fs.writeFile(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({
        tokens: {
          access_token: 'codex-jwt-token',
          account_id: 'acct_123',
        },
      }),
    );

    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe(DEFAULT_CODEX_USAGE_URL);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer codex-jwt-token');
      expect(headers.get('chatgpt-account-id')).toBe('acct_123');
      return jsonResponse({
        plan_type: 'pro',
        rate_limit: {
          primary_window: {
            used_percent: 15,
            limit_window_seconds: 18000,
            reset_after_seconds: 3600,
          },
          secondary_window: {
            used_percent: 42,
            limit_window_seconds: 604800,
            reset_at: 1796860800,
          },
        },
        credits: {
          has_credits: true,
          unlimited: false,
          balance: '140.5',
        },
      });
    });

    const snapshots = await probeProviderQuotas({
      targets: [
        { providerId: 'codex-pro', harness: 'codex' },
        { providerId: 'local-qwen', harness: 'codex', baseUrl: 'http://127.0.0.1:11434/v1' },
      ],
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHome },
      homeDir: fakeHome,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => fixedNow,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);

    const codexSnap = snapshots.find((s) => s.providerId === 'codex-pro')!;
    expect(codexSnap.supported).toBe(true);
    expect(codexSnap.plan).toBe('pro');
    expect(codexSnap.windows).toEqual([
      {
        id: 'primary_window',
        label: '5h window',
        remainingPct: 85,
        unit: 'percent',
        unlimited: false,
        resetsAt: '2026-12-03T13:00:00.000Z',
      },
      {
        id: 'secondary_window',
        label: '7d window',
        remainingPct: 58,
        unit: 'percent',
        unlimited: false,
        resetsAt: new Date(1796860800 * 1000).toISOString(),
      },
      {
        id: 'credits',
        label: 'Credits',
        remaining: 140.5,
        unit: 'credits',
        unlimited: false,
      },
    ]);

    const localSnap = snapshots.find((s) => s.providerId === 'local-qwen')!;
    expect(localSnap.supported).toBe(false);
    expect(localSnap.windows).toEqual([]);
  });

  it('returns supported=true with error message when an upstream quota endpoint fails', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ message: 'Forbidden' }, 403));

    const [snap] = await probeProviderQuotas({
      targets: [{ providerId: 'copilot-err', harness: 'copilot' }],
      stateRoot: stateDir,
      baseEnv: { HOME: fakeHome, COPILOT_OAUTH_TOKEN: 'gho_valid_token' },
      homeDir: fakeHome,
      fetchImpl: fetchMock as unknown as typeof fetch,
      now: () => fixedNow,
    });

    expect(snap).toMatchObject({
      providerId: 'copilot-err',
      source: 'copilot',
      supported: true,
      windows: [],
      error: 'GitHub Copilot API returned HTTP 403',
    });
  });

  it('parses generic companion quota output (aip status text, JSON, and custom named-group regex)', () => {
    const aipWindows = parseGenericQuotaOutput(
      'signed in as ckchessmaster\npolicy accepted: yes\ntokens used today: 0 of 100000000\n',
    );
    expect(aipWindows).toEqual([
      {
        id: 'companion_usage',
        label: 'Daily tokens',
        remainingPct: 100,
        used: 0,
        remaining: 100_000_000,
        limit: 100_000_000,
        unit: 'tokens',
        unlimited: false,
        resetsAt: null,
      },
    ]);

    const jsonWindows = parseGenericQuotaOutput(
      JSON.stringify({ used: 250, limit: 1000, unit: 'requests', label: 'Hourly' }),
    );
    expect(jsonWindows[0]).toMatchObject({
      label: 'Hourly',
      unit: 'requests',
      used: 250,
      remaining: 750,
      limit: 1000,
      remainingPct: 75,
    });

    const regexWindows = parseGenericQuotaOutput('Quota status -> consumed=25M max=100M', {
      quotaRegex: 'consumed=(?<used>[\\d.]+[kmb]?)\\s+max=(?<limit>[\\d.]+[kmb]?)',
      quotaLabel: 'Custom tokens',
      quotaUnit: 'tokens',
    });
    expect(regexWindows[0]).toMatchObject({
      label: 'Custom tokens',
      unit: 'tokens',
      used: 25_000_000,
      remaining: 75_000_000,
      limit: 100_000_000,
      remainingPct: 75,
    });
  });

  it('probes companion quotaCommand via execFile and enforces allowedWrapperBinaries', async () => {
    const execMock: ExecFileFn = async (cmd, args) => {
      expect(cmd === 'aip' || /[\\/]aip(?:\.exe)?$/i.test(cmd)).toBe(true);
      expect(args).toEqual(['status']);
      return {
        exitCode: 0,
        stdout: 'signed in as ckchessmaster\ntokens used today: 25000000 of 100000000\n',
        stderr: '',
      };
    };

    const [allowedSnap, blockedSnap] = await probeProviderQuotas({
      targets: [
        {
          providerId: 'aip-codex',
          harness: 'codex',
          quotaCommand: ['aip', 'status'],
        },
        {
          providerId: 'disallowed-cli',
          harness: 'codex',
          quotaCommand: ['evil-cli', 'status'],
        },
      ],
      stateRoot: stateDir,
      // Simulate K8s runner container where XDG_CONFIG_HOME is always set
      baseEnv: { XDG_CONFIG_HOME: '/home/node/.config' },
      allowedWrapperBinaries: ['aip'],
      execFileImpl: execMock,
      now: () => fixedNow,
    });

    expect(allowedSnap).toMatchObject({
      providerId: 'aip-codex',
      source: 'companion',
      supported: true,
      plan: 'aip',
      windows: [
        {
          label: 'Daily tokens',
          unit: 'tokens',
          used: 25_000_000,
          remaining: 75_000_000,
          limit: 100_000_000,
          remainingPct: 75,
        },
      ],
    });

    expect(blockedSnap).toMatchObject({
      providerId: 'disallowed-cli',
      source: 'companion',
      supported: true,
      windows: [],
    });
    expect(blockedSnap?.error).toContain('not allowed');
  });

  it('uses resolveCompanionVaultKeys to inject XDG_CONFIG_HOME for companion quotaCommand', async () => {
    const { applyAuthVaultBundle, computeAuthBundleHash, getAuthVaultScopeDir } = await import(
      './auth-bundle.js'
    );
    const companionUuid = '44444444-5555-4666-8777-888888888888';
    const files = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(
          JSON.stringify({
            access_token: 'uuid_quota_token',
            refresh_token: 'refresh_quota',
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
    const [snap] = await probeProviderQuotas({
      targets: [
        {
          providerId: 'aip-codex',
          harness: 'codex',
          quotaCommand: ['aip', 'status'],
        },
      ],
      stateRoot: stateDir,
      // Simulate K8s runner container where XDG_CONFIG_HOME is always set
      baseEnv: { XDG_CONFIG_HOME: '/home/node/.config' },
      allowedWrapperBinaries: ['aip'],
      resolveCompanionVaultKeys: (binary) =>
        binary === 'aip' ? [companionUuid, 'SpenceAI', 'aip'] : [binary],
      execFileImpl: async (_cmd, _args, opts) => {
        seenEnv = opts?.env;
        return {
          exitCode: 0,
          stdout: 'signed in as tester\ntokens used today: 10 of 100\n',
          stderr: '',
        };
      },
      now: () => fixedNow,
    });

    expect(snap?.supported).toBe(true);
    expect(seenEnv?.XDG_CONFIG_HOME).toBe(
      path.join(getAuthVaultScopeDir(stateDir, 'companion', companionUuid, ''), '.config'),
    );
  });
});
