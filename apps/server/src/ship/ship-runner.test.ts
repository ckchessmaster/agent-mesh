import { randomBytes } from 'node:crypto';
import type { RunnerTurnEvent } from '@agentmesh/shared';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import {
  InMemoryPushSubscriptionStore,
  WebPushService,
} from '../notifications/webpush.js';
import { InMemoryProjectStore } from '../projects/project-store.js';
import { InMemoryRepoStore } from '../repos/repo-service.js';
import { registerShipRoutes } from '../routes/ship.js';
import { InMemoryRoutingPolicyStore } from '../routing/policy-store.js';
import { InMemoryProviderAccountStore } from '../routing/provider-store.js';
import { QuotaHealthTracker } from '../routing/quota-health.js';
import { InMemoryUsageLedgerStore } from '../routing/usage-store.js';
import type {
  RunnerCommandResultMessage,
  RunnerDispatcher,
  ServerDispatchTurnInput,
  ServerRequestShipActionInput,
} from '../runner/runner-hub.js';
import { SessionEventBus } from '../sessions/event-bus.js';
import { SessionOrchestrator } from '../sessions/session-orchestrator.js';
import { InMemorySessionStore } from '../sessions/session-store.js';
import {
  createGitHubClient,
  parseGitHubOwnerRepo,
} from './github-client.js';
import type {
  CheckRunsRollup,
  GitHubClient,
  GitHubReleaseResult,
  MergePullRequestResult,
  PullRequestStatus,
} from './github-client.js';
import {
  createShipRunner,
  parseShipSlashArgs,
  ShipRunAlreadyActiveError,
} from './ship-runner.js';
import { InMemoryShipRunStore } from './ship-store.js';

interface HarnessContext {
  shipStore: InMemoryShipRunStore;
  sessionStore: InMemorySessionStore;
  repoStore: InMemoryRepoStore;
  projectStore: InMemoryProjectStore;
  eventBus: SessionEventBus;
  orchestrator: SessionOrchestrator;
  webPushService: WebPushService;
  pushSendFn: ReturnType<typeof vi.fn>;
  dispatchedTurns: ServerDispatchTurnInput[];
  shipActions: ServerRequestShipActionInput[];
  shipActionMock: ReturnType<typeof vi.fn<(input: ServerRequestShipActionInput) => Promise<RunnerCommandResultMessage>>>;
  githubMock: {
    getPullRequestStatus: ReturnType<typeof vi.fn<() => Promise<PullRequestStatus>>>;
    getCheckRunsRollup: ReturnType<typeof vi.fn<() => Promise<CheckRunsRollup>>>;
    getFailedJobLogs: ReturnType<typeof vi.fn<() => Promise<string>>>;
    mergePullRequest: ReturnType<typeof vi.fn<() => Promise<MergePullRequestResult>>>;
    deleteBranch: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
    createGitHubRelease: ReturnType<typeof vi.fn<() => Promise<GitHubReleaseResult>>>;
    getReleaseWorkflowStatus: ReturnType<typeof vi.fn>;
  };
  repoId: string;
  sessionId: string;
  shipRunner: ReturnType<typeof createShipRunner>;
  events: RunnerTurnEvent[];
}

async function createTestHarness(options?: {
  turnStatus?: 'completed' | 'failed';
}): Promise<HarnessContext> {
  const encryptionKey = randomBytes(32);
  const repoStore = new InMemoryRepoStore(encryptionKey);
  const projectStore = new InMemoryProjectStore(encryptionKey);
  const sessionStore = new InMemorySessionStore();
  const shipStore = new InMemoryShipRunStore();
  const providerStore = new InMemoryProviderAccountStore(encryptionKey);
  const policyStore = new InMemoryRoutingPolicyStore();
  const usageStore = new InMemoryUsageLedgerStore();
  const quotaHealth = new QuotaHealthTracker(providerStore);
  const eventBus = new SessionEventBus();

  const events: RunnerTurnEvent[] = [];
  const pushStore = new InMemoryPushSubscriptionStore();
  await pushStore.upsert({
    endpoint: 'https://push.example.test/sub-1',
    p256dh: 'p256dh-key',
    auth: 'auth-key',
  });
  const vapidKeys = webpush.generateVAPIDKeys();
  const pushSendFn = vi.fn(async () => ({ statusCode: 201, body: '', headers: {} }));
  const webPushService = new WebPushService({
    vapidPublicKey: vapidKeys.publicKey,
    vapidPrivateKey: vapidKeys.privateKey,
    store: pushStore,
    sendFn: pushSendFn as unknown as NonNullable<
      ConstructorParameters<typeof WebPushService>[0]['sendFn']
    >,
  });

  await providerStore.create({
    id: 'spence-qwen',
    name: 'Spence Qwen',
    harnessType: 'codex',
    modelId: 'qwen3-coder-next',
    baseUrl: 'http://spence.local:11434/v1',
  });
  await providerStore.create({
    id: 'antigravity',
    name: 'Antigravity Opus',
    harnessType: 'agy',
    modelId: 'claude-opus-4-6',
  });
  await policyStore.updateDefault({
    tiers: {
      high: [{ providerId: 'antigravity' }],
      medium: [{ providerId: 'spence-qwen' }, { providerId: 'antigravity' }],
      low: [{ providerId: 'spence-qwen' }],
    },
  });

  const repo = await repoStore.create({
    name: 'AgentMesh',
    slug: 'agent-mesh',
    cloneUrl: 'https://github.com/ckingdon/agent-mesh.git',
    defaultBranch: 'main',
    githubPat: 'ghp_test_repo_pat',
    homelabNamespaces: ['agentmesh'],
  });

  const dispatchedTurns: ServerDispatchTurnInput[] = [];
  const shipActions: ServerRequestShipActionInput[] = [];

  const shipActionMock = vi.fn(
    async (input: ServerRequestShipActionInput): Promise<RunnerCommandResultMessage> => {
      shipActions.push(input);
      if (input.action === 'push') {
        return {
          type: 'command_result',
          requestId: 'cmd-push',
          sessionId: input.sessionId,
          command: 'ship:push',
          exitCode: 0,
          stdout: JSON.stringify({
            committed: true,
            pushed: true,
            headCommit: 'aaa1111',
            branchName: input.branchName,
          }),
          stderr: '',
          durationMs: 20,
        };
      }
      if (input.action === 'create_pr') {
        return {
          type: 'command_result',
          requestId: 'cmd-pr',
          sessionId: input.sessionId,
          command: 'ship:create_pr',
          exitCode: 0,
          stdout: JSON.stringify({
            prNumber: 42,
            prUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
            branchName: input.branchName,
            existing: false,
          }),
          stderr: '',
          durationMs: 30,
        };
      }
      if (input.action === 'create_release') {
        return {
          type: 'command_result',
          requestId: 'cmd-rel',
          sessionId: input.sessionId,
          command: 'ship:create_release',
          exitCode: 0,
          stdout: JSON.stringify({
            releaseTag: 'v1.2.4',
            releaseUrl: 'https://github.com/ckingdon/agent-mesh/releases/tag/v1.2.4',
            targetCommitish: 'bbb2222',
            previousTag: 'v1.2.3',
            ghReleaseCreated: true,
          }),
          stderr: '',
          durationMs: 40,
        };
      }
      throw new Error(`Unexpected ship action: ${input.action}`);
    },
  );

  const runnerDispatcher: RunnerDispatcher = {
    listRunners: () => [],
    hasOnlineRunner: () => true,
    dispatchTurn: vi.fn(async (input) => {
      dispatchedTurns.push(input);
      if (options?.turnStatus === 'failed') {
        return {
          type: 'turn_result',
          requestId: 'turn-req',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'failed',
          error: 'Agent turn failed',
          errorCode: 'TURN_ERROR',
          durationMs: 10,
        };
      }
      return {
        type: 'turn_result',
        requestId: 'turn-req',
        sessionId: input.sessionId,
        turnId: input.turnId,
        status: 'completed',
        finalText: `Applied fix in phase ${input.phase} using ${input.tier} (${input.model})`,
        durationMs: 15,
      };
    }),
    cancelTurn: vi.fn(async () => true),
    requestDiff: vi.fn(),
    requestShipAction: shipActionMock,
    requestWorktreeCleanup: vi.fn(),
  };

  const orchestrator = new SessionOrchestrator({
    sessionStore,
    repoStore,
    providerStore,
    policyStore,
    usageStore,
    quotaHealth,
    runnerDispatcher,
    eventBus,
    webPushService,
  });

  const { session } = await orchestrator.createSession({
    repoId: repo.id,
    title: 'Implement durable ship loop',
    branchName: 'agentmesh/ship-loop',
    worktreePath: '/workspaces/sessions/ship-loop',
  });

  eventBus.subscribe(session.id, (env) => events.push(env.event));

  const githubMock = {
    getPullRequestStatus: vi.fn(
      async (): Promise<PullRequestStatus> => ({
        state: 'open',
        merged: false,
        mergeable: true,
        mergeableState: 'clean',
        headSha: 'head-sha-1',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      }),
    ),
    getCheckRunsRollup: vi.fn(
      async (): Promise<CheckRunsRollup> => ({
        rollup: 'success',
        checks: [
          {
            name: 'ci / test',
            status: 'completed',
            conclusion: 'success',
            detailsUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/1/job/101',
            jobId: 101,
          },
        ],
      }),
    ),
    getFailedJobLogs: vi.fn(async () => 'FAIL src/foo.test.ts\nExpected 2 to be 3'),
    mergePullRequest: vi.fn(
      async (): Promise<MergePullRequestResult> => ({
        outcome: 'merged',
        sha: 'merge-sha-99',
        message: 'Pull Request successfully merged',
      }),
    ),
    deleteBranch: vi.fn(async () => true),
    createGitHubRelease: vi.fn(
      async (): Promise<GitHubReleaseResult> => ({
        id: 500,
        tagName: 'v1.2.4',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/releases/tag/v1.2.4',
        name: 'v1.2.4',
        draft: false,
        prerelease: false,
      }),
    ),
    getReleaseWorkflowStatus: vi.fn(async () => ({ status: 'success', runs: [] })),
  };

  const shipRunner = createShipRunner({
    shipStore,
    sessionStore,
    repoStore,
    projectStore,
    runnerDispatcher,
    sessionOrchestrator: orchestrator,
    eventBus,
    webPushService,
    pollIntervalMs: 60_000,
    githubClientFactory: () => githubMock as unknown as GitHubClient,
  });

  return {
    shipStore,
    sessionStore,
    repoStore,
    projectStore,
    eventBus,
    orchestrator,
    webPushService,
    pushSendFn,
    dispatchedTurns,
    shipActions,
    shipActionMock,
    githubMock,
    repoId: repo.id,
    sessionId: session.id,
    shipRunner,
    events,
  };
}

describe('GitHubClient & URL parsing', () => {
  it('parses HTTPS and SSH GitHub clone URLs cleanly', () => {
    expect(parseGitHubOwnerRepo('https://github.com/ckingdon/agent-mesh.git')).toEqual({
      owner: 'ckingdon',
      repo: 'agent-mesh',
    });
    expect(parseGitHubOwnerRepo('https://github.com/ckingdon/agent-mesh')).toEqual({
      owner: 'ckingdon',
      repo: 'agent-mesh',
    });
    expect(parseGitHubOwnerRepo('git@github.com:ckingdon/agent-mesh.git')).toEqual({
      owner: 'ckingdon',
      repo: 'agent-mesh',
    });
    expect(parseGitHubOwnerRepo('ssh://git@github.com/ckingdon/agent-mesh.git')).toEqual({
      owner: 'ckingdon',
      repo: 'agent-mesh',
    });
    expect(() => parseGitHubOwnerRepo('not-a-valid-url')).toThrow();
  });

  it('classifies HTTP 405 checks in progress vs merge conflicts and bounds failed job logs to ~8 KB', async () => {
    const bigLog = 'A'.repeat(20_000) + '\nFINAL_ERROR_LINE';
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/pulls/42/merge') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { sha?: string };
        if (body.sha === 'sha-pending') {
          return new Response(
            JSON.stringify({ message: 'Required status checks in progress for this branch' }),
            { status: 405 },
          );
        }
        if (body.sha === 'sha-conflict') {
          return new Response(JSON.stringify({ message: 'Pull Request is not mergeable' }), {
            status: 405,
          });
        }
        return new Response(
          JSON.stringify({ sha: 'merged-sha', merged: true, message: 'Merged' }),
          { status: 200 },
        );
      }
      if (url.endsWith('/actions/jobs/555/logs')) {
        return new Response(bigLog, { status: 200 });
      }
      if (url.includes('/check-runs')) {
        return new Response(
          JSON.stringify({
            check_runs: [
              {
                id: 555,
                name: 'vitest',
                status: 'completed',
                conclusion: 'failure',
                details_url: 'https://github.com/o/r/actions/runs/9/job/555',
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    });

    const client = createGitHubClient({
      pat: 'ghp_unit_test_pat',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const checksInProgress = await client.mergePullRequest('o', 'r', 42, 'sha-pending');
    expect(checksInProgress.outcome).toBe('checks_in_progress');

    const conflict = await client.mergePullRequest('o', 'r', 42, 'sha-conflict');
    expect(conflict.outcome).toBe('merge_conflict');

    const merged = await client.mergePullRequest('o', 'r', 42, 'sha-ok');
    expect(merged).toEqual({ outcome: 'merged', sha: 'merged-sha', message: 'Merged' });

    const rollup = await client.getCheckRunsRollup('o', 'r', 'sha-1');
    expect(rollup.rollup).toBe('failure');
    expect(rollup.checks[0]?.jobId).toBe(555);

    const logs = await client.getFailedJobLogs('o', 'r', 555, 8192);
    expect(Buffer.byteLength(logs, 'utf8')).toBeLessThanOrEqual(8192);
    expect(logs).toContain('FINAL_ERROR_LINE');
    expect(logs).toContain('truncated');
  });

  it('parses /ship slash command args cleanly', () => {
    expect(parseShipSlashArgs('')).toEqual({});
    expect(parseShipSlashArgs('pr')).toEqual({ mode: 'pr_only' });
    expect(parseShipSlashArgs('merge')).toEqual({ mode: 'auto_merge' });
    expect(parseShipSlashArgs('release minor')).toEqual({
      mode: 'merge_and_release',
      releaseBump: 'minor',
    });
    expect(parseShipSlashArgs('release major')).toEqual({
      mode: 'merge_and_release',
      releaseBump: 'major',
    });
  });
});

describe('ShipRunner durable state machine', () => {
  it('runs the full happy path: open_pr -> ci_running -> merging -> releasing -> completed', async () => {
    const h = await createTestHarness();

    // First CI poll is pending, second is green
    h.githubMock.getCheckRunsRollup
      .mockResolvedValueOnce({
        rollup: 'pending',
        checks: [{ name: 'ci / test', status: 'in_progress', conclusion: null, detailsUrl: null }],
      })
      .mockResolvedValueOnce({
        rollup: 'success',
        checks: [{ name: 'ci / test', status: 'completed', conclusion: 'success', detailsUrl: null }],
      });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'merge_and_release',
      releaseBump: 'patch',
    });
    expect(started.status).toBe('ci_running');
    expect(started.prNumber).toBe(42);
    expect(started.prUrl).toBe('https://github.com/ckingdon/agent-mesh/pull/42');
    expect(h.shipActions.map((a) => a.action)).toEqual(['push', 'create_pr']);
    expect(h.shipActions[0]?.githubPat).toBe('ghp_test_repo_pat');
    expect(h.shipActions[1]?.githubPat).toBe('ghp_test_repo_pat');

    // Tick 1: CI still pending
    const t1 = await h.shipRunner.tickRun(started);
    expect(t1.status).toBe('ci_running');
    expect(t1.ciStatus).toBe('pending');

    // Tick 2: CI green -> transitions to merging
    const t2 = await h.shipRunner.tickRun(t1);
    expect(t2.status).toBe('merging');
    expect(t2.ciStatus).toBe('passing');

    // Tick 3: Merge PR -> transitions to releasing
    const t3 = await h.shipRunner.tickRun(t2);
    expect(t3.status).toBe('releasing');
    expect(t3.mergedAt).not.toBeNull();
    expect(h.githubMock.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(h.githubMock.deleteBranch).toHaveBeenCalledTimes(1);

    // Tick 4: Cut release -> completed
    const t4 = await h.shipRunner.tickRun(t3);
    expect(t4.status).toBe('completed');
    expect(t4.releaseTag).toBe('v1.2.4');
    expect(t4.releaseUrl).toBe('https://github.com/ckingdon/agent-mesh/releases/tag/v1.2.4');
    expect(h.shipActions.at(-1)?.action).toBe('create_release');
    expect(h.shipActions.at(-1)?.githubPat).toBe('ghp_test_repo_pat');
    expect(h.shipActions.at(-1)?.repoRemoteUrl).toBe(
      'https://github.com/ckingdon/agent-mesh.git',
    );

    // Chat thread gets release + Helm/deploy follow-up message and Web Push is fired
    const messages = await h.sessionStore.listMessages(h.sessionId);
    const lastMsg = messages[messages.length - 1];
    expect(lastMsg?.content).toContain('v1.2.4');
    expect(lastMsg?.content).toContain('Helm/Flux');
    expect(h.pushSendFn).toHaveBeenCalledTimes(1);

    // SSE ship_updated events emitted across lifecycle
    const shipStatuses = h.events
      .filter((e) => e.type === 'ship_updated')
      .map((e) => e.status);
    expect(shipStatuses).toEqual([
      'pushing',
      'ci_running',
      'merging',
      'releasing',
      'completed',
    ]);
  });

  it('triggers ci_fix turn on failure (local-fast first, heavy escalation on repeat failure) and recovers to green -> merge', async () => {
    const h = await createTestHarness();

    h.githubMock.getCheckRunsRollup
      .mockResolvedValueOnce({
        rollup: 'failure',
        checks: [
          {
            name: 'unit-tests',
            status: 'completed',
            conclusion: 'failure',
            detailsUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/1/job/901',
            jobId: 901,
          },
        ],
      })
      .mockResolvedValueOnce({
        rollup: 'failure',
        checks: [
          {
            name: 'unit-tests',
            status: 'completed',
            conclusion: 'failure',
            detailsUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/2/job/902',
            jobId: 902,
          },
        ],
      })
      .mockResolvedValueOnce({
        rollup: 'success',
        checks: [
          {
            name: 'unit-tests',
            status: 'completed',
            conclusion: 'success',
            detailsUrl: null,
          },
        ],
      });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'auto_merge',
      maxCiFixAttempts: 3,
    });

    // Tick 1: CI fails -> attempt 1 dispatches ci_fix turn on medium tier (chat default)
    const fixing1 = await h.shipRunner.tickRun(started);
    expect(fixing1.status).toBe('ci_fixing');
    expect(fixing1.ciFixAttempts).toBe(1);
    expect(h.githubMock.getFailedJobLogs).toHaveBeenCalledTimes(1);

    await h.orchestrator.waitForSessionIdle(h.sessionId);
    expect(h.dispatchedTurns).toHaveLength(1);
    expect(h.dispatchedTurns[0]?.phase).toBe('ci_fix');
    expect(h.dispatchedTurns[0]?.tier).toBe('medium');
    expect(h.dispatchedTurns[0]?.accountId).toBe('spence-qwen');
    expect(h.dispatchedTurns[0]?.prompt).toContain('Expected 2 to be 3');

    // Tick 2: Fix turn finished -> commits & pushes fix and returns to ci_running
    const rewatching1 = await h.shipRunner.tickRun(fixing1);
    expect(rewatching1.status).toBe('ci_running');
    expect(rewatching1.ciStatus).toBe('pending');
    expect(h.shipActions.at(-1)?.action).toBe('push');
    expect(h.shipActions.at(-1)?.githubPat).toBe('ghp_test_repo_pat');

    // Tick 3: CI fails a second time -> attempt 2 stays on configured tier (no silent auto-escalation)
    const fixing2 = await h.shipRunner.tickRun(rewatching1);
    expect(fixing2.status).toBe('ci_fixing');
    expect(fixing2.ciFixAttempts).toBe(2);

    await h.orchestrator.waitForSessionIdle(h.sessionId);
    expect(h.dispatchedTurns).toHaveLength(2);
    expect(h.dispatchedTurns[1]?.phase).toBe('ci_fix');
    expect(h.dispatchedTurns[1]?.tier).toBe('medium');
    expect(h.dispatchedTurns[1]?.accountId).toBe('spence-qwen');

    // Tick 4: Push attempt 2 fix -> ci_running
    const rewatching2 = await h.shipRunner.tickRun(fixing2);
    expect(rewatching2.status).toBe('ci_running');

    // Tick 5: CI green -> merging
    const merging = await h.shipRunner.tickRun(rewatching2);
    expect(merging.status).toBe('merging');

    // Tick 6: Merge succeeds -> completed
    const completed = await h.shipRunner.tickRun(merging);
    expect(completed.status).toBe('completed');
    expect(completed.mergedAt).not.toBeNull();
    expect(h.pushSendFn).toHaveBeenCalledTimes(1);
  });

  it('detects merge conflicts during ci_running when GitHub withholds checks and switches Plan sessions to autopilot', async () => {
    const h = await createTestHarness();
    await h.sessionStore.update(h.sessionId, { mode: 'grill_me', phase: 'grill_me' });

    h.githubMock.getPullRequestStatus
      .mockResolvedValueOnce({
        state: 'open',
        merged: false,
        mergeable: false,
        mergeableState: 'dirty',
        headSha: 'head-sha-dirty',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      })
      .mockResolvedValue({
        state: 'open',
        merged: false,
        mergeable: true,
        mergeableState: 'clean',
        headSha: 'head-sha-clean',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      });

    h.githubMock.getCheckRunsRollup.mockResolvedValue({
      rollup: 'pending',
      checks: [],
    });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'auto_merge',
      maxCiFixAttempts: 3,
    });
    expect(started.status).toBe('ci_running');

    // Even with 0 checks (pending), dirty/conflicting PR triggers conflict resolution immediately
    const resolving = await h.shipRunner.tickRun(started);
    expect(resolving.status).toBe('ci_fixing');
    expect(resolving.ciFixAttempts).toBe(1);

    await h.orchestrator.waitForSessionIdle(h.sessionId);
    expect(h.dispatchedTurns).toHaveLength(1);
    expect(h.dispatchedTurns[0]?.mode).toBe('autopilot');
    expect(h.dispatchedTurns[0]?.phase).toBe('ci_fix');
    expect(h.dispatchedTurns[0]?.prompt).toContain('git merge origin/main');

    // After push, CI runs and passes -> merges cleanly
    h.githubMock.getCheckRunsRollup.mockResolvedValueOnce({
      rollup: 'success',
      checks: [
        {
          name: 'ci / test',
          status: 'completed',
          conclusion: 'success',
          detailsUrl: null,
        },
      ],
    });

    const rewatching = await h.shipRunner.tickRun(resolving);
    expect(rewatching.status).toBe('ci_running');

    const merging = await h.shipRunner.tickRun(rewatching);
    expect(merging.status).toBe('merging');

    const completed = await h.shipRunner.tickRun(merging);
    expect(completed.status).toBe('completed');
  });

  it('retries cleanly on HTTP 405 checks_in_progress during merge', async () => {
    const h = await createTestHarness();

    h.githubMock.mergePullRequest
      .mockResolvedValueOnce({
        outcome: 'checks_in_progress',
        status: 405,
        message: 'Required status checks are in progress',
      })
      .mockResolvedValueOnce({
        outcome: 'merged',
        sha: 'merge-sha-after-retry',
        message: 'Merged',
      });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    const merging = await h.shipRunner.tickRun(started);
    expect(merging.status).toBe('merging');

    // First merge attempt hits 405 checks_in_progress -> stays in 'merging' without failing!
    const stillMerging = await h.shipRunner.tickRun(merging);
    expect(stillMerging.status).toBe('merging');
    expect(stillMerging.lastError).toBeNull();

    // Second merge attempt succeeds!
    const completed = await h.shipRunner.tickRun(stillMerging);
    expect(completed.status).toBe('completed');
    expect(h.githubMock.mergePullRequest).toHaveBeenCalledTimes(2);
  });

  it('dispatches a conflict-resolution turn on merge_conflict, pushes, re-watches CI, and merges', async () => {
    const h = await createTestHarness();

    h.githubMock.mergePullRequest
      .mockResolvedValueOnce({
        outcome: 'merge_conflict',
        status: 405,
        message: 'Pull Request is not mergeable',
      })
      .mockResolvedValueOnce({
        outcome: 'merged',
        sha: 'merge-sha-clean',
        message: 'Merged cleanly after rebase/merge',
      });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'auto_merge',
      maxCiFixAttempts: 3,
    });
    const merging = await h.shipRunner.tickRun(started);
    expect(merging.status).toBe('merging');

    // Conflict detected -> dispatches conflict-resolution turn in ci_fixing
    const resolving = await h.shipRunner.tickRun(merging);
    expect(resolving.status).toBe('ci_fixing');
    expect(resolving.ciFixAttempts).toBe(1);

    await h.orchestrator.waitForSessionIdle(h.sessionId);
    expect(h.dispatchedTurns).toHaveLength(1);
    expect(h.dispatchedTurns[0]?.prompt).toContain('merge conflict');
    expect(h.dispatchedTurns[0]?.prompt).toContain('origin/main');

    // Push resolved conflict -> re-watches CI -> merges -> completes
    const rewatching = await h.shipRunner.tickRun(resolving);
    expect(rewatching.status).toBe('ci_running');

    const mergingAgain = await h.shipRunner.tickRun(rewatching);
    expect(mergingAgain.status).toBe('merging');

    const completed = await h.shipRunner.tickRun(mergingAgain);
    expect(completed.status).toBe('completed');
  });

  it('fails the ship run and sends Web Push when max CI fix retries are exhausted', async () => {
    const h = await createTestHarness();

    h.githubMock.getCheckRunsRollup.mockResolvedValue({
      rollup: 'failure',
      checks: [
        {
          name: 'build',
          status: 'completed',
          conclusion: 'failure',
          detailsUrl: null,
          jobId: 777,
        },
      ],
    });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'auto_merge',
      maxCiFixAttempts: 1,
    });

    // Attempt 1
    const fixing = await h.shipRunner.tickRun(started);
    expect(fixing.status).toBe('ci_fixing');
    expect(fixing.ciFixAttempts).toBe(1);
    await h.orchestrator.waitForSessionIdle(h.sessionId);

    const rewatching = await h.shipRunner.tickRun(fixing);
    expect(rewatching.status).toBe('ci_running');

    // Still failing after 1/1 attempts -> fails run + sends Web Push
    const failed = await h.shipRunner.tickRun(rewatching);
    expect(failed.status).toBe('failed');
    expect(failed.ciStatus).toBe('failing');
    expect(failed.lastError).toContain('exhausting 1 automated fix attempt');

    const session = await h.sessionStore.getById(h.sessionId);
    expect(session?.status).toBe('error');
    expect(h.pushSendFn).toHaveBeenCalledTimes(1);
  });

  it('cancels an active ship run cleanly and ignores subsequent ticks', async () => {
    const h = await createTestHarness();

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' });
    expect(started.status).toBe('ci_running');

    // Starting a second run while active throws 409 conflict
    await expect(h.shipRunner.startShip(h.sessionId)).rejects.toBeInstanceOf(
      ShipRunAlreadyActiveError,
    );

    const cancelled = await h.shipRunner.cancelShip(h.sessionId);
    expect(cancelled.status).toBe('cancelled');

    const session = await h.sessionStore.getById(h.sessionId);
    expect(session?.status).toBe('idle');

    // Tick after cancel is a no-op
    const afterTick = await h.shipRunner.tickRun(cancelled);
    expect(afterTick.status).toBe('cancelled');
    expect(h.githubMock.getPullRequestStatus).not.toHaveBeenCalled();

    const lastShipEvent = h.events.filter((e) => e.type === 'ship_updated').at(-1);
    expect(lastShipEvent?.status).toBe('cancelled');
  });

  it('completes pr_only mode once CI passes without merging', async () => {
    const h = await createTestHarness();

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' });
    const completed = await h.shipRunner.tickRun(started);
    expect(completed.status).toBe('completed');
    expect(completed.ciStatus).toBe('passing');
    expect(h.githubMock.mergePullRequest).not.toHaveBeenCalled();

    const messages = await h.sessionStore.listMessages(h.sessionId);
    expect(messages.at(-1)?.content).toContain('PR ready');
    expect(h.pushSendFn).toHaveBeenCalledTimes(1);
  });

  it('falls back to GitHub REST API createGitHubRelease when runner returns releaseUrl: null', async () => {
    const h = await createTestHarness();
    h.shipActionMock.mockImplementation(async (input) => {
      h.shipActions.push(input);
      if (input.action === 'push') {
        return {
          type: 'command_result',
          requestId: 'cmd-push',
          sessionId: input.sessionId,
          command: 'ship:push',
          exitCode: 0,
          stdout: JSON.stringify({ committed: true, pushed: true, headCommit: 'aaa', branchName: input.branchName }),
          stderr: '',
          durationMs: 10,
        };
      }
      if (input.action === 'create_pr') {
        return {
          type: 'command_result',
          requestId: 'cmd-pr',
          sessionId: input.sessionId,
          command: 'ship:create_pr',
          exitCode: 0,
          stdout: JSON.stringify({
            prNumber: 42,
            prUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
            branchName: input.branchName,
            existing: false,
          }),
          stderr: '',
          durationMs: 10,
        };
      }
      return {
        type: 'command_result',
        requestId: 'cmd-rel',
        sessionId: input.sessionId,
        command: 'ship:create_release',
        exitCode: 0,
        stdout: JSON.stringify({
          releaseTag: 'v1.2.4',
          releaseUrl: null,
          targetCommitish: 'bbb2222',
          previousTag: 'v1.2.3',
          ghReleaseCreated: false,
        }),
        stderr: '',
        durationMs: 10,
      };
    });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'merge_and_release',
      releaseBump: 'patch',
    });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    expect(releasing.status).toBe('releasing');

    const completed = await h.shipRunner.tickRun(releasing);
    expect(completed.status).toBe('completed');
    expect(completed.releaseTag).toBe('v1.2.4');
    expect(completed.releaseUrl).toBe('https://github.com/ckingdon/agent-mesh/releases/tag/v1.2.4');
    expect(h.githubMock.createGitHubRelease).toHaveBeenCalledWith(
      'ckingdon',
      'agent-mesh',
      'v1.2.4',
      'bbb2222',
    );
  });

  it('exposes POST /ship, GET /ship, and POST /ship/cancel Fastify routes cleanly', async () => {
    const h = await createTestHarness();
    const app = Fastify({ logger: false });
    registerShipRoutes(app, { shipRunner: h.shipRunner, shipStore: h.shipStore });

    const startRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${h.sessionId}/ship`,
      payload: { mode: 'auto_merge', maxCiFixAttempts: 2 },
    });
    expect(startRes.statusCode).toBe(201);
    expect(startRes.json().shipRun.status).toBe('ci_running');
    expect(startRes.json().shipRun.prNumber).toBe(42);

    // Duplicate start while active -> 409
    const dupRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${h.sessionId}/ship`,
      payload: { mode: 'auto_merge' },
    });
    expect(dupRes.statusCode).toBe(409);

    // GET current ship status
    const getRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${h.sessionId}/ship`,
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().shipRun.id).toBe(startRes.json().shipRun.id);
    expect(getRes.json().runs).toHaveLength(1);

    // Cancel active ship run
    const cancelRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${h.sessionId}/ship/cancel`,
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().shipRun.status).toBe('cancelled');

    // Unknown session -> 404
    const notFoundRes = await app.inject({
      method: 'POST',
      url: '/api/sessions/does-not-exist/ship',
      payload: {},
    });
    expect(notFoundRes.statusCode).toBe(404);

    await app.close();
  });

  it('rejects shipping an already-merged branch until a follow-up patch branch is prepared', async () => {
    const h = await createTestHarness();
    h.githubMock.getPullRequestStatus.mockResolvedValue({
      number: 42,
      url: 'https://github.com/ckingdon/agent-mesh/pull/42',
      state: 'closed',
      merged: true,
      mergeable: true,
      mergeableState: 'clean',
      headSha: 'abc1234',
      headBranch: 'agentmesh/ship-1',
    });

    const first = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    const done = await h.shipRunner.tickRun(first);
    expect(done.status).toBe('completed');
    expect(done.mergedAt).toBeTruthy();

    await expect(
      h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' }),
    ).rejects.toThrow(/already merged/i);

    // After rolling over session.branchName to a fresh patch branch, shipping works again
    await h.sessionStore.update(h.sessionId, { branchName: 'agentmesh/ship-1-patch-1' });
    h.githubMock.getPullRequestStatus.mockResolvedValue({
      number: 43,
      url: 'https://github.com/ckingdon/agent-mesh/pull/43',
      state: 'open',
      merged: false,
      mergeable: true,
      mergeableState: 'clean',
      headSha: 'def5678',
      headBranch: 'agentmesh/ship-1-patch-1',
    });
    const second = await h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' });
    expect(second.branchName).toBe('agentmesh/ship-1-patch-1');
  });

  it('threads project requiredLabels and useWorktrees into requestShipAction', async () => {
    const h = await createTestHarness();
    const project = await h.projectStore.create({
      name: 'Godot Ship Project',
      requiredLabels: ['godot', 'windows'],
      useWorktrees: false,
      repoIds: [h.repoId],
    });
    await h.sessionStore.update(h.sessionId, { projectId: project.id });

    await h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' });
    expect(h.shipActions).toHaveLength(2);
    expect(h.shipActions[0]).toMatchObject({
      action: 'push',
      requiredLabels: ['godot', 'windows'],
      useWorktrees: false,
    });
    expect(h.shipActions[1]).toMatchObject({
      action: 'create_pr',
      requiredLabels: ['godot', 'windows'],
      useWorktrees: false,
    });
  });

  it('merges session requiredLabels with project labels into ship actions', async () => {
    const h = await createTestHarness();
    const project = await h.projectStore.create({
      name: 'Ship Labels Project',
      requiredLabels: ['godot'],
      repoIds: [h.repoId],
    });
    await h.sessionStore.update(h.sessionId, {
      projectId: project.id,
      requiredLabels: ['windows'],
    });

    await h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' });
    expect(h.shipActions.length).toBeGreaterThan(0);
    for (const action of h.shipActions) {
      expect(action).toMatchObject({ requiredLabels: ['godot', 'windows'] });
    }
  });

  it('creates a draft GitHub Release via REST fallback when immutable releases are enabled', async () => {
    const h = await createTestHarness();
    (h.githubMock as Record<string, unknown>).areImmutableReleasesEnabled = vi.fn(async () => true);
    h.shipActionMock.mockImplementation(async (input) => {
      h.shipActions.push(input);
      if (input.action === 'push') {
        return {
          type: 'command_result',
          requestId: 'cmd-push',
          sessionId: input.sessionId,
          command: 'ship:push',
          exitCode: 0,
          stdout: JSON.stringify({ committed: true, pushed: true, headCommit: 'aaa', branchName: input.branchName }),
          stderr: '',
          durationMs: 10,
        };
      }
      if (input.action === 'create_pr') {
        return {
          type: 'command_result',
          requestId: 'cmd-pr',
          sessionId: input.sessionId,
          command: 'ship:create_pr',
          exitCode: 0,
          stdout: JSON.stringify({
            prNumber: 42,
            prUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
            branchName: input.branchName,
            existing: false,
          }),
          stderr: '',
          durationMs: 10,
        };
      }
      return {
        type: 'command_result',
        requestId: 'cmd-rel',
        sessionId: input.sessionId,
        command: 'ship:create_release',
        exitCode: 0,
        stdout: JSON.stringify({
          releaseTag: 'v1.2.4',
          releaseUrl: null,
          targetCommitish: 'bbb2222',
          previousTag: 'v1.2.3',
          ghReleaseCreated: false,
        }),
        stderr: '',
        durationMs: 10,
      };
    });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'merge_and_release',
      releaseBump: 'patch',
    });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    const completed = await h.shipRunner.tickRun(releasing);

    expect(completed.status).toBe('completed');
    expect(h.githubMock.createGitHubRelease).toHaveBeenCalledWith(
      'ckingdon',
      'agent-mesh',
      'v1.2.4',
      'bbb2222',
      undefined,
      { draft: true },
    );
  });

  it('ignores tickAll() while startShip() is awaiting push/create_pr RPCs', async () => {
    const h = await createTestHarness();
    let resolvePush!: () => void;
    const pushStarted = new Promise<void>((resolve) => {
      h.shipActionMock.mockImplementationOnce(async (input) => {
        h.shipActions.push(input);
        resolve();
        await new Promise<void>((done) => {
          resolvePush = done;
        });
        return {
          type: 'command_result',
          requestId: 'cmd-push',
          sessionId: input.sessionId,
          command: 'ship:push',
          exitCode: 0,
          stdout: JSON.stringify({
            committed: true,
            pushed: true,
            headCommit: 'aaa1111',
            branchName: input.branchName,
          }),
          stderr: '',
          durationMs: 20,
        };
      });
    });

    const startPromise = h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' });
    await pushStarted;

    // Poll ticks while startShip() is still awaiting push must be a no-op
    await h.shipRunner.tickAll();
    expect(h.shipActions).toHaveLength(1);

    resolvePush();
    const started = await startPromise;
    expect(started.status).toBe('ci_running');
    expect(started.prNumber).toBe(42);
    expect(h.shipActions.map((a) => a.action)).toEqual(['push', 'create_pr']);
  });

  it('rejects concurrent startShip() calls for the same session with ShipRunAlreadyActiveError', async () => {
    const h = await createTestHarness();
    let resolvePush!: () => void;
    const pushStarted = new Promise<void>((resolve) => {
      h.shipActionMock.mockImplementationOnce(async (input) => {
        h.shipActions.push(input);
        resolve();
        await new Promise<void>((done) => {
          resolvePush = done;
        });
        return {
          type: 'command_result',
          requestId: 'cmd-push',
          sessionId: input.sessionId,
          command: 'ship:push',
          exitCode: 0,
          stdout: JSON.stringify({
            committed: true,
            pushed: true,
            headCommit: 'aaa1111',
            branchName: input.branchName,
          }),
          stderr: '',
          durationMs: 20,
        };
      });
    });

    const firstPromise = h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' });
    await pushStarted;

    await expect(
      h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' }),
    ).rejects.toBeInstanceOf(ShipRunAlreadyActiveError);

    resolvePush();
    const first = await firstPromise;
    expect(first.status).toBe('ci_running');
    expect(await h.shipStore.listBySession(h.sessionId)).toHaveLength(1);
  });
});
