import { randomBytes } from 'node:crypto';
import type { RunnerTurnEvent } from '@agentmesh/shared';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import webpush from 'web-push';
import { ZodError } from 'zod';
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
  CommitWorkflowJobsLookup,
  CreatePullRequestReviewResult,
  GitHubClient,
  GitHubReleaseResult,
  MergePullRequestResult,
  PullRequestReviewEvent,
  PullRequestStatus,
  UpdatePullRequestBranchResult,
} from './github-client.js';
import {
  createShipRunner,
  parsePrReviewVerdict,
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
    updatePullRequestBranch: ReturnType<
      typeof vi.fn<
        (
          owner: string,
          repo: string,
          prNumber: number,
          expectedHeadSha?: string,
        ) => Promise<UpdatePullRequestBranchResult>
      >
    >;
    deleteBranch: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
    createGitHubRelease: ReturnType<typeof vi.fn<() => Promise<GitHubReleaseResult>>>;
    getReleaseByTag: ReturnType<typeof vi.fn<() => Promise<GitHubReleaseResult | null>>>;
    deleteGitHubRelease: ReturnType<typeof vi.fn<(owner: string, repo: string, releaseId: number) => Promise<void>>>;
    rerunFailedWorkflowJobs: ReturnType<typeof vi.fn<(owner: string, repo: string, runId: number) => Promise<void>>>;
    getCommitWorkflowJobs: ReturnType<typeof vi.fn<() => Promise<CommitWorkflowJobsLookup>>>;
    getReleaseWorkflowStatus: ReturnType<typeof vi.fn>;
    createPullRequestReview: ReturnType<
      typeof vi.fn<
        (
          owner: string,
          repo: string,
          prNumber: number,
          options: { body: string; event?: PullRequestReviewEvent },
        ) => Promise<CreatePullRequestReviewResult>
      >
    >;
  };
  repoId: string;
  sessionId: string;
  shipRunner: ReturnType<typeof createShipRunner>;
  events: RunnerTurnEvent[];
}

async function createTestHarness(options?: {
  turnStatus?: 'completed' | 'failed';
  now?: () => Date;
  releaseWorkflowDiscoveryGraceMs?: number;
  releaseLookupRetryDelayMs?: number;
  maxBranchUpdateAttempts?: number;
  maxMergeDeferralMs?: number;
  maxCiFixAttempts?: number;
  maxReviewFixAttempts?: number;
  branchUpdatePropagationGraceMs?: number;
  onPrMerged?: (session: { id: string }, run: { id: string; mergedAt: string | null }) => Promise<void> | void;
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
            releaseUrl: null,
            targetCommitish: 'bbb2222',
            previousTag: 'v1.2.3',
            ghReleaseCreated: false,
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

  // Baseline CI/merge flow tests run with the attached PR review stage disabled;
  // the dedicated PR review tests re-enable it per session.
  await sessionStore.update(session.id, { shipPolicy: { enablePrReview: false } });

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
    updatePullRequestBranch: vi.fn(
      async (): Promise<UpdatePullRequestBranchResult> => ({
        outcome: 'updated',
        message: 'Updating pull request branch.',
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
    getReleaseByTag: vi.fn(
      async (): Promise<GitHubReleaseResult | null> => ({
        id: 500,
        tagName: 'v1.2.4',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/releases/tag/v1.2.4',
        name: 'v1.2.4',
        draft: false,
        prerelease: false,
      }),
    ),
    deleteGitHubRelease: vi.fn(async (): Promise<void> => undefined),
    rerunFailedWorkflowJobs: vi.fn(async (): Promise<void> => undefined),
    getCommitWorkflowJobs: vi.fn(
      async (): Promise<CommitWorkflowJobsLookup> => ({
        byJobId: new Map(),
        byName: new Map(),
      }),
    ),
    getReleaseWorkflowStatus: vi.fn(async () => ({ status: 'success', runs: [] })),
    createPullRequestReview: vi.fn(async (): Promise<CreatePullRequestReviewResult> => ({
      event: 'COMMENT',
      downgraded: false,
      reviewId: 900,
      htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42#pullrequestreview-900',
      state: 'commented',
    })),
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
    ...(options?.now ? { now: options.now } : {}),
    ...(options?.releaseWorkflowDiscoveryGraceMs !== undefined
      ? { releaseWorkflowDiscoveryGraceMs: options.releaseWorkflowDiscoveryGraceMs }
      : {}),
    ...(options?.maxBranchUpdateAttempts !== undefined
      ? { maxBranchUpdateAttempts: options.maxBranchUpdateAttempts }
      : {}),
    ...(options?.maxMergeDeferralMs !== undefined
      ? { maxMergeDeferralMs: options.maxMergeDeferralMs }
      : {}),
    ...(options?.maxCiFixAttempts !== undefined
      ? { maxCiFixAttempts: options.maxCiFixAttempts }
      : {}),
    ...(options?.maxReviewFixAttempts !== undefined
      ? { maxReviewFixAttempts: options.maxReviewFixAttempts }
      : {}),
    ...(options?.branchUpdatePropagationGraceMs !== undefined
      ? { branchUpdatePropagationGraceMs: options.branchUpdatePropagationGraceMs }
      : {}),
    ...(options?.onPrMerged ? { onPrMerged: options.onPrMerged } : {}),
    releaseLookupRetryDelayMs: options?.releaseLookupRetryDelayMs ?? 0,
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

describe('parsePrReviewVerdict', () => {
  it('parses a structured verdict block and keeps the markdown body', () => {
    const verdict = parsePrReviewVerdict(
      [
        '```json',
        '{"verdict":"approve","summary":"Looks solid","blockingIssues":[],"nonBlockingNotes":["nit: rename helper"]}',
        '```',
        '## Review',
        'All good, with file:line citations.',
      ].join('\n'),
    );
    expect(verdict.parsed).toBe(true);
    expect(verdict.verdict).toBe('approve');
    expect(verdict.summary).toBe('Looks solid');
    expect(verdict.blockingIssues).toEqual([]);
    expect(verdict.nonBlockingNotes).toEqual(['nit: rename helper']);
    expect(verdict.body).toContain('## Review');
    expect(verdict.body).not.toContain('```json');
  });

  it('treats reported blocking issues as authoritative over an approve verdict', () => {
    const verdict = parsePrReviewVerdict(
      '```json\n{"verdict":"approve","summary":"ok","blockingIssues":["off-by-one in merge loop"]}\n```',
    );
    expect(verdict.verdict).toBe('request_changes');
    expect(verdict.blockingIssues).toEqual(['off-by-one in merge loop']);
  });

  it('degrades unstructured reviewer output to a non-blocking comment', () => {
    const verdict = parsePrReviewVerdict('LGTM overall, ship it.');
    expect(verdict.parsed).toBe(false);
    expect(verdict.verdict).toBe('comment');
    expect(verdict.summary).toContain('LGTM');
    expect(verdict.body).toContain('LGTM');
  });

  it('handles empty reviewer output without throwing', () => {
    const verdict = parsePrReviewVerdict(null);
    expect(verdict.parsed).toBe(false);
    expect(verdict.verdict).toBe('comment');
    expect(verdict.summary).toBe('No summary provided.');
  });
});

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

  it('extracts earlier vitest FAIL blocks from large job logs within maxBytes', async () => {
    const earlyFailure = [
      '⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯',
      ' FAIL  src/ws/runner-daemon.test.ts > keeps healthy non-authority runners passive',
      'Error: ENOTEMPTY: directory not empty, rmdir .test-tmp-daemon',
      '⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯',
    ].join('\n');
    const trailingPass = Array.from({ length: 400 }, (_, i) => ` ✓ src/other-${i}.test.ts (1 test) 5ms`).join('\n');
    const bigLog = `start\n${earlyFailure}\n${trailingPass}\nTAIL_SUMMARY_LINE`;

    const fetchMock = vi.fn(async () => new Response(bigLog, { status: 200 }));
    const client = createGitHubClient({
      pat: 'ghp_test',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const logs = await client.getFailedJobLogs('o', 'r', 777, 4096);
    expect(Buffer.byteLength(logs, 'utf8')).toBeLessThanOrEqual(4096);
    expect(logs).toContain('extracted failure excerpts');
    expect(logs).toContain('FAIL  src/ws/runner-daemon.test.ts');
    expect(logs).toContain('ENOTEMPTY: directory not empty');
    expect(logs).toContain('TAIL_SUMMARY_LINE');
  });

  it('downgrades self-review APPROVE/REQUEST_CHANGES to COMMENT on HTTP 422', async () => {
    const seenEvents: Array<string | undefined> = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/pulls/42/reviews') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { event?: string };
        seenEvents.push(body.event);
        if (body.event !== 'COMMENT') {
          return new Response(
            JSON.stringify({ message: 'Review can not be approved on your own pull request' }),
            { status: 422 },
          );
        }
        return new Response(
          JSON.stringify({
            id: 77,
            html_url: 'https://github.com/o/r/pull/42#pullrequestreview-77',
            state: 'commented',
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

    const result = await client.createPullRequestReview('o', 'r', 42, {
      body: 'Looks good',
      event: 'APPROVE',
    });
    expect(result.downgraded).toBe(true);
    expect(result.event).toBe('COMMENT');
    expect(result.reviewId).toBe(77);
    expect(result.htmlUrl).toBe('https://github.com/o/r/pull/42#pullrequestreview-77');
    expect(seenEvents).toEqual(['APPROVE', 'COMMENT']);
  });

  it('fetches workflow run jobs/steps, enriches commit jobs, falls back to headSha for release runs, and handles 404 on getReleaseByTag', async () => {
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/actions/runs?branch=v3.19.0')) {
        return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
      }
      if (url.includes('/actions/runs?head_sha=rel-sha-1&event=push')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [
              {
                id: 901,
                name: 'Release',
                status: 'in_progress',
                conclusion: null,
                html_url: 'https://github.com/o/r/actions/runs/901',
                head_branch: 'v3.19.0',
                created_at: '2026-12-11T03:00:00.000Z',
                updated_at: '2026-12-11T03:01:00.000Z',
              },
              {
                id: 902,
                name: 'CI',
                status: 'completed',
                conclusion: 'success',
                html_url: 'https://github.com/o/r/actions/runs/902',
                head_branch: 'main',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/actions/runs?head_sha=pr-sha-1')) {
        return new Response(
          JSON.stringify({
            workflow_runs: [{ id: 801, name: 'CI' }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/actions/runs/901/jobs')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: 7001,
                name: 'publish-containers-and-helm',
                status: 'in_progress',
                conclusion: null,
                html_url: 'https://github.com/o/r/actions/runs/901/job/7001',
                started_at: '2026-12-11T03:00:05.000Z',
                steps: [
                  { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
                  { number: 2, name: 'Build & Push Server Image', status: 'in_progress', conclusion: null },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/actions/runs/801/jobs')) {
        return new Response(
          JSON.stringify({
            jobs: [
              {
                id: 6001,
                name: 'Typecheck, Build & Test',
                status: 'completed',
                conclusion: 'success',
                html_url: 'https://github.com/o/r/actions/runs/801/job/6001',
                steps: [{ number: 1, name: 'Run tests', status: 'completed', conclusion: 'success' }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/releases/tags/v3.19.0')) {
        return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
      }
      if (url.endsWith('/releases/tags/v3.19.1')) {
        return new Response(
          JSON.stringify({
            id: 44,
            tag_name: 'v3.19.1',
            html_url: 'https://github.com/o/r/releases/tag/v3.19.1',
            name: 'v3.19.1',
            draft: false,
            prerelease: false,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ message: 'Unexpected URL' }), { status: 404 });
    });

    const client = createGitHubClient({
      pat: 'ghp_unit_test_pat',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const commitJobs = await client.getCommitWorkflowJobs('o', 'r', 'pr-sha-1');
    expect(commitJobs.byJobId.get(6001)?.workflowName).toBe('CI');
    expect(commitJobs.byJobId.get(6001)?.steps[0]?.name).toBe('Run tests');

    const wfStatus = await client.getReleaseWorkflowStatus('o', 'r', 'v3.19.0', {
      headSha: 'rel-sha-1',
      includeJobs: true,
    });
    expect(wfStatus.status).toBe('pending');
    expect(wfStatus.runs).toHaveLength(1);
    expect(wfStatus.runs[0]?.id).toBe(901);
    expect(wfStatus.runs[0]?.jobs?.[0]?.steps[1]?.name).toBe('Build & Push Server Image');

    expect(await client.getReleaseByTag('o', 'r', 'v3.19.0')).toBeNull();
    expect(await client.getReleaseByTag('o', 'r', 'v3.19.1')).toMatchObject({
      tagName: 'v3.19.1',
      htmlUrl: 'https://github.com/o/r/releases/tag/v3.19.1',
      draft: false,
    });
  });

  it('filters historical failed release workflow runs by headSha and since timestamp', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          workflow_runs: [
            {
              id: 100,
              name: 'release',
              status: 'completed',
              conclusion: 'failure',
              head_branch: 'v1.8.2',
              head_sha: 'old-sha',
              created_at: '2026-12-17T10:00:00.000Z',
              updated_at: '2026-12-17T10:02:00.000Z',
            },
            {
              id: 101,
              name: 'release',
              status: 'completed',
              conclusion: 'failure',
              head_branch: 'v1.8.2',
              head_sha: 'new-sha',
              created_at: '2026-12-17T10:05:00.000Z',
              updated_at: '2026-12-17T10:06:00.000Z',
            },
            {
              id: 102,
              name: 'release',
              status: 'in_progress',
              conclusion: null,
              head_branch: 'v1.8.2',
              head_sha: 'new-sha',
              created_at: '2026-12-17T11:00:00.000Z',
              updated_at: '2026-12-17T11:00:05.000Z',
            },
          ],
        }),
        { status: 200 },
      ),
    );

    const client = createGitHubClient({
      pat: 'ghp_test',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    const status = await client.getReleaseWorkflowStatus('o', 'r', 'v1.8.2', {
      headSha: 'new-sha',
      since: '2026-12-17T11:00:00.000Z',
    });

    expect(status.status).toBe('pending');
    expect(status.runs.map((r) => r.id)).toEqual([102]);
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

    // Tick 4: Phase A — Push tag only (remains in 'releasing', posts intermediate chat, no push yet)
    const t4 = await h.shipRunner.tickRun(t3);
    expect(t4.status).toBe('releasing');
    expect(t4.releaseTag).toBe('v1.2.4');
    expect(t4.releaseUrl).toBeNull();
    expect(t4.pipelineDetails?.releaseWorkflowStatus).toBe('discovering');
    expect(h.shipActions.at(-1)?.action).toBe('create_release');
    expect(h.shipActions.at(-1)?.githubPat).toBe('ghp_test_repo_pat');
    expect(h.shipActions.at(-1)?.repoRemoteUrl).toBe(
      'https://github.com/ckingdon/agent-mesh.git',
    );
    expect(h.pushSendFn).not.toHaveBeenCalled();

    const midMessages = await h.sessionStore.listMessages(h.sessionId);
    expect(midMessages.at(-1)?.content).toContain('Watching the release pipeline');

    // Tick 5: Phase B — Release workflow passes & published GH Release is resolved -> completed
    const t5 = await h.shipRunner.tickRun(t4);
    expect(t5.status).toBe('completed');
    expect(t5.releaseTag).toBe('v1.2.4');
    expect(t5.releaseUrl).toBe('https://github.com/ckingdon/agent-mesh/releases/tag/v1.2.4');
    expect(t5.pipelineDetails?.releaseWorkflowStatus).toBe('passing');
    expect(t5.pipelineDetails?.releasePublished).toBe(true);
    expect(h.githubMock.createGitHubRelease).not.toHaveBeenCalled();

    // Chat thread gets release + Helm/deploy follow-up message and Web Push is fired once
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
      'ci_running',
      'merging',
      'releasing',
      'releasing',
      'completed',
    ]);
  });

  it('runs the attached PR review stage after CI passes and advances to merging on a non-blocking verdict', async () => {
    const h = await createTestHarness();
    await h.sessionStore.update(h.sessionId, { shipPolicy: { enablePrReview: true } });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    expect(started.status).toBe('ci_running');

    // CI green -> the attached review stage gates the merge
    const reviewing = await h.shipRunner.tickRun(started);
    expect(reviewing.status).toBe('pr_reviewing');

    // Next tick spawns the read-only reviewer child session
    const dispatched = await h.shipRunner.tickRun(reviewing);
    expect(dispatched.reviewSessionId).toBeTruthy();
    const reviewSession = await h.sessionStore.getById(dispatched.reviewSessionId!);
    expect(reviewSession?.sessionKind).toBe('pr_review');
    expect(reviewSession?.parentSessionId).toBe(h.sessionId);
    expect(reviewSession?.phase).toBe('pr_review');

    await h.orchestrator.waitForSessionIdle(reviewSession!.id);

    // The mock reviewer's final message has no verdict block -> non-blocking comment
    const merging = await h.shipRunner.tickRun(dispatched);
    expect(merging.status).toBe('merging');
    expect(merging.pipelineDetails?.reviewVerdict).toBe('comment');
    expect(merging.pipelineDetails?.reviewedHeadSha).toBe('head-sha-1');
    expect(h.githubMock.createPullRequestReview).toHaveBeenCalledTimes(1);

    // The review is persisted as an artifact + main-thread summary
    const artifact = await h.sessionStore.getArtifact(h.sessionId, 'pr-review');
    expect(artifact?.kind).toBe('pr_review');
    expect(artifact?.content).toContain('Automated PR Review');
    const messages = await h.sessionStore.listMessages(h.sessionId);
    expect(messages.at(-1)?.content).toContain('PR review complete');

    // Merge proceeds normally afterwards
    const completed = await h.shipRunner.tickRun(merging);
    expect(completed.status).toBe('completed');
  });

  it('dispatches review fixes on the main session and re-reviews the pushed head', async () => {
    const h = await createTestHarness();
    await h.sessionStore.update(h.sessionId, {
      shipPolicy: { enablePrReview: true, maxReviewFixAttempts: 2 },
    });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    const reviewing = await h.shipRunner.tickRun(started);
    const dispatched = await h.shipRunner.tickRun(reviewing);
    const reviewSession = await h.sessionStore.getById(dispatched.reviewSessionId!);
    await h.orchestrator.waitForSessionIdle(reviewSession!.id);

    // The reviewer requests changes (the last assistant message wins)
    await h.sessionStore.appendMessage({
      sessionId: reviewSession!.id,
      role: 'assistant',
      content: [
        '```json',
        '{"verdict":"request_changes","summary":"Null guard missing","blockingIssues":["missing null guard in parser"],"nonBlockingNotes":["rename helper"]}',
        '```',
        '## Review',
        'Needs work before merge.',
      ].join('\n'),
    });

    const fixing = await h.shipRunner.tickRun(dispatched);
    expect(fixing.status).toBe('pr_review_fixing');
    expect(fixing.reviewFixAttempts).toBe(1);

    // The ship_updated SSE event carries the incremented reviewFixAttempts
    const fixingEvents = h.events.filter(
      (e): e is Extract<RunnerTurnEvent, { type: 'ship_updated' }> =>
        e.type === 'ship_updated' && e.status === 'pr_review_fixing',
    );
    expect(fixingEvents.at(-1)?.reviewFixAttempts).toBe(1);

    await h.orchestrator.waitForSessionIdle(h.sessionId);
    const fixTurn = h.dispatchedTurns.at(-1);
    expect(fixTurn?.phase).toBe('ship');
    expect(fixTurn?.prompt).toContain('missing null guard in parser');

    // Fix push -> back to CI watching, reviewer detached for a fresh round
    const pushed = await h.shipRunner.tickRun(fixing);
    expect(pushed.status).toBe('ci_running');
    expect(h.shipActions.at(-1)?.action).toBe('push');
    expect(pushed.reviewSessionId).toBeNull();

    // CI green -> fresh review round in a new reviewer session
    const reviewing2 = await h.shipRunner.tickRun(pushed);
    expect(reviewing2.status).toBe('pr_reviewing');
    const dispatched2 = await h.shipRunner.tickRun(reviewing2);
    expect(dispatched2.reviewSessionId).toBeTruthy();
    expect(dispatched2.reviewSessionId).not.toBe(reviewSession!.id);
    const reviewSession2 = await h.sessionStore.getById(dispatched2.reviewSessionId!);
    await h.orchestrator.waitForSessionIdle(reviewSession2!.id);
    await h.sessionStore.appendMessage({
      sessionId: reviewSession2!.id,
      role: 'assistant',
      content:
        '```json\n{"verdict":"approve","summary":"All fixed","blockingIssues":[],"nonBlockingNotes":[]}\n```',
    });

    const merging = await h.shipRunner.tickRun(dispatched2);
    expect(merging.status).toBe('merging');
    expect(merging.pipelineDetails?.reviewVerdict).toBe('approve');
    expect(merging.pipelineDetails?.reviewedHeadSha).toBe('head-sha-1');

    const reviewEvents = h.githubMock.createPullRequestReview.mock.calls.map(
      (call) => call[3]?.event,
    );
    expect(reviewEvents).toEqual(['REQUEST_CHANGES', 'APPROVE']);
  });

  it('fails the run when review keeps requesting changes past maxReviewFixAttempts', async () => {
    const h = await createTestHarness();
    await h.sessionStore.update(h.sessionId, {
      shipPolicy: { enablePrReview: true, maxReviewFixAttempts: 0 },
    });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    const reviewing = await h.shipRunner.tickRun(started);
    const dispatched = await h.shipRunner.tickRun(reviewing);
    const reviewSession = await h.sessionStore.getById(dispatched.reviewSessionId!);
    await h.orchestrator.waitForSessionIdle(reviewSession!.id);
    await h.sessionStore.appendMessage({
      sessionId: reviewSession!.id,
      role: 'assistant',
      content:
        '```json\n{"verdict":"request_changes","summary":"Nope","blockingIssues":["bug one"]}\n```',
    });

    const failed = await h.shipRunner.tickRun(dispatched);
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toContain('exhausting 0 automated fix attempt');
    expect(failed.reviewFixAttempts).toBe(0);
  });

  it('dispatches a targeted review fix on retryShip when head SHA is unchanged, and supports skipPrReview + enablePrReview=false', async () => {
    const h = await createTestHarness();
    await h.sessionStore.update(h.sessionId, {
      shipPolicy: { enablePrReview: true, maxReviewFixAttempts: 1 },
    });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    const reviewing = await h.shipRunner.tickRun(started);
    const dispatched = await h.shipRunner.tickRun(reviewing);
    const reviewSession = await h.sessionStore.getById(dispatched.reviewSessionId!);
    await h.orchestrator.waitForSessionIdle(reviewSession!.id);
    await h.sessionStore.appendMessage({
      sessionId: reviewSession!.id,
      role: 'assistant',
      content:
        '```json\n{"verdict":"request_changes","summary":"Queue bug","blockingIssues":["fix queue merge"]}\n```',
    });

    // Attempt 1 runs and fails turn -> retries fix directly without duplicate GitHub review
    const fixing1 = await h.shipRunner.tickRun(dispatched);
    expect(fixing1.status).toBe('pr_review_fixing');
    expect(fixing1.reviewFixAttempts).toBe(1);
    await h.orchestrator.waitForSessionIdle(h.sessionId);
    await h.sessionStore.update(h.sessionId, { status: 'error' });

    const failedAfterTurnError = await h.shipRunner.tickRun(fixing1);
    expect(failedAfterTurnError.status).toBe('failed');
    expect(h.githubMock.createPullRequestReview).toHaveBeenCalledTimes(1);

    // Retry Ship on unchanged head SHA resets reviewFixAttempts and dispatches fix turn directly (instead of redoing review)
    const retriedFix = await h.shipRunner.retryShip(h.sessionId);
    expect(retriedFix.status).toBe('pr_review_fixing');
    expect(retriedFix.reviewFixAttempts).toBe(1);
    expect(h.dispatchedTurns.at(-1)?.prompt).toContain('fix queue merge');
    await h.orchestrator.waitForSessionIdle(h.sessionId);

    // Skip Review while active pr_review_fixing advances straight to merging/completed!
    const skippedAndMerged = await h.shipRunner.skipPrReview(h.sessionId);
    expect(skippedAndMerged.status).toBe('completed');
    expect(skippedAndMerged.pipelineDetails?.skipPrReview).toBe(true);
  });

  it('honors enablePrReview=false override in POST /api/sessions/:id/ship and /ship/skip-review', async () => {
    const h = await createTestHarness();
    const { registerShipRoutes } = await import('../routes/ship.js');
    const Fastify = (await import('fastify')).default;
    const app = Fastify();
    registerShipRoutes(app, { shipRunner: h.shipRunner, shipStore: h.shipStore });

    // Start ship with explicit enablePrReview: false overriding default true
    const shipRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${h.sessionId}/ship`,
      payload: { mode: 'auto_merge', enablePrReview: false },
    });
    expect(shipRes.statusCode).toBe(201);
    const updatedSession = await h.sessionStore.getById(h.sessionId);
    expect(updatedSession?.shipPolicy?.enablePrReview).toBe(false);

    // Wait for async startShip push/PR completion then cancel to test /ship/skip-review on inactive run
    await vi.waitFor(async () => {
      const latest = await h.shipStore.getLatestBySession(h.sessionId);
      expect(latest?.prNumber).toBe(42);
    });
    await h.sessionStore.update(h.sessionId, { shipPolicy: { enablePrReview: true } });
    const latest = await h.shipStore.getLatestBySession(h.sessionId);
    await h.shipStore.update(latest!.id, {
      status: 'failed',
      ciStatus: 'passing',
      pipelineDetails: {
        prChecks: [],
        releaseWorkflowStatus: 'none',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
        reviewVerdict: 'request_changes',
      },
    });

    const skipRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${h.sessionId}/ship/skip-review`,
      payload: {},
    });
    expect(skipRes.statusCode).toBe(200);
    const skipBody = skipRes.json() as { shipRun: { status: string; pipelineDetails?: { skipPrReview?: boolean } } };
    expect(skipBody.shipRun.pipelineDetails?.skipPrReview).toBe(true);
    expect(['merging', 'completed']).toContain(skipBody.shipRun.status);
    await app.close();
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

  it('creates GitHub Release after release pipeline finishes only when createGithubRelease is explicitly true', async () => {
    const h = await createTestHarness();
    h.githubMock.getReleaseByTag.mockResolvedValue(null);

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'merge_and_release',
      releaseBump: 'patch',
      createGithubRelease: true,
    });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    expect(releasing.status).toBe('releasing');

    // Phase A: pushes tag, stays releasing, does not call createGitHubRelease early
    const watching = await h.shipRunner.tickRun(releasing);
    expect(watching.status).toBe('releasing');
    expect(watching.releaseTag).toBe('v1.2.4');
    expect(h.githubMock.createGitHubRelease).not.toHaveBeenCalled();

    // Phase B: workflow succeeds -> now server creates the GitHub Release
    const completed = await h.shipRunner.tickRun(watching);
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
    expect(startRes.json().shipRun.status).toBe('pushing');

    // Wait briefly for async push/PR creation to transition to ci_running
    for (let i = 0; i < 20; i++) {
      const latest = await h.shipStore.getById(startRes.json().shipRun.id);
      if (latest && latest.status !== 'pushing') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const afterStartRes = await app.inject({
      method: 'GET',
      url: `/api/sessions/${h.sessionId}/ship`,
    });
    expect(afterStartRes.statusCode).toBe(200);
    expect(afterStartRes.json().shipRun.status).toBe('ci_running');
    expect(afterStartRes.json().shipRun.prNumber).toBe(42);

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

  it('threads the session preferredRunner into every requestShipAction', async () => {
    const h = await createTestHarness();
    await h.sessionStore.update(h.sessionId, { preferredRunner: 'runner:chris-desktop' });

    await h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' });
    expect(h.shipActions.length).toBeGreaterThan(0);
    for (const action of h.shipActions) {
      expect(action).toMatchObject({ preferredRunner: 'runner:chris-desktop' });
    }
  });

  it('omits preferredRunner from ship actions when the session target is Auto', async () => {
    const h = await createTestHarness();
    await h.sessionStore.update(h.sessionId, { preferredRunner: null });

    await h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' });
    expect(h.shipActions.length).toBeGreaterThan(0);
    for (const action of h.shipActions) {
      expect(action).not.toHaveProperty('preferredRunner');
    }
  });

  it('creates a draft GitHub Release after pipeline completion when createGithubRelease and draftGithubRelease are enabled', async () => {
    const h = await createTestHarness();
    h.githubMock.getReleaseByTag.mockResolvedValue(null);

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'merge_and_release',
      releaseBump: 'patch',
      createGithubRelease: true,
      draftGithubRelease: true,
    });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    const watching = await h.shipRunner.tickRun(releasing);
    expect(watching.status).toBe('releasing');
    const completed = await h.shipRunner.tickRun(watching);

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

  it('watches release pipeline stages (discovering -> running -> passing) and defers Web Push until completion', async () => {
    let nowMs = Date.parse('2026-12-11T03:00:00.000Z');
    const h = await createTestHarness({
      now: () => new Date(nowMs),
      releaseWorkflowDiscoveryGraceMs: 60_000,
    });

    h.githubMock.getReleaseWorkflowStatus
      .mockResolvedValueOnce({ status: 'none', runs: [] })
      .mockResolvedValueOnce({
        status: 'pending',
        runs: [
          {
            id: 9001,
            name: 'Release',
            status: 'in_progress',
            conclusion: null,
            htmlUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/9001',
            jobs: [
              {
                id: 301,
                name: 'publish-containers-and-helm',
                status: 'in_progress',
                conclusion: null,
                steps: [
                  { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
                  { number: 2, name: 'Build & Push Server Image', status: 'in_progress', conclusion: null },
                ],
              },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({
        status: 'success',
        runs: [
          {
            id: 9001,
            name: 'Release',
            status: 'completed',
            conclusion: 'success',
            htmlUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/9001',
            jobs: [
              {
                id: 301,
                name: 'publish-containers-and-helm',
                status: 'completed',
                conclusion: 'success',
                steps: [
                  { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
                  { number: 2, name: 'Build & Push Server Image', status: 'completed', conclusion: 'success' },
                ],
              },
            ],
          },
        ],
      });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'merge_and_release',
      releaseBump: 'patch',
    });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);

    // Phase A: pushes tag, stays in releasing
    const tagged = await h.shipRunner.tickRun(releasing);
    expect(tagged.status).toBe('releasing');
    expect(tagged.releaseTag).toBe('v1.2.4');
    expect(tagged.pipelineDetails?.releaseWorkflowStatus).toBe('discovering');
    expect(h.pushSendFn).not.toHaveBeenCalled();

    // 10s later, workflow still not visible -> stays discovering
    nowMs += 10_000;
    const stillDiscovering = await h.shipRunner.tickRun(tagged);
    expect(stillDiscovering.status).toBe('releasing');
    expect(stillDiscovering.pipelineDetails?.releaseWorkflowStatus).toBe('discovering');
    expect(h.pushSendFn).not.toHaveBeenCalled();

    // Workflow starts running with jobs/steps -> stays releasing, updates pipelineDetails
    nowMs += 10_000;
    const running = await h.shipRunner.tickRun(stillDiscovering);
    expect(running.status).toBe('releasing');
    expect(running.pipelineDetails?.releaseWorkflowStatus).toBe('running');
    expect(running.pipelineDetails?.releaseWorkflowRuns[0]?.jobs[0]?.steps[1]?.name).toBe(
      'Build & Push Server Image',
    );
    expect(h.pushSendFn).not.toHaveBeenCalled();

    // Workflow completes -> resolves published GH Release, marks completed, sends Web Push
    nowMs += 30_000;
    const completed = await h.shipRunner.tickRun(running);
    expect(completed.status).toBe('completed');
    expect(completed.releaseUrl).toBe('https://github.com/ckingdon/agent-mesh/releases/tag/v1.2.4');
    expect(completed.pipelineDetails?.releaseWorkflowStatus).toBe('passing');
    expect(completed.pipelineDetails?.releasePublished).toBe(true);
    expect(h.pushSendFn).toHaveBeenCalledTimes(1);
  });

  it('marks ship run failed and notifies when release workflow fails', async () => {
    const h = await createTestHarness();
    h.githubMock.getReleaseWorkflowStatus.mockResolvedValueOnce({
      status: 'failure',
      runs: [
        {
          id: 9002,
          name: 'Release',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/9002',
          jobs: [
            {
              id: 302,
              name: 'build-windows-runner',
              status: 'completed',
              conclusion: 'failure',
              steps: [{ number: 1, name: 'Build EXE', status: 'completed', conclusion: 'failure' }],
            },
          ],
        },
      ],
    });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'merge_and_release',
      releaseBump: 'patch',
    });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    const tagged = await h.shipRunner.tickRun(releasing);
    expect(tagged.status).toBe('releasing');

    const failed = await h.shipRunner.tickRun(tagged);
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toContain('Release pipeline failed for v1.2.4');
    expect(failed.lastError).toContain('build-windows-runner');
    expect(failed.pipelineDetails?.releaseWorkflowStatus).toBe('failing');
    expect(h.pushSendFn).toHaveBeenCalledTimes(1);
    const session = await h.sessionStore.getById(h.sessionId);
    expect(session?.status).toBe('error');
  });

  it('completes tag-only repos after discovery grace window without creating a GitHub Release when createGithubRelease is false', async () => {
    let nowMs = Date.parse('2026-12-11T03:00:00.000Z');
    const h = await createTestHarness({
      now: () => new Date(nowMs),
      releaseWorkflowDiscoveryGraceMs: 60_000,
    });
    h.githubMock.getReleaseWorkflowStatus.mockResolvedValue({ status: 'none', runs: [] });
    h.githubMock.getReleaseByTag.mockResolvedValue(null);

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'merge_and_release',
      releaseBump: 'patch',
      createGithubRelease: false,
    });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    const tagged = await h.shipRunner.tickRun(releasing);
    expect(tagged.status).toBe('releasing');

    // Before 60s -> stays discovering
    nowMs += 30_000;
    const stillWaiting = await h.shipRunner.tickRun(tagged);
    expect(stillWaiting.status).toBe('releasing');

    // After 60s -> completes cleanly as tag-only without calling createGitHubRelease
    nowMs += 31_000;
    const completed = await h.shipRunner.tickRun(stillWaiting);
    expect(completed.status).toBe('completed');
    expect(completed.releaseTag).toBe('v1.2.4');
    expect(completed.releaseUrl).toBeNull();
    expect(completed.pipelineDetails?.releaseWorkflowStatus).toBe('none');
    expect(h.githubMock.createGitHubRelease).not.toHaveBeenCalled();
  });

  it('resumes Phase B release watching idempotently across restart without re-running create_release', async () => {
    const h = await createTestHarness();
    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'merge_and_release',
      releaseBump: 'patch',
    });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    const tagged = await h.shipRunner.tickRun(releasing);
    expect(tagged.status).toBe('releasing');
    expect(tagged.releaseTag).toBe('v1.2.4');

    const releaseActionsBefore = h.shipActions.filter((a) => a.action === 'create_release').length;
    expect(releaseActionsBefore).toBe(1);

    // Simulate restart by creating a new ShipRunner sharing the durable store
    const restartedRunner = createShipRunner({
      shipStore: h.shipStore,
      sessionStore: h.sessionStore,
      repoStore: h.repoStore,
      projectStore: h.projectStore,
      runnerDispatcher: {
        listRunners: () => [],
        hasOnlineRunner: () => true,
        dispatchTurn: vi.fn(),
        cancelTurn: vi.fn(),
        requestDiff: vi.fn(),
        requestShipAction: h.shipActionMock,
        requestWorktreeCleanup: vi.fn(),
      },
      sessionOrchestrator: h.orchestrator,
      eventBus: h.eventBus,
      webPushService: h.webPushService,
      releaseLookupRetryDelayMs: 0,
      githubClientFactory: () => h.githubMock as unknown as GitHubClient,
    });

    const completed = await restartedRunner.tickRun(tagged);
    expect(completed.status).toBe('completed');
    const releaseActionsAfter = h.shipActions.filter((a) => a.action === 'create_release').length;
    expect(releaseActionsAfter).toBe(1);
  });

  it('streams PR CI job and step updates in pipelineDetails even while checks are pending', async () => {
    const h = await createTestHarness();
    h.githubMock.getCheckRunsRollup.mockResolvedValue({
      rollup: 'pending',
      checks: [
        {
          name: 'Typecheck, Build & Test',
          status: 'in_progress',
          conclusion: null,
          detailsUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/1/job/101',
          jobId: 101,
        },
      ],
    });
    h.githubMock.getCommitWorkflowJobs
      .mockResolvedValueOnce({
        byJobId: new Map([
          [
            101,
            {
              id: 101,
              name: 'Typecheck, Build & Test',
              workflowName: 'CI',
              status: 'in_progress',
              conclusion: null,
              steps: [{ number: 1, name: 'Checkout', status: 'in_progress', conclusion: null }],
            },
          ],
        ]),
        byName: new Map(),
      })
      .mockResolvedValueOnce({
        byJobId: new Map([
          [
            101,
            {
              id: 101,
              name: 'Typecheck, Build & Test',
              workflowName: 'CI',
              status: 'in_progress',
              conclusion: null,
              steps: [
                { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
                { number: 2, name: 'Run tests', status: 'in_progress', conclusion: null },
              ],
            },
          ],
        ]),
        byName: new Map(),
      });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'pr_only' });
    const t1 = await h.shipRunner.tickRun(started);
    expect(t1.pipelineDetails?.prChecks[0]?.steps).toHaveLength(1);

    const t2 = await h.shipRunner.tickRun(t1);
    expect(t2.pipelineDetails?.prChecks[0]?.steps).toHaveLength(2);
    expect(t2.pipelineDetails?.prChecks[0]?.steps[1]?.name).toBe('Run tests');

    const ciEvents = h.events.filter(
      (e) => e.type === 'ship_updated' && e.status === 'ci_running',
    );
    expect(ciEvents.length).toBeGreaterThanOrEqual(3);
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

  it('returns immediately with status=pushing when asyncDispatch is true and completes PR asynchronously', async () => {
    const h = await createTestHarness();
    let resolvePush!: () => void;
    const pushStarted = new Promise<void>((resolve) => {
      h.shipActionMock.mockImplementationOnce(async (input) => {
        h.shipActions.push(input);
        resolve();
        await new Promise<void>((r) => {
          resolvePush = r;
        });
        return {
          type: 'command_result',
          requestId: 'cmd-push-async',
          sessionId: input.sessionId,
          command: 'ship:push',
          exitCode: 0,
          stdout: JSON.stringify({
            committed: true,
            pushed: true,
            headCommit: 'bbb2222',
            branchName: input.branchName,
          }),
          stderr: '',
          durationMs: 15,
        };
      });
    });

    const created = await h.shipRunner.startShip(h.sessionId, {
      mode: 'pr_only',
      asyncDispatch: true,
    });
    expect(created.status).toBe('pushing');

    await pushStarted;
    resolvePush();

    // Wait briefly for the background push+PR promise to settle
    for (let i = 0; i < 20; i++) {
      const latest = await h.shipStore.getById(created.id);
      if (latest && latest.status !== 'pushing') break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const finalRun = await h.shipStore.getById(created.id);
    expect(finalRun?.status).toBe('ci_running');
    expect(finalRun?.prNumber).toBe(42);
  });

  it('retries a failed ship run after exhausting 3 CI fix attempts, resetting ciFixAttempts and resuming CI watch', async () => {
    const h = await createTestHarness();
    h.githubMock.getCheckRunsRollup.mockResolvedValue({
      rollup: 'failure',
      checks: [
        {
          name: 'test',
          status: 'completed',
          conclusion: 'failure',
          detailsUrl: 'https://github.com/o/r/runs/1',
          jobId: 101,
        },
      ],
    });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'auto_merge',
      maxCiFixAttempts: 3,
    });
    expect(started.status).toBe('ci_running');

    // Exhaust 3 CI fix attempts
    for (let i = 1; i <= 3; i += 1) {
      const fixing = await h.shipRunner.tickRun(started);
      expect(fixing.status).toBe('ci_fixing');
      expect(fixing.ciFixAttempts).toBe(i);
      // Simulate agent turn finishing
      await h.sessionStore.update(h.sessionId, { status: 'idle' });
      const backToCi = await h.shipRunner.tickRun(fixing);
      expect(backToCi.status).toBe('ci_running');
    }

    const failed = await h.shipRunner.tickRun(started);
    expect(failed.status).toBe('failed');
    expect(failed.ciFixAttempts).toBe(3);
    expect(failed.lastError).toContain('exhausting 3 automated fix attempt(s)');

    // Now CI passes and user clicks Continue / Retry Ship
    h.githubMock.getCheckRunsRollup.mockResolvedValue({
      rollup: 'success',
      checks: [
        {
          name: 'test',
          status: 'completed',
          conclusion: 'success',
          detailsUrl: 'https://github.com/o/r/runs/2',
          jobId: 102,
        },
      ],
    });

    const retried = await h.shipRunner.retryShip(h.sessionId);
    expect(retried.id).toBe(failed.id);
    expect(retried.ciFixAttempts).toBe(0);
    expect(retried.lastError).toBeNull();
    expect(retried.status).toBe('merging');
  });

  it('updatePullRequestBranch handles 202 updated, 422/409 conflict, 403 failed, and classifyMergeError detects branch_behind', async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/pulls/42/update-branch') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { expected_head_sha?: string };
        if (body.expected_head_sha === 'sha-ok') {
          return new Response(
            JSON.stringify({ message: 'Updating pull request branch.', url: 'https://api.github.com/repos/o/r/pulls/42' }),
            { status: 202 },
          );
        }
        if (body.expected_head_sha === 'sha-conflict-422') {
          return new Response(
            JSON.stringify({ message: 'There was a merge conflict between base and head' }),
            { status: 422 },
          );
        }
        if (body.expected_head_sha === 'sha-conflict-409') {
          return new Response(
            JSON.stringify({ message: 'Conflict' }),
            { status: 409 },
          );
        }
        return new Response(
          JSON.stringify({ message: 'Resource not accessible by integration' }),
          { status: 403 },
        );
      }
      if (url.endsWith('/pulls/42/merge') && init?.method === 'PUT') {
        return new Response(
          JSON.stringify({ message: 'Head branch is out of date. Review and try the merge again.' }),
          { status: 405 },
        );
      }
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    });

    const client = createGitHubClient({
      pat: 'ghp_unit_test_pat',
      fetchFn: fetchMock as unknown as typeof fetch,
    });

    expect(await client.updatePullRequestBranch('o', 'r', 42, 'sha-ok')).toEqual({
      outcome: 'updated',
      message: 'Updating pull request branch.',
      url: 'https://api.github.com/repos/o/r/pulls/42',
    });
    expect(await client.updatePullRequestBranch('o', 'r', 42, 'sha-conflict-422')).toEqual({
      outcome: 'merge_conflict',
      status: 422,
      message: 'There was a merge conflict between base and head',
    });
    expect(await client.updatePullRequestBranch('o', 'r', 42, 'sha-conflict-409')).toEqual({
      outcome: 'merge_conflict',
      status: 409,
      message: 'Conflict',
    });
    expect(await client.updatePullRequestBranch('o', 'r', 42, 'sha-forbidden')).toEqual({
      outcome: 'failed',
      status: 403,
      message: 'Resource not accessible by integration',
    });

    const behindMerge = await client.mergePullRequest('o', 'r', 42, 'sha-behind');
    expect(behindMerge.outcome).toBe('branch_behind');
  });

  it('updates behind PR branch via updatePullRequestBranch, waits for new headSha, re-watches CI, then merges', async () => {
    let nowMs = Date.parse('2026-12-16T06:00:00.000Z');
    const h = await createTestHarness({
      now: () => new Date(nowMs),
      branchUpdatePropagationGraceMs: 60_000,
    });

    h.githubMock.getPullRequestStatus
      // Tick 1 (ci_running): CI passes -> merging
      .mockResolvedValueOnce({
        state: 'open',
        merged: false,
        mergeable: true,
        mergeableState: 'behind',
        headSha: 'head-sha-1',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      })
      // Tick 2 (merging): PR is behind -> calls updatePullRequestBranch -> ci_running
      .mockResolvedValueOnce({
        state: 'open',
        merged: false,
        mergeable: true,
        mergeableState: 'behind',
        headSha: 'head-sha-1',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      })
      // Tick 3 (ci_running): GitHub 202 hasn't advanced headSha yet -> stays ci_running without reading stale checks
      .mockResolvedValueOnce({
        state: 'open',
        merged: false,
        mergeable: true,
        mergeableState: 'behind',
        headSha: 'head-sha-1',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      })
      // Tick 4 (ci_running): headSha advanced to head-sha-2 -> checks pass -> merging
      .mockResolvedValueOnce({
        state: 'open',
        merged: false,
        mergeable: true,
        mergeableState: 'clean',
        headSha: 'head-sha-2',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      })
      // Tick 5 (merging): clean -> merges
      .mockResolvedValueOnce({
        state: 'open',
        merged: false,
        mergeable: true,
        mergeableState: 'clean',
        headSha: 'head-sha-2',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    const merging = await h.shipRunner.tickRun(started);
    expect(merging.status).toBe('merging');

    // Behind detected before calling mergePullRequest
    const rewatching = await h.shipRunner.tickRun(merging);
    expect(rewatching.status).toBe('ci_running');
    expect(rewatching.ciStatus).toBe('pending');
    expect(rewatching.pipelineDetails?.branchUpdateAttempts).toBe(1);
    expect(rewatching.pipelineDetails?.branchUpdatedFromSha).toBe('head-sha-1');
    expect(h.githubMock.updatePullRequestBranch).toHaveBeenCalledWith(
      'ckingdon',
      'agent-mesh',
      42,
      'head-sha-1',
    );
    expect(h.githubMock.mergePullRequest).not.toHaveBeenCalled();

    // While headSha is still head-sha-1 within grace window, don't read stale green checks
    nowMs += 10_000;
    h.githubMock.getCheckRunsRollup.mockClear();
    const stillWaiting = await h.shipRunner.tickRun(rewatching);
    expect(stillWaiting.status).toBe('ci_running');
    expect(h.githubMock.getCheckRunsRollup).not.toHaveBeenCalled();

    // headSha advances -> checks pass -> clears branchUpdatedFromSha and transitions to merging
    nowMs += 10_000;
    const merging2 = await h.shipRunner.tickRun(stillWaiting);
    expect(merging2.status).toBe('merging');
    expect(merging2.pipelineDetails?.branchUpdatedFromSha).toBeNull();
    expect(h.githubMock.getCheckRunsRollup).toHaveBeenCalledWith(
      'ckingdon',
      'agent-mesh',
      'head-sha-2',
    );

    const completed = await h.shipRunner.tickRun(merging2);
    expect(completed.status).toBe('completed');
    expect(h.githubMock.mergePullRequest).toHaveBeenCalledTimes(1);
    expect(h.dispatchedTurns).toHaveLength(0);
  });

  it('falls back to AI conflict resolution when updatePullRequestBranch returns merge_conflict', async () => {
    const h = await createTestHarness();
    h.githubMock.getPullRequestStatus
      .mockResolvedValueOnce({
        state: 'open',
        merged: false,
        mergeable: true,
        mergeableState: 'clean',
        headSha: 'head-sha-1',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      })
      .mockResolvedValue({
        state: 'open',
        merged: false,
        mergeable: true,
        mergeableState: 'behind',
        headSha: 'head-sha-1',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      });

    h.githubMock.updatePullRequestBranch.mockResolvedValueOnce({
      outcome: 'merge_conflict',
      status: 422,
      message: 'There was a merge conflict between base and head',
    });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'auto_merge',
      maxCiFixAttempts: 3,
    });
    const merging = await h.shipRunner.tickRun(started);
    expect(merging.status).toBe('merging');

    const resolving = await h.shipRunner.tickRun(merging);
    expect(resolving.status).toBe('ci_fixing');
    expect(resolving.ciFixAttempts).toBe(1);

    await h.orchestrator.waitForSessionIdle(h.sessionId);
    expect(h.dispatchedTurns).toHaveLength(1);
    expect(h.dispatchedTurns[0]?.phase).toBe('ci_fix');
    expect(h.dispatchedTurns[0]?.prompt).toContain('git merge origin/main');
  });

  it('bounds automatic branch updates to maxBranchUpdateAttempts and fails cleanly instead of looping', async () => {
    let nowMs = Date.parse('2026-12-16T06:00:00.000Z');
    const h = await createTestHarness({
      now: () => new Date(nowMs),
      maxBranchUpdateAttempts: 3,
      branchUpdatePropagationGraceMs: 1_000,
    });

    h.githubMock.getPullRequestStatus.mockResolvedValue({
      state: 'open',
      merged: false,
      mergeable: true,
      mergeableState: 'behind',
      headSha: 'head-sha-1',
      headRef: 'agentmesh/ship-loop',
      baseRef: 'main',
      title: 'Implement durable ship loop',
      htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
    });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    let run = await h.shipRunner.tickRun(started); // -> merging
    expect(run.status).toBe('merging');

    for (let attempt = 1; attempt <= 3; attempt++) {
      run = await h.shipRunner.tickRun(run); // merging -> behind -> ci_running
      expect(run.status).toBe('ci_running');
      expect(run.pipelineDetails?.branchUpdateAttempts).toBe(attempt);
      nowMs += 2_000; // elapse propagation grace
      run = await h.shipRunner.tickRun(run); // ci_running -> merging
      expect(run.status).toBe('merging');
    }

    // 4th time in merging while still behind -> fails instead of infinite loop
    const failed = await h.shipRunner.tickRun(run);
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toContain('3 automatic branch update attempt(s)');
    expect(h.githubMock.updatePullRequestBranch).toHaveBeenCalledTimes(3);
  });

  it('dispatches AI conflict resolution immediately when handleMergingState sees mergeableState=dirty', async () => {
    const h = await createTestHarness();
    h.githubMock.getPullRequestStatus
      .mockResolvedValueOnce({
        state: 'open',
        merged: false,
        mergeable: true,
        mergeableState: 'clean',
        headSha: 'head-sha-1',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      })
      .mockResolvedValueOnce({
        state: 'open',
        merged: false,
        mergeable: false,
        mergeableState: 'dirty',
        headSha: 'head-sha-1',
        headRef: 'agentmesh/ship-loop',
        baseRef: 'main',
        title: 'Implement durable ship loop',
        htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
      });

    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'auto_merge',
      maxCiFixAttempts: 3,
    });
    const merging = await h.shipRunner.tickRun(started);
    expect(merging.status).toBe('merging');

    const resolving = await h.shipRunner.tickRun(merging);
    expect(resolving.status).toBe('ci_fixing');
    expect(resolving.ciFixAttempts).toBe(1);
    expect(h.githubMock.mergePullRequest).not.toHaveBeenCalled();

    await h.orchestrator.waitForSessionIdle(h.sessionId);
    expect(h.dispatchedTurns).toHaveLength(1);
    expect(h.dispatchedTurns[0]?.prompt).toContain('mergeable_state=dirty');
  });

  it('fails with an actionable message when checks_in_progress deferrals exceed maxMergeDeferralMs', async () => {
    let nowMs = Date.parse('2026-12-16T06:00:00.000Z');
    const h = await createTestHarness({
      now: () => new Date(nowMs),
      maxMergeDeferralMs: 5 * 60 * 1000,
    });

    h.githubMock.getPullRequestStatus.mockResolvedValue({
      state: 'open',
      merged: false,
      mergeable: true,
      mergeableState: 'blocked',
      headSha: 'head-sha-1',
      headRef: 'agentmesh/ship-loop',
      baseRef: 'main',
      title: 'Implement durable ship loop',
      htmlUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
    });

    h.githubMock.mergePullRequest.mockResolvedValue({
      outcome: 'checks_in_progress',
      status: 405,
      message: 'Required status check "deploy-preview" is expected.',
    });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    const merging = await h.shipRunner.tickRun(started);
    expect(merging.status).toBe('merging');

    // First deferral records mergeDeferredSince
    const deferred = await h.shipRunner.tickRun(merging);
    expect(deferred.status).toBe('merging');
    expect(deferred.pipelineDetails?.mergeDeferredSince).toBe('2026-12-16T06:00:00.000Z');

    // Within 5 minutes -> stays merging
    nowMs += 4 * 60 * 1000;
    const stillDeferred = await h.shipRunner.tickRun(deferred);
    expect(stillDeferred.status).toBe('merging');

    // Past 5 minutes -> fails cleanly and notifies chat + Web Push
    nowMs += 61 * 1000;
    const failed = await h.shipRunner.tickRun(stillDeferred);
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toContain('mergeable_state=blocked');
    expect(failed.lastError).toContain('Required status check "deploy-preview" is expected.');
    expect(failed.pipelineDetails?.mergeDeferredSince).toBeNull();
    expect(h.pushSendFn).toHaveBeenCalledTimes(1);

    const messages = await h.sessionStore.listMessages(h.sessionId);
    expect(messages.at(-1)?.content).toContain('Ship failed for PR #42');
    expect(messages.at(-1)?.content).toContain('mergeable_state=blocked');
  });

  it('recovers a failed release via rerun_release_jobs with discovery grace window', async () => {
    let nowMs = Date.parse('2026-12-17T12:00:00.000Z');
    const h = await createTestHarness({
      now: () => new Date(nowMs),
      releaseWorkflowDiscoveryGraceMs: 60_000,
    });
    h.githubMock.getReleaseWorkflowStatus
      .mockResolvedValueOnce({
        status: 'failure',
        runs: [
          {
            id: 701,
            name: 'release',
            status: 'completed',
            conclusion: 'failure',
            htmlUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/701',
            updatedAt: '2026-12-17T12:00:10.000Z',
            jobs: [
              {
                id: 801,
                name: 'publish',
                status: 'completed',
                conclusion: 'failure',
                htmlUrl: null,
                steps: [],
              },
            ],
          },
        ],
      })
      // Still showing stale pre-rerun failure right after rerun request
      .mockResolvedValueOnce({
        status: 'failure',
        runs: [
          {
            id: 701,
            name: 'release',
            status: 'completed',
            conclusion: 'failure',
            htmlUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/701',
            updatedAt: '2026-12-17T12:00:10.000Z',
            jobs: [],
          },
        ],
      })
      // Transitions to in_progress, then success
      .mockResolvedValueOnce({
        status: 'pending',
        runs: [
          {
            id: 701,
            name: 'release',
            status: 'in_progress',
            conclusion: null,
            htmlUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/701',
            updatedAt: '2026-12-17T12:01:05.000Z',
            jobs: [],
          },
        ],
      })
      .mockResolvedValueOnce({
        status: 'success',
        runs: [
          {
            id: 701,
            name: 'release',
            status: 'completed',
            conclusion: 'success',
            htmlUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/701',
            updatedAt: '2026-12-17T12:02:00.000Z',
            jobs: [],
          },
        ],
      });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'merge_and_release' });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    const tagged = await h.shipRunner.tickRun(releasing);
    expect(tagged.releaseTag).toBe('v1.2.4');

    const failed = await h.shipRunner.tickRun(tagged);
    expect(failed.status).toBe('failed');
    expect(failed.pipelineDetails?.releaseWorkflowStatus).toBe('failing');

    // Advance clock before requesting rerun
    nowMs = Date.parse('2026-12-17T12:01:00.000Z');
    const rerunResumed = await h.shipRunner.retryShip(h.sessionId, {
      action: 'rerun_release_jobs',
    });
    expect(h.githubMock.rerunFailedWorkflowJobs).toHaveBeenCalledWith('ckingdon', 'agent-mesh', 701);
    // Stale pre-rerun failure within grace window keeps run in releasing/discovering
    expect(rerunResumed.status).toBe('releasing');
    expect(rerunResumed.pipelineDetails?.releaseWorkflowStatus).toBe('discovering');

    nowMs += 10_000;
    const running = await h.shipRunner.tickRun(rerunResumed);
    expect(running.status).toBe('releasing');
    expect(running.pipelineDetails?.releaseWorkflowStatus).toBe('running');
    expect(running.pipelineDetails?.releaseRerunRequestedAt).toBeNull();

    nowMs += 30_000;
    const completed = await h.shipRunner.tickRun(running);
    expect(completed.status).toBe('completed');
    expect(completed.releaseTag).toBe('v1.2.4');
  });

  it('retag_release deletes draft release and reuses tag, or falls back to bump if published', async () => {
    const h = await createTestHarness();
    h.githubMock.getReleaseWorkflowStatus
      .mockResolvedValueOnce({
        status: 'failure',
        runs: [
          {
            id: 702,
            name: 'release',
            status: 'completed',
            conclusion: 'failure',
            htmlUrl: null,
            jobs: [],
          },
        ],
      })
      .mockResolvedValue({ status: 'success', runs: [] });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'merge_and_release' });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    const tagged = await h.shipRunner.tickRun(releasing);
    const failed = await h.shipRunner.tickRun(tagged);
    expect(failed.status).toBe('failed');

    // Case 1: Draft release exists -> deleted, re-cut with releaseVersion + replaceExistingTag: true
    h.githubMock.getReleaseByTag.mockResolvedValue({
      id: 555,
      tagName: 'v1.2.4',
      htmlUrl: 'https://github.com/ckingdon/agent-mesh/releases/tag/v1.2.4',
      name: 'v1.2.4',
      draft: true,
      prerelease: false,
    });

    const retagged = await h.shipRunner.retryShip(h.sessionId, {
      action: 'retag_release',
      releaseTagStrategy: 'reuse',
    });
    expect(h.githubMock.deleteGitHubRelease).toHaveBeenCalledWith('ckingdon', 'agent-mesh', 555);
    expect(retagged.status).toBe('releasing');
    expect(retagged.releaseTag).toBe('v1.2.4');
    const lastCreateRelease = h.shipActions.filter((a) => a.action === 'create_release').at(-1);
    expect(lastCreateRelease?.releaseVersion).toBe('v1.2.4');
    expect(lastCreateRelease?.replaceExistingTag).toBe(true);

    // Case 2: Published non-draft release exists -> falls back to bump without deleting
    h.githubMock.getReleaseWorkflowStatus.mockResolvedValueOnce({
      status: 'failure',
      runs: [
        {
          id: 703,
          name: 'release',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: null,
          jobs: [],
        },
      ],
    });
    const failedAgain = await h.shipRunner.tickRun(retagged);
    expect(failedAgain.status).toBe('failed');

    h.githubMock.deleteGitHubRelease.mockClear();
    h.githubMock.getReleaseByTag.mockResolvedValue({
      id: 556,
      tagName: 'v1.2.4',
      htmlUrl: 'https://github.com/ckingdon/agent-mesh/releases/tag/v1.2.4',
      name: 'v1.2.4',
      draft: false,
      prerelease: false,
    });

    const bumped = await h.shipRunner.retryShip(h.sessionId, {
      action: 'retag_release',
      releaseTagStrategy: 'reuse',
    });
    expect(h.githubMock.deleteGitHubRelease).not.toHaveBeenCalled();
    expect(bumped.status).toBe('releasing');
    const bumpCreateRelease = h.shipActions.filter((a) => a.action === 'create_release').at(-1);
    expect(bumpCreateRelease?.releaseVersion).toBeUndefined();
    expect(bumpCreateRelease?.replaceExistingTag).toBeUndefined();
  });

  it('fix_release rolls onto follow-up patch branch, dispatches fix turn with logs, and carries forward reuse tag', async () => {
    const h = await createTestHarness();
    h.githubMock.getReleaseWorkflowStatus.mockResolvedValueOnce({
      status: 'failure',
      runs: [
        {
          id: 704,
          name: 'release',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/704',
          jobs: [
            {
              id: 804,
              name: 'release-job',
              status: 'completed',
              conclusion: 'failure',
              htmlUrl: null,
              steps: [],
            },
          ],
        },
      ],
    });
    h.githubMock.getFailedJobLogs.mockResolvedValue('Error: changelog missing entry for v1.2.4');

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'merge_and_release' });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    const tagged = await h.shipRunner.tickRun(releasing);
    const failed = await h.shipRunner.tickRun(tagged);
    expect(failed.status).toBe('failed');

    const updated = await h.shipRunner.retryShip(h.sessionId, { action: 'fix_release' });
    expect(updated.pipelineDetails?.releaseRecoveryTag).toBe('v1.2.4');
    expect(updated.pipelineDetails?.releaseTagStrategy).toBe('reuse');

    await h.orchestrator.waitForSessionIdle(h.sessionId);
    const sessionAfter = await h.sessionStore.getById(h.sessionId);
    expect(sessionAfter?.branchName).not.toBe('agentmesh/ship-loop');
    expect(h.dispatchedTurns).toHaveLength(1);
    expect(h.dispatchedTurns[0]?.prompt).toContain('v1.2.4');
    expect(h.dispatchedTurns[0]?.prompt).toContain('changelog missing entry for v1.2.4');

    // Follow-up Ship automatically carries forward releaseRecoveryTag
    const followUpShip = await h.shipRunner.startShip(h.sessionId, { mode: 'merge_and_release' });
    expect(followUpShip.pipelineDetails?.releaseRecoveryTag).toBe('v1.2.4');
    expect(followUpShip.pipelineDetails?.releaseTagStrategy).toBe('reuse');
  });

  it('skip_release marks failed release run completed as merged-only', async () => {
    const h = await createTestHarness();
    h.githubMock.getReleaseWorkflowStatus.mockResolvedValueOnce({
      status: 'failure',
      runs: [
        {
          id: 705,
          name: 'release',
          status: 'completed',
          conclusion: 'failure',
          htmlUrl: null,
          jobs: [],
        },
      ],
    });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'merge_and_release' });
    const merging = await h.shipRunner.tickRun(started);
    const releasing = await h.shipRunner.tickRun(merging);
    const tagged = await h.shipRunner.tickRun(releasing);
    const failed = await h.shipRunner.tickRun(tagged);
    expect(failed.status).toBe('failed');

    const completed = await h.shipRunner.retryShip(h.sessionId, { action: 'skip_release' });
    expect(completed.status).toBe('completed');
    expect(completed.pipelineDetails?.releaseSkipped).toBe(true);
    expect(completed.lastError).toBeNull();

    const sessionAfter = await h.sessionStore.getById(h.sessionId);
    expect(sessionAfter?.status).toBe('completed');
    expect(sessionAfter?.phase).toBe('qa');

    const messages = await h.sessionStore.listMessages(h.sessionId);
    expect(messages.at(-1)?.content).toContain('merged-only');
  });

  it('invokes onPrMerged once on first merge transition (including merge_and_release) and ignores hook errors', async () => {
    const mergedCalls: Array<{ sessionId: string; runId: string; mergedAt: string | null }> = [];
    const h = await createTestHarness({
      onPrMerged: async (session, run) => {
        mergedCalls.push({ sessionId: session.id, runId: run.id, mergedAt: run.mergedAt });
        throw new Error('simulated scan trigger failure');
      },
    });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    const merging = await h.shipRunner.tickRun(started);
    const completed = await h.shipRunner.tickRun(merging);
    expect(completed.status).toBe('completed');
    expect(completed.mergedAt).toBeTruthy();
    expect(mergedCalls).toHaveLength(1);
    expect(mergedCalls[0]).toMatchObject({
      sessionId: h.sessionId,
      runId: completed.id,
    });
    expect(mergedCalls[0]!.mergedAt).toBeTruthy();

    // Calling handleAlreadyMerged on a run that already has mergedAt should not fire again
    const privateRunner = h.shipRunner as unknown as {
      handleAlreadyMerged: (
        run: typeof completed,
        session: NonNullable<Awaited<ReturnType<typeof h.sessionStore.getById>>>,
        repo: NonNullable<Awaited<ReturnType<typeof h.repoStore.getById>>>,
        policy: ReturnType<typeof Object>,
      ) => Promise<typeof completed>;
    };
    const session = (await h.sessionStore.getById(h.sessionId))!;
    const repo = (await h.repoStore.getById(session.repoId!))!;
    await privateRunner.handleAlreadyMerged(completed, session, repo, {
      mode: 'auto_merge',
    });
    expect(mergedCalls).toHaveLength(1);

    // merge_and_release path also fires onPrMerged on first merge
    const relCalls: string[] = [];
    const h2 = await createTestHarness({
      onPrMerged: (s) => {
        relCalls.push(s.id);
      },
    });
    const started2 = await h2.shipRunner.startShip(h2.sessionId, { mode: 'merge_and_release' });
    const merging2 = await h2.shipRunner.tickRun(started2);
    const releasing2 = await h2.shipRunner.tickRun(merging2);
    expect(releasing2.status).toBe('releasing');
    expect(releasing2.mergedAt).toBeTruthy();
    expect(relCalls).toEqual([h2.sessionId]);
  });

  it('applies global runtime retry defaults live to the CI fix loop (including 0 disabling auto-fix)', async () => {
    const h = await createTestHarness({ maxCiFixAttempts: 5, maxReviewFixAttempts: 4 });
    expect(h.shipRunner.getRuntimeConfig()).toMatchObject({
      maxCiFixAttempts: 5,
      maxReviewFixAttempts: 4,
    });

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

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    // CI fails -> fix attempt 1 of the global default 5 (not the old default 3)
    const fixing = await h.shipRunner.tickRun(started);
    expect(fixing.status).toBe('ci_fixing');
    expect(fixing.ciFixAttempts).toBe(1);
    await h.orchestrator.waitForSessionIdle(h.sessionId);
    expect(h.dispatchedTurns.at(-1)?.prompt).toContain('fix attempt 1/5');

    const rewatching = await h.shipRunner.tickRun(fixing);
    expect(rewatching.status).toBe('ci_running');

    // Live update: lowering the global limit to 0 disables auto-fixing on the next failure
    h.shipRunner.updateRuntimeConfig({ maxCiFixAttempts: 0 });
    expect(h.shipRunner.getRuntimeConfig().maxCiFixAttempts).toBe(0);
    const failed = await h.shipRunner.tickRun(rewatching);
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toContain('exhausting 0 automated fix attempt');
  });

  it('uses the global runtime review-fix default and honors explicit session overrides', async () => {
    const h = await createTestHarness({ maxCiFixAttempts: 5, maxReviewFixAttempts: 4 });
    // No explicit retry counts on the session policy -> global defaults apply
    await h.sessionStore.update(h.sessionId, { shipPolicy: { enablePrReview: true } });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    const reviewing = await h.shipRunner.tickRun(started);
    const dispatched = await h.shipRunner.tickRun(reviewing);
    const reviewSession = await h.sessionStore.getById(dispatched.reviewSessionId!);
    await h.orchestrator.waitForSessionIdle(reviewSession!.id);
    await h.sessionStore.appendMessage({
      sessionId: reviewSession!.id,
      role: 'assistant',
      content:
        '```json\n{"verdict":"request_changes","summary":"Nope","blockingIssues":["bug one"]}\n```',
    });

    const fixing = await h.shipRunner.tickRun(dispatched);
    expect(fixing.status).toBe('pr_review_fixing');
    expect(fixing.reviewFixAttempts).toBe(1);
    expect(fixing.lastError).toContain('dispatching fix attempt 1/4');
    await h.orchestrator.waitForSessionIdle(h.sessionId);
    expect(h.dispatchedTurns.at(-1)?.prompt).toContain('fix attempt 1/4');
  });

  it('session shipPolicy retry overrides beat global runtime defaults', async () => {
    const h = await createTestHarness({ maxCiFixAttempts: 5, maxReviewFixAttempts: 4 });
    await h.sessionStore.update(h.sessionId, {
      shipPolicy: { enablePrReview: true, maxReviewFixAttempts: 0 },
    });
    expect(await h.shipRunner.getEffectiveRetryLimits(h.sessionId)).toEqual({
      maxCiFixAttempts: 5,
      maxReviewFixAttempts: 0,
    });

    const started = await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });
    const reviewing = await h.shipRunner.tickRun(started);
    const dispatched = await h.shipRunner.tickRun(reviewing);
    const reviewSession = await h.sessionStore.getById(dispatched.reviewSessionId!);
    await h.orchestrator.waitForSessionIdle(reviewSession!.id);
    await h.sessionStore.appendMessage({
      sessionId: reviewSession!.id,
      role: 'assistant',
      content:
        '```json\n{"verdict":"request_changes","summary":"Nope","blockingIssues":["bug one"]}\n```',
    });

    // Explicit session override (0) beats the global default (4): fail immediately
    const failed = await h.shipRunner.tickRun(dispatched);
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toContain('exhausting 0 automated fix attempt');
  });

  it('per-request startShip overrides beat global runtime defaults', async () => {
    const h = await createTestHarness({ maxCiFixAttempts: 5 });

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

    // Request override (1) wins over the global default (5)
    const started = await h.shipRunner.startShip(h.sessionId, {
      mode: 'auto_merge',
      maxCiFixAttempts: 1,
    });
    const fixing = await h.shipRunner.tickRun(started);
    expect(fixing.status).toBe('ci_fixing');
    await h.orchestrator.waitForSessionIdle(h.sessionId);
    expect(h.dispatchedTurns.at(-1)?.prompt).toContain('fix attempt 1/1');

    const rewatching = await h.shipRunner.tickRun(fixing);
    const failed = await h.shipRunner.tickRun(rewatching);
    expect(failed.status).toBe('failed');
    expect(failed.lastError).toContain('exhausting 1 automated fix attempt');
  });

  it('startShip does not freeze defaulted retry counts onto session.shipPolicy', async () => {
    const h = await createTestHarness({ maxCiFixAttempts: 5, maxReviewFixAttempts: 4 });
    await h.shipRunner.startShip(h.sessionId, { mode: 'auto_merge' });

    const session = await h.sessionStore.getById(h.sessionId);
    expect(session?.shipPolicy?.mode).toBe('auto_merge');
    expect(session?.shipPolicy?.maxCiFixAttempts).toBeUndefined();
    expect(session?.shipPolicy?.maxReviewFixAttempts).toBeUndefined();

    // Explicit request overrides are still persisted explicitly
    const h2 = await createTestHarness();
    await h2.shipRunner.startShip(h2.sessionId, {
      mode: 'auto_merge',
      maxCiFixAttempts: 2,
      maxReviewFixAttempts: 3,
    });
    const session2 = await h2.sessionStore.getById(h2.sessionId);
    expect(session2?.shipPolicy?.maxCiFixAttempts).toBe(2);
    expect(session2?.shipPolicy?.maxReviewFixAttempts).toBe(3);
  });

  it('POST /api/sessions/:id/ship accepts maxReviewFixAttempts up to 10 and rejects above', async () => {
    const h = await createTestHarness();
    const app = Fastify();
    // Mirror the control plane's Zod -> 400 mapping for route-level validation.
    app.setErrorHandler((err, _request, reply) => {
      if (err instanceof ZodError) {
        return reply.code(400).send({ error: 'validation_error', message: 'Request validation failed' });
      }
      return reply.code(500).send({ error: 'internal_error', message: String(err) });
    });
    registerShipRoutes(app, { shipRunner: h.shipRunner, shipStore: h.shipStore });

    const okRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${h.sessionId}/ship`,
      payload: { mode: 'auto_merge', maxReviewFixAttempts: 10 },
    });
    expect(okRes.statusCode).toBe(201);

    const badRes = await app.inject({
      method: 'POST',
      url: `/api/sessions/${h.sessionId}/ship`,
      payload: { mode: 'auto_merge', maxReviewFixAttempts: 11 },
    });
    expect(badRes.statusCode).toBe(400);
    await app.close();
  });

  it('GET /api/sessions/:id/ship returns effectivePolicy from live defaults and session overrides', async () => {
    const h = await createTestHarness({ maxCiFixAttempts: 6, maxReviewFixAttempts: 5 });
    const app = Fastify();
    registerShipRoutes(app, { shipRunner: h.shipRunner, shipStore: h.shipStore });

    const baseline = await app.inject({
      method: 'GET',
      url: `/api/sessions/${h.sessionId}/ship`,
    });
    expect(baseline.statusCode).toBe(200);
    expect(baseline.json().effectivePolicy).toEqual({
      maxCiFixAttempts: 6,
      maxReviewFixAttempts: 5,
    });

    await h.sessionStore.update(h.sessionId, {
      shipPolicy: { enablePrReview: false, maxReviewFixAttempts: 1 },
    });
    const overridden = await app.inject({
      method: 'GET',
      url: `/api/sessions/${h.sessionId}/ship`,
    });
    expect(overridden.json().effectivePolicy).toEqual({
      maxCiFixAttempts: 6,
      maxReviewFixAttempts: 1,
    });

    // Unknown sessions fall back to the global runtime defaults
    const unknown = await app.inject({ method: 'GET', url: '/api/sessions/nope/ship' });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json().effectivePolicy).toEqual({
      maxCiFixAttempts: 6,
      maxReviewFixAttempts: 5,
    });
    await app.close();
  });
});

describe('ShipRunner per-repo release serialization', () => {
  async function createRepoReleasingSession(
    h: HarnessContext,
    title: string,
    branch: string,
  ): Promise<{ sessionId: string; runId: string }> {
    const { session } = await h.orchestrator.createSession({
      repoId: h.repoId,
      title,
      branchName: branch,
      worktreePath: `/worktrees/${branch}`,
    });
    const run = await h.shipStore.create({
      sessionId: session.id,
      branchName: branch,
      status: 'releasing',
    });
    return { sessionId: session.id, runId: run.id };
  }

  it('keeps a second same-repo releasing run waiting behind a tagged leader without dispatching create_release', async () => {
    const h = await createTestHarness();
    const leader = await createRepoReleasingSession(h, 'Leader task', 'agentmesh/leader');
    const leaderRun = await h.shipStore.update(leader.runId, { releaseTag: 'v1.2.4' });
    expect(leaderRun?.releaseTag).toBe('v1.2.4');

    const follower = await createRepoReleasingSession(h, 'Follower task', 'agentmesh/follower');
    const followerRun = await h.shipStore.getById(follower.runId);
    expect(followerRun).not.toBeNull();

    const result = await h.shipRunner.tickRun(followerRun!);
    expect(result.status).toBe('releasing');
    expect(result.releaseTag).toBeNull();
    expect(result.pipelineDetails?.releaseWorkflowStatus).toBe('waiting_for_release');
    expect(result.pipelineDetails?.releaseQueuedBehindRunId).toBe(leader.runId);
    expect(result.pipelineDetails?.releaseQueuedBehindTag).toBe('v1.2.4');

    // No create_release may be dispatched while the leader holds the repo lock
    const releaseActions = h.shipActions.filter((a) => a.action === 'create_release');
    expect(releaseActions).toHaveLength(0);

    const messages1 = await h.sessionStore.listMessages(follower.sessionId);
    const waitingMsgs = messages1.filter((m) => m.content.includes('Waiting for release'));
    expect(waitingMsgs).toHaveLength(1);
    expect(waitingMsgs[0]?.content).toContain('v1.2.4');

    // A second tick must not re-post the waiting chat message (poll-loop spam guard)
    const secondTick = await h.shipRunner.tickRun((await h.shipStore.getById(follower.runId))!);
    expect(secondTick.pipelineDetails?.releaseWorkflowStatus).toBe('waiting_for_release');
    const messages2 = await h.sessionStore.listMessages(follower.sessionId);
    expect(messages2.filter((m) => m.content.includes('Waiting for release'))).toHaveLength(1);
  });

  it('elects the earliest untagged releasing run as leader, coalesces followers, and completes them with the leader tag', async () => {
    const h = await createTestHarness();
    const leader = await createRepoReleasingSession(h, 'Leader task', 'agentmesh/leader');
    // Ensure deterministic (createdAt, id) ordering: leader created strictly earlier.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const follower = await createRepoReleasingSession(h, 'Follower task', 'agentmesh/follower');

    const leaderRun = await h.shipStore.getById(leader.runId);
    const result = await h.shipRunner.tickRun(leaderRun!);

    // Leader dispatched create_release and is watching the pipeline
    expect(result.releaseTag).toBe('v1.2.4');
    expect(result.status).toBe('releasing');
    expect(result.pipelineDetails?.releaseWorkflowStatus).toBe('discovering');
    expect(result.pipelineDetails?.releaseCoalescedFromRunIds).toEqual([follower.runId]);

    const releaseActions = h.shipActions.filter((a) => a.action === 'create_release');
    expect(releaseActions).toHaveLength(1);
    expect(releaseActions[0]?.sessionId).toBe(leader.sessionId);

    // Follower was marked coalesced into the leader and notified exactly once
    const markedFollower = await h.shipStore.getById(follower.runId);
    expect(markedFollower?.status).toBe('releasing');
    expect(markedFollower?.pipelineDetails?.releaseCoalescedIntoRunId).toBe(leader.runId);
    const followerMsgs = await h.sessionStore.listMessages(follower.sessionId);
    expect(
      followerMsgs.filter((m) => m.content.includes('release being cut now')),
    ).toHaveLength(1);

    // A follower tick while the leader is in-flight waits silently (no dispatch, no spam)
    const followerTick = await h.shipRunner.tickRun(markedFollower!);
    expect(followerTick.status).toBe('releasing');
    const releaseActionsAfterTick = h.shipActions.filter((a) => a.action === 'create_release');
    expect(releaseActionsAfterTick).toHaveLength(1);

    // Leader pipeline succeeds -> leader and coalesced follower both complete with the tag
    const finalizedLeader = await h.shipRunner.tickRun(
      (await h.shipStore.getById(leader.runId))!,
    );
    expect(finalizedLeader.status).toBe('completed');
    expect(finalizedLeader.releaseTag).toBe('v1.2.4');

    const completedFollower = await h.shipStore.getById(follower.runId);
    expect(completedFollower?.status).toBe('completed');
    expect(completedFollower?.releaseTag).toBe('v1.2.4');
    expect(completedFollower?.pipelineDetails?.releasePublished).toBe(true);

    const followerSession = await h.sessionStore.getById(follower.sessionId);
    expect(followerSession?.status).toBe('completed');
    expect(followerSession?.phase).toBe('qa');
    const completionMsgs = await h.sessionStore.listMessages(follower.sessionId);
    expect(completionMsgs.some((m) => m.content.includes('v1.2.4'))).toBe(true);
  });

  it('unblocks waiting followers when the leader fails and lets them cut their own follow-up release', async () => {
    const h = await createTestHarness();
    const leader = await createRepoReleasingSession(h, 'Leader task', 'agentmesh/leader');
    await h.shipStore.update(leader.runId, { releaseTag: 'v1.2.4' });

    const follower = await createRepoReleasingSession(h, 'Follower task', 'agentmesh/follower');
    const waitingResult = await h.shipRunner.tickRun((await h.shipStore.getById(follower.runId))!);
    expect(waitingResult.pipelineDetails?.releaseWorkflowStatus).toBe('waiting_for_release');

    // Leader release pipeline fails
    h.githubMock.getReleaseWorkflowStatus.mockResolvedValue({ status: 'failure', runs: [] });
    const failedLeader = await h.shipRunner.tickRun(
      (await h.shipStore.getById(leader.runId))!,
    );
    expect(failedLeader.status).toBe('failed');

    // Follower is NOT failed; its wait pointers are cleared on the failure sweep
    const unblocked = await h.shipStore.getById(follower.runId);
    expect(unblocked?.status).toBe('releasing');
    expect(unblocked?.pipelineDetails?.releaseQueuedBehindRunId).toBeNull();
    expect(unblocked?.pipelineDetails?.releaseQueuedBehindTag).toBeNull();
    expect(unblocked?.pipelineDetails?.releaseWorkflowStatus).not.toBe(
      'waiting_for_release',
    );

    // Next tick the follower re-elects itself as leader and cuts the follow-up release
    const followUp = await h.shipRunner.tickRun(unblocked!);
    expect(followUp.status).toBe('releasing');
    expect(followUp.releaseTag).toBe('v1.2.4');
    const releaseActions = h.shipActions.filter((a) => a.action === 'create_release');
    expect(releaseActions).toHaveLength(1);
    expect(releaseActions[0]?.sessionId).toBe(follower.sessionId);
  });

  it('does not block releases across different repositories', async () => {
    const h = await createTestHarness();
    const otherRepo = await h.repoStore.create({
      name: 'Other Repo',
      slug: 'other-repo',
      cloneUrl: 'https://github.com/ckingdon/other-repo.git',
      defaultBranch: 'main',
      githubPat: 'ghp_other_repo_pat',
    });
    const { session: otherSession } = await h.orchestrator.createSession({
      repoId: otherRepo.id,
      title: 'Other repo task',
      branchName: 'agentmesh/other',
      worktreePath: '/worktrees/other',
    });
    const otherRun = await h.shipStore.create({
      sessionId: otherSession.id,
      branchName: 'agentmesh/other',
      status: 'releasing',
    });
    await h.shipStore.update(otherRun.id, { releaseTag: 'v9.9.9' });

    const own = await createRepoReleasingSession(h, 'Own repo task', 'agentmesh/own');
    const result = await h.shipRunner.tickRun((await h.shipStore.getById(own.runId))!);

    // No same-repo competitor exists, so this run leads immediately despite the
    // tagged releasing run on a different repo.
    expect(result.releaseTag).toBe('v1.2.4');
    expect(result.pipelineDetails?.releaseWorkflowStatus).toBe('discovering');
    const releaseActions = h.shipActions.filter((a) => a.action === 'create_release');
    expect(releaseActions).toHaveLength(1);
    expect(releaseActions[0]?.sessionId).toBe(own.sessionId);
  });
});
