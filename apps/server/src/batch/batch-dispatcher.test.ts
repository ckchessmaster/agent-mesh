import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { InMemoryRepoStore } from '../repos/repo-service.js';
import { registerBatchRoutes } from '../routes/batch.js';
import {
  RepoNotFoundError,
  SessionNotFoundError,
} from '../sessions/session-orchestrator.js';
import type {
  ExecuteAutopilotInput,
  SendMessageResult,
} from '../sessions/session-orchestrator.js';
import { InMemorySessionStore } from '../sessions/session-store.js';
import type { SessionDto } from '../sessions/session-store.js';
import {
  BatchDispatcher,
  EmptyBatchError,
  GitHubApiError,
  InvalidCloneUrlError,
  fetchGitHubIssues,
  parseMilestoneMarkdown,
  parseOwnerRepo,
} from './index.js';
import type { BatchSessionOrchestrator } from './index.js';

function createJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('parseOwnerRepo', () => {
  it('parses HTTPS and SSH GitHub clone URLs', () => {
    expect(parseOwnerRepo('https://github.com/ckingdon/budget-app.git')).toEqual({
      owner: 'ckingdon',
      repo: 'budget-app',
    });
    expect(parseOwnerRepo('https://github.com/ckingdon/budget-app')).toEqual({
      owner: 'ckingdon',
      repo: 'budget-app',
    });
    expect(parseOwnerRepo('https://x-access-token:ghp_123@github.com/org/my.repo.git/')).toEqual({
      owner: 'org',
      repo: 'my.repo',
    });
    expect(parseOwnerRepo('git@github.com:ckingdon/agent-mesh.git')).toEqual({
      owner: 'ckingdon',
      repo: 'agent-mesh',
    });
    expect(parseOwnerRepo('ssh://git@github.com/ckingdon/agent-mesh.git')).toEqual({
      owner: 'ckingdon',
      repo: 'agent-mesh',
    });
  });

  it('throws InvalidCloneUrlError for malformed URLs', () => {
    expect(() => parseOwnerRepo('')).toThrow(InvalidCloneUrlError);
    expect(() => parseOwnerRepo('not-a-url')).toThrow(InvalidCloneUrlError);
    expect(() => parseOwnerRepo('https://github.com/only-owner')).toThrow(InvalidCloneUrlError);
    expect(() => parseOwnerRepo('ftp://github.com/owner/repo.git')).toThrow(InvalidCloneUrlError);
  });
});

describe('fetchGitHubIssues', () => {
  it('fetches issues, passes auth & filters, and excludes pull requests', async () => {
    let capturedUrl = '';
    let capturedHeaders: Record<string, string> = {};

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return createJsonResponse([
        {
          number: 42,
          title: 'Add recurring transactions',
          body: 'Support monthly schedules.',
          labels: [{ name: 'feature' }, { name: 'backend' }],
          milestone: { number: 5, title: 'Milestone 5' },
          html_url: 'https://github.com/ckingdon/budget-app/issues/42',
        },
        {
          number: 43,
          title: 'WIP: PR that should be filtered out',
          body: 'Pull request payload',
          labels: [{ name: 'feature' }],
          milestone: { number: 5, title: 'Milestone 5' },
          html_url: 'https://github.com/ckingdon/budget-app/pull/43',
          pull_request: { url: 'https://api.github.com/repos/ckingdon/budget-app/pulls/43' },
        },
        {
          number: 44,
          title: 'Fix rounding edge case',
          body: null,
          labels: ['bug'],
          milestone: null,
          html_url: 'https://github.com/ckingdon/budget-app/issues/44',
        },
      ]);
    });

    const issues = await fetchGitHubIssues({
      cloneUrl: 'git@github.com:ckingdon/budget-app.git',
      pat: 'ghp_secret_token',
      milestone: '5',
      label: 'feature',
      state: 'open',
      fetchFn: mockFetch,
    });

    expect(capturedUrl).toContain('/repos/ckingdon/budget-app/issues?');
    expect(capturedUrl).toContain('state=open');
    expect(capturedUrl).toContain('milestone=5');
    expect(capturedUrl).toContain('labels=feature');
    expect(capturedHeaders['Authorization']).toBe('Bearer ghp_secret_token');

    expect(issues).toEqual([
      {
        number: 42,
        title: 'Add recurring transactions',
        body: 'Support monthly schedules.',
        labels: ['feature', 'backend'],
        milestone: 'Milestone 5',
        htmlUrl: 'https://github.com/ckingdon/budget-app/issues/42',
      },
      {
        number: 44,
        title: 'Fix rounding edge case',
        body: '',
        labels: ['bug'],
        milestone: null,
        htmlUrl: 'https://github.com/ckingdon/budget-app/issues/44',
      },
    ]);
  });

  it('filters by milestone title client-side when a non-numeric milestone name is given', async () => {
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      const url = String(input);
      expect(url).not.toContain('milestone=');
      return createJsonResponse([
        {
          number: 10,
          title: 'In Milestone 5',
          body: 'Keep me',
          labels: [],
          milestone: { title: 'Milestone 5' },
          html_url: 'https://github.com/o/r/issues/10',
        },
        {
          number: 11,
          title: 'In Milestone 7',
          body: 'Skip me',
          labels: [],
          milestone: { title: 'Milestone 7' },
          html_url: 'https://github.com/o/r/issues/11',
        },
      ]);
    });

    const issues = await fetchGitHubIssues({
      cloneUrl: 'https://github.com/o/r.git',
      milestone: 'Milestone 5',
      fetchFn: mockFetch,
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]?.number).toBe(10);
  });

  it('throws GitHubApiError when GitHub responds with an error status', async () => {
    const mockFetch: typeof fetch = vi.fn(async () =>
      createJsonResponse({ message: 'Bad credentials' }, 401),
    );

    await expect(
      fetchGitHubIssues({
        cloneUrl: 'https://github.com/o/r',
        pat: 'bad-token',
        fetchFn: mockFetch,
      }),
    ).rejects.toMatchObject({
      name: 'GitHubApiError',
      httpStatus: 401,
    });
  });
});

describe('parseMilestoneMarkdown', () => {
  it('parses explicit TASK headings and keeps acceptance checkboxes inside task bodies', () => {
    const md = `
# Milestone 5: Recurring Transactions

## TASK-5.1: Recurrence Schedule Schema
Add Drizzle tables for recurring transactions.

### Acceptance Criteria
- [ ] Create \`recurring_rules\` migration
- [ ] Add unit tests for next-run date calculation

## TASK-5.2 - Recurring API Endpoints
Build CRUD endpoints under \`/api/recurring\`.

\`\`\`markdown
## TASK-99.9 Fake heading inside code fence
- [ ] Not a real task
\`\`\`
`;

    const tasks = parseMilestoneMarkdown(md);
    expect(tasks).toHaveLength(2);
    expect(tasks[0]?.key).toBe('TASK-5.1');
    expect(tasks[0]?.title).toBe('Recurrence Schedule Schema');
    expect(tasks[0]?.body).toContain('Context: Milestone 5: Recurring Transactions');
    expect(tasks[0]?.body).toContain('Create `recurring_rules` migration');
    expect(tasks[0]?.body).toContain('### Acceptance Criteria');

    expect(tasks[1]?.key).toBe('TASK-5.2');
    expect(tasks[1]?.title).toBe('Recurring API Endpoints');
    expect(tasks[1]?.body).toContain('TASK-99.9 Fake heading inside code fence');
  });

  it('parses checkbox task lists under milestone sections and skips completed items', () => {
    const md = `
# Milestone 7: Analytics

## Backend
- [ ] Build cashflow aggregation query
  - Group by calendar month
  - Handle negative adjustments
- [x] Already finished seed data
- [ ] TASK-7.4: Export CSV summary

## Frontend
* [ ] Add Net Worth chart widget
* [X] Add loading skeleton
`;

    const tasks = parseMilestoneMarkdown(md);
    expect(tasks).toHaveLength(3);
    expect(tasks[0]).toMatchObject({
      key: 'task-1',
      title: 'Build cashflow aggregation query',
    });
    expect(tasks[0]?.body).toContain('Context: Milestone 7: Analytics > Backend');
    expect(tasks[0]?.body).toContain('Group by calendar month');

    expect(tasks[1]).toMatchObject({
      key: 'TASK-7.4',
      title: 'Export CSV summary',
    });

    expect(tasks[2]).toMatchObject({
      key: 'task-3',
      title: 'Add Net Worth chart widget',
    });
    expect(tasks[2]?.body).toContain('Context: Milestone 7: Analytics > Frontend');
  });

  it('handles edge cases: empty input, all checked boxes, bare lists, and duplicate keys', () => {
    expect(parseMilestoneMarkdown('   \n\t\n  ')).toEqual([]);
    expect(parseMilestoneMarkdown('- [x] Done 1\n- [X] Done 2')).toEqual([]);

    const includedCompleted = parseMilestoneMarkdown('- [x] Done 1', {
      includeCompleted: true,
    });
    expect(includedCompleted).toHaveLength(1);
    expect(includedCompleted[0]?.title).toBe('Done 1');

    const bare = parseMilestoneMarkdown('- [ ] First fix\n- [ ] Second fix');
    expect(bare).toHaveLength(2);
    expect(bare.map((t) => t.title)).toEqual(['First fix', 'Second fix']);

    const dupHeadings = parseMilestoneMarkdown(`
## TASK-1.1: Alpha
Body A
## TASK-1.1: Beta
Body B
`);
    expect(dupHeadings.map((t) => t.key)).toEqual(['TASK-1.1', 'TASK-1.1-2']);

    const plainSections = parseMilestoneMarkdown(`
# Milestone 8
## CSV Importer
Parse bank CSV statements.
## Reconciliation View
Match imported rows against existing entries.
`);
    expect(plainSections).toHaveLength(2);
    expect(plainSections.map((t) => t.title)).toEqual(['CSV Importer', 'Reconciliation View']);
  });
});

describe('BatchDispatcher', () => {
  function setupStores() {
    const key = randomBytes(32);
    const repoStore = new InMemoryRepoStore(key);
    const sessionStore = new InMemorySessionStore();
    return { repoStore, sessionStore, key };
  }

  function createDelayedOrchestrator(
    sessionStore: InMemorySessionStore,
    delayMs = 20,
  ) {
    let activeCount = 0;
    let maxObservedConcurrent = 0;
    const dispatchedCalls: Array<{ sessionId: string; input?: ExecuteAutopilotInput }> = [];
    const activePromises = new Map<string, Promise<void>>();

    const orchestrator: BatchSessionOrchestrator = {
      async executeInAutopilot(sessionId, input): Promise<SendMessageResult> {
        dispatchedCalls.push({ sessionId, input });
        const running = (await sessionStore.update(sessionId, { status: 'running' }))!;
        const msg = await sessionStore.appendMessage({
          sessionId,
          role: 'user',
          content: input?.prompt ?? '[Execute in Autopilot]',
        });

        activeCount += 1;
        if (activeCount > maxObservedConcurrent) {
          maxObservedConcurrent = activeCount;
        }

        const p = new Promise<void>((resolve) => {
          setTimeout(async () => {
            await sessionStore.update(sessionId, { status: 'idle' });
            activeCount -= 1;
            activePromises.delete(sessionId);
            resolve();
          }, delayMs);
        });
        activePromises.set(sessionId, p);

        return {
          message: msg,
          queued: false,
          turnId: `turn-${sessionId.slice(0, 8)}`,
          session: running,
        };
      },
      async waitForSessionIdle(sessionId) {
        const pending = activePromises.get(sessionId);
        if (pending) {
          await pending;
        }
      },
    };

    return {
      orchestrator,
      dispatchedCalls,
      getMaxObservedConcurrent: () => maxObservedConcurrent,
    };
  }

  it('spawns parallel child sessions for GitHub issues with unique branches and spec.md artifacts', async () => {
    const { repoStore, sessionStore } = setupStores();
    const repo = await repoStore.create({
      name: 'Budget App',
      cloneUrl: 'https://github.com/ckingdon/budget-app.git',
      defaultBranch: 'main',
    });

    const mock = createDelayedOrchestrator(sessionStore, 10);
    const dispatcher = new BatchDispatcher({
      sessionStore,
      repoStore,
      sessionOrchestrator: mock.orchestrator,
    });

    const result = await dispatcher.dispatchBatch(repo.id, {
      mode: 'issues',
      routingOverride: 'local-fast',
      homelabContextEnabled: true,
      shipPolicy: { mode: 'pr_only', requireCiPass: true },
      issues: [
        {
          number: 12,
          title: 'Add CSV Importer',
          body: 'Support Chase and Amex CSV files.',
          labels: ['feature'],
          milestone: 'Milestone 5',
          htmlUrl: 'https://github.com/ckingdon/budget-app/issues/12',
        },
        {
          number: 15,
          title: 'Fix Split Transaction Rounding',
          body: 'Ensure penny remainders allocate cleanly.',
          labels: ['bug'],
          milestone: 'Milestone 5',
          htmlUrl: 'https://github.com/ckingdon/budget-app/issues/15',
        },
      ],
    });

    expect(result.batchId).toMatch(/^batch-[a-f0-9]{8}$/);
    expect(result.parentSessionId).toBeTruthy();
    expect(result.sessions).toHaveLength(2);

    const parent = await sessionStore.getById(result.parentSessionId);
    expect(parent).not.toBeNull();
    expect(parent?.branchName).toBeNull();
    const parentPlan = await sessionStore.getArtifact(result.parentSessionId, 'plan.md');
    expect(parentPlan?.content).toContain(result.batchId);

    const branches = result.sessions.map((s) => s.branchName);
    expect(new Set(branches).size).toBe(2);
    expect(branches[0]).toBe('mesh/issue-12-add-csv-importer');
    expect(branches[1]).toBe('mesh/issue-15-fix-split-transaction-rounding');

    for (const child of result.sessions) {
      expect(child.parentSessionId).toBe(result.parentSessionId);
      expect(child.mode).toBe('autopilot');
      expect(child.phase).toBe('implement');
      expect(child.routingOverride).toBe('local-fast');
      expect(child.homelabContextEnabled).toBe(true);
      expect(child.shipPolicy).toEqual({ mode: 'pr_only', requireCiPass: true });

      const spec = await sessionStore.getArtifact(child.id, 'spec.md');
      expect(spec).not.toBeNull();
      expect(spec?.kind).toBe('spec');
    }

    const firstSpec = await sessionStore.getArtifact(result.sessions[0]!.id, 'spec.md');
    expect(firstSpec?.content).toContain('# Issue #12: Add CSV Importer');
    expect(firstSpec?.content).toContain('Support Chase and Amex CSV files.');

    await dispatcher.waitForBatchIdle(result.batchId);
    expect(mock.dispatchedCalls).toHaveLength(2);
  });

  it('parses milestone markdown and enforces bounded concurrency fan-out', async () => {
    const { repoStore, sessionStore } = setupStores();
    const repo = await repoStore.create({
      name: 'Budget App',
      cloneUrl: 'https://github.com/ckingdon/budget-app.git',
    });

    const mock = createDelayedOrchestrator(sessionStore, 25);
    const dispatcher = new BatchDispatcher({
      sessionStore,
      repoStore,
      sessionOrchestrator: mock.orchestrator,
      defaultMaxConcurrency: 2,
    });

    const markdown = `
# Milestone 7: Dashboard Polish
- [ ] Task A: Add budget progress bars
- [ ] Task B: Add category trend sparklines
- [ ] Task C: Add recurring bills calendar
- [ ] Task D: Add export to PDF button
- [ ] Task E: Add mobile swipe actions
`;

    const result = await dispatcher.dispatchBatch(repo.id, {
      mode: 'milestone_markdown',
      markdown,
      maxConcurrency: 2,
      routingOverride: 'workhorse',
    });

    expect(result.sessions).toHaveLength(5);

    // First 2 should be running immediately; remaining 3 should be queued
    expect(result.sessions.slice(0, 2).every((s) => s.status === 'running')).toBe(true);
    expect(result.sessions.slice(2).every((s) => s.status === 'queued')).toBe(true);

    // All branches unique and prefixed with mesh/batch-
    const branches = result.sessions.map((s) => s.branchName ?? '');
    expect(new Set(branches).size).toBe(5);
    for (const b of branches) {
      expect(b.startsWith('mesh/batch-')).toBe(true);
    }

    await dispatcher.waitForBatchIdle(result.batchId);

    // Bounded concurrency strictly respected
    expect(mock.dispatchedCalls).toHaveLength(5);
    expect(mock.getMaxObservedConcurrent()).toBeLessThanOrEqual(2);
    expect(mock.getMaxObservedConcurrent()).toBe(2);

    // All child sessions completed and returned to idle
    for (const child of result.sessions) {
      const latest = await sessionStore.getById(child.id);
      expect(latest?.status).toBe('idle');
    }
  });

  it('supports autoStart=false and reusing an existing parentSessionId', async () => {
    const { repoStore, sessionStore } = setupStores();
    const repo = await repoStore.create({
      name: 'Budget App',
      cloneUrl: 'https://github.com/ckingdon/budget-app.git',
    });

    const existingParent = await sessionStore.create({
      repoId: repo.id,
      title: 'Existing Coordinator Session',
      mode: 'interactive',
      phase: 'triage',
      status: 'idle',
    });

    const mock = createDelayedOrchestrator(sessionStore, 5);
    const dispatcher = new BatchDispatcher({
      sessionStore,
      repoStore,
      sessionOrchestrator: mock.orchestrator,
    });

    const result = await dispatcher.dispatchBatch(repo.id, {
      mode: 'milestone_markdown',
      parentSessionId: existingParent.id,
      autoStart: false,
      markdown: '## TASK-1.1: First\nDetails\n## TASK-1.2: Second\nMore details',
    });

    expect(result.parentSessionId).toBe(existingParent.id);
    expect(result.sessions).toHaveLength(2);
    expect(result.sessions.every((s) => s.status === 'idle')).toBe(true);
    expect(mock.dispatchedCalls).toHaveLength(0);
  });

  it('throws appropriate errors for missing repo, missing parent, or empty markdown', async () => {
    const { repoStore, sessionStore } = setupStores();
    const repo = await repoStore.create({
      name: 'Test Repo',
      cloneUrl: 'https://github.com/o/r.git',
    });
    const mock = createDelayedOrchestrator(sessionStore, 5);
    const dispatcher = new BatchDispatcher({
      sessionStore,
      repoStore,
      sessionOrchestrator: mock.orchestrator,
    });

    await expect(
      dispatcher.dispatchBatch('missing-repo', {
        mode: 'issues',
        issues: [{ number: 1, title: 'A' }],
      }),
    ).rejects.toThrow(RepoNotFoundError);

    await expect(
      dispatcher.dispatchBatch(repo.id, {
        mode: 'milestone_markdown',
        markdown: '   ',
      }),
    ).rejects.toThrow(EmptyBatchError);

    await expect(
      dispatcher.dispatchBatch(repo.id, {
        mode: 'issues',
        parentSessionId: 'nonexistent-parent',
        issues: [{ number: 1, title: 'A' }],
      }),
    ).rejects.toThrow(SessionNotFoundError);
  });
});

describe('registerBatchRoutes', () => {
  it('exposes GET /api/repos/:repoId/issues and POST /api/repos/:repoId/batch-sessions', async () => {
    const config = loadConfig(
      {
        NODE_ENV: 'test',
        MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
        STATIC_API_KEY: 'batch-test-key',
        RUNNER_SHARED_SECRET: 'runner-secret',
      },
      { warn: () => {} },
    );

    const mockFetch: typeof fetch = vi.fn(async () =>
      createJsonResponse([
        {
          number: 7,
          title: 'Implement dark mode',
          body: 'Respect prefers-color-scheme.',
          labels: [{ name: 'ui' }],
          milestone: { title: 'M5' },
          html_url: 'https://github.com/ckingdon/budget-app/issues/7',
        },
        {
          number: 8,
          title: 'PR should be omitted',
          body: '',
          labels: [],
          milestone: null,
          html_url: 'https://github.com/ckingdon/budget-app/pull/8',
          pull_request: {},
        },
      ]),
    );

    const sessionStore = new InMemorySessionStore();
    const repoStore = new InMemoryRepoStore(config.masterEncryptionKey);
    const batchDispatcher = new BatchDispatcher({
      sessionStore,
      repoStore,
      sessionOrchestrator: {
        async executeInAutopilot(sessionId) {
          const updated = (await sessionStore.update(sessionId, {
            status: 'running',
          })) as SessionDto;
          const msg = await sessionStore.appendMessage({
            sessionId,
            role: 'user',
            content: '[Execute in Autopilot]',
          });
          return {
            message: msg,
            queued: false,
            turnId: `turn-${sessionId.slice(0, 6)}`,
            session: updated,
          };
        },
      },
    });
    const app = await buildApp({
      config,
      sessionStore,
      repoStore,
      batchDispatcher,
      batchFetchFn: mockFetch,
    });

    try {
      const headers = { Authorization: 'Bearer batch-test-key' };

      const createRepoRes = await app.inject({
        method: 'POST',
        url: '/api/repos',
        headers,
        payload: {
          name: 'Budget App',
          cloneUrl: 'https://github.com/ckingdon/budget-app.git',
          githubPat: 'ghp_repo_token',
        },
      });
      expect(createRepoRes.statusCode).toBe(201);
      const { repo } = createRepoRes.json() as { repo: { id: string } };

      // 1. GET /api/repos/:repoId/issues
      const issuesRes = await app.inject({
        method: 'GET',
        url: `/api/repos/${repo.id}/issues?label=ui&milestone=M5`,
        headers,
      });
      expect(issuesRes.statusCode).toBe(200);
      const issuesBody = issuesRes.json() as { issues: Array<{ number: number; title: string }> };
      expect(issuesBody.issues).toHaveLength(1);
      expect(issuesBody.issues[0]?.number).toBe(7);

      // 2. POST /api/repos/:repoId/batch-sessions (issues mode)
      const batchRes = await app.inject({
        method: 'POST',
        url: `/api/repos/${repo.id}/batch-sessions`,
        headers,
        payload: {
          mode: 'issues',
          issues: issuesBody.issues,
          routingOverride: 'local-fast',
          autoStart: true,
        },
      });
      expect(batchRes.statusCode).toBe(201);
      const batchBody = batchRes.json() as {
        batchId: string;
        parentSessionId: string;
        sessions: SessionDto[];
      };
      expect(batchBody.batchId).toMatch(/^batch-/);
      expect(batchBody.sessions).toHaveLength(1);
      expect(batchBody.sessions[0]?.branchName).toBe('mesh/issue-7-implement-dark-mode');
      expect(batchBody.sessions[0]?.status).toBe('running');

      await batchDispatcher.waitForBatchIdle(batchBody.batchId);

      // 3. Validation error when neither markdown nor tasks provided
      const badRes = await app.inject({
        method: 'POST',
        url: `/api/repos/${repo.id}/batch-sessions`,
        headers,
        payload: {
          mode: 'milestone_markdown',
        },
      });
      expect(badRes.statusCode).toBe(400);

      // 4. Unknown repo returns 404
      const missingRes = await app.inject({
        method: 'GET',
        url: '/api/repos/does-not-exist/issues',
        headers,
      });
      expect(missingRes.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
