import { describe, expect, it } from 'vitest';
import {
  CreateProviderAccountInputSchema,
  CreateRepoInputSchema,
  CreateSessionInputSchema,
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
  });
});
