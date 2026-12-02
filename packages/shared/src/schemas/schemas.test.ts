import { describe, expect, it } from 'vitest';
import {
  CliHarnessAuthStatusSchema,
  CreateProviderAccountInputSchema,
  CreateRepoInputSchema,
  CreateSessionInputSchema,
  DiscoveredModelSchema,
  ProviderHealthReportItemSchema,
  RunnerToServerMessageSchema,
  RunnerTurnEventSchema,
  ServerToRunnerMessageSchema,
  ShipPolicySchema,
} from '../index.js';

describe('shared Zod contracts', () => {
  it('validates repo, provider account, and session creation inputs with defaults', () => {
    const repo = CreateRepoInputSchema.parse({
      name: 'agent-mesh',
      remoteUrl: 'https://github.com/org/agent-mesh.git',
      localPath: '/home/dev/agent-mesh',
    });
    expect(repo.defaultBranch).toBe('main');

    const account = CreateProviderAccountInputSchema.parse({
      name: 'Claude Work',
      harness: 'claude',
      tier: 'heavy',
      model: 'claude-sonnet-4-5',
      scheduleWindows: [
        {
          daysOfWeek: [1, 2, 3, 4, 5],
          startHour: 9,
          endHour: 17,
          timezone: 'America/New_York',
        },
      ],
      quotaConfig: {
        dailyTurnSoftCap: 100,
        cooldownSecondsOn429: 300,
      },
    });
    expect(account.scheduleWindows?.[0]?.startMinute).toBe(0);

    const session = CreateSessionInputSchema.parse({
      repoId: 'repo_1',
    });
    expect(session.mode).toBe('interactive');
    expect(session.phase).toBe('chat');
  });

  it('parses discriminated RunnerTurnEvent and WebSocket RPC messages', () => {
    const now = new Date().toISOString();

    const event = RunnerTurnEventSchema.parse({
      type: 'failover_notice',
      sessionId: 'sess_1',
      turnId: 'turn_1',
      timestamp: now,
      fromAccountId: 'acct_1',
      toAccountId: 'acct_2',
      fromHarness: 'claude',
      toHarness: 'codex',
      reason: 'HTTP 429 rate limited',
      httpStatus: 429,
      cooldownSeconds: 300,
      attempt: 1,
    });
    expect(event.type).toBe('failover_notice');

    const runnerMsg = RunnerToServerMessageSchema.parse({
      type: 'turn_event',
      runnerId: 'runner_1',
      event,
    });
    expect(runnerMsg.type).toBe('turn_event');

    const shipMsg = ServerToRunnerMessageSchema.parse({
      type: 'request_ship_action',
      requestId: 'req_1',
      shipRunId: 'ship_1',
      sessionId: 'sess_1',
      worktreePath: '/tmp/wt',
      branchName: 'feat/v3',
      baseBranch: 'main',
      action: 'full_ship',
      policy: ShipPolicySchema.parse({ mode: 'auto_merge' }),
    });
    expect(shipMsg.type).toBe('request_ship_action');
  });

  it('rejects invalid harness and schedule window values', () => {
    expect(() =>
      CreateProviderAccountInputSchema.parse({
        name: 'Bad',
        harness: 'unknown-cli',
        tier: 'heavy',
        model: 'x',
      }),
    ).toThrow();

    expect(() =>
      CreateProviderAccountInputSchema.parse({
        name: 'Bad Window',
        harness: 'codex',
        tier: 'workhorse',
        model: 'gpt-5',
        scheduleWindows: [
          { daysOfWeek: [7], startHour: 9, endHour: 17, timezone: 'UTC' },
        ],
      }),
    ).toThrow();

    expect(() =>
      CreateProviderAccountInputSchema.parse({
        name: 'Bad Timezone',
        harness: 'codex',
        tier: 'workhorse',
        model: 'gpt-5',
        scheduleWindows: [
          { daysOfWeek: [1, 2, 3], startHour: 9, endHour: 17, timezone: 'Not/A_Timezone' },
        ],
      }),
    ).toThrow();
  });

  it('parses CLI auth status, model discovery, baseUrl health reports, and PTY login terminal RPC messages', () => {
    const now = new Date().toISOString();

    const healthReport = ProviderHealthReportItemSchema.parse({
      harness: 'agy',
      baseUrl: 'http://127.0.0.1:8080/v1',
      healthState: 'healthy',
      checkedAt: now,
    });
    expect(healthReport.baseUrl).toBe('http://127.0.0.1:8080/v1');

    const authStatus = CliHarnessAuthStatusSchema.parse({
      harness: 'claude',
      available: true,
      authenticated: true,
      authMethod: 'oauth',
      cliProfile: 'work',
    });
    expect(authStatus.authenticated).toBe(true);

    const model = DiscoveredModelSchema.parse({ id: 'claude-sonnet-4-5' });
    expect(model.source).toBe('cli');

    const authReq = ServerToRunnerMessageSchema.parse({
      type: 'cli_auth_status_request',
      requestId: 'req_auth_1',
      harnesses: ['claude', 'codex'],
      cliProfile: 'work',
    });
    expect(authReq.type).toBe('cli_auth_status_request');

    const authRes = RunnerToServerMessageSchema.parse({
      type: 'cli_auth_status_result',
      requestId: 'req_auth_1',
      statuses: [authStatus],
    });
    expect(authRes.type).toBe('cli_auth_status_result');
    if (authRes.type === 'cli_auth_status_result') {
      expect(authRes.statuses).toHaveLength(1);
    }

    const discoverReq = ServerToRunnerMessageSchema.parse({
      type: 'discover_models_request',
      requestId: 'req_disc_1',
      harness: 'agy',
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKey: 'sk-test',
    });
    expect(discoverReq.type).toBe('discover_models_request');

    const discoverRes = RunnerToServerMessageSchema.parse({
      type: 'discover_models_result',
      requestId: 'req_disc_1',
      harness: 'agy',
      models: [{ id: 'gpt-5', source: 'api' }],
    });
    expect(discoverRes.type).toBe('discover_models_result');
    if (discoverRes.type === 'discover_models_result') {
      expect(discoverRes.requiresAuth).toBe(false);
      expect(discoverRes.models[0]?.source).toBe('api');
    }

    const loginTerminalOpen = ServerToRunnerMessageSchema.parse({
      type: 'terminal_open',
      requestId: 'req_term_1',
      terminalId: 'term_1',
      sessionId: 'cli-login',
      pty: true,
      cliLoginHarness: 'copilot',
      cliProfile: 'default',
    });
    expect(loginTerminalOpen.type).toBe('terminal_open');
    if (loginTerminalOpen.type === 'terminal_open') {
      expect(loginTerminalOpen.cwd).toBeUndefined();
      expect(loginTerminalOpen.pty).toBe(true);
      expect(loginTerminalOpen.cliLoginHarness).toBe('copilot');
    }
  });
});
