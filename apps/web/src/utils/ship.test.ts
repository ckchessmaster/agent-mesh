import { describe, expect, it } from 'vitest';
import type { DashboardActiveShip, DashboardShippingBreakdown, ShipRunDto } from '../api/types';
import {
  computeShipStepState,
  formatPipelineDuration,
  formatShippingBreakdown,
  isActiveShipRunStatus,
  shipStageToneClasses,
  summarizeActiveShipStage,
  summarizeShipStage,
} from './ship';

function makeRun(overrides: Partial<ShipRunDto> = {}): ShipRunDto {
  return {
    id: 'ship-1',
    sessionId: 'sess-1',
    branchName: 'agentmesh/test',
    ciStatus: 'passing',
    ciFixAttempts: 0,
    status: 'ci_running',
    updatedAt: '2026-12-11T03:00:00.000Z',
    ...overrides,
  };
}

describe('ship UI helpers', () => {
  it('keeps Released active (never done) while status is releasing even when releaseTag is populated', () => {
    const releasingRun = makeRun({
      status: 'releasing',
      prNumber: 42,
      mergedAt: '2026-12-11T03:01:00.000Z',
      releaseTag: 'v3.19.0',
      pipelineDetails: {
        prChecks: [],
        releaseWorkflowStatus: 'running',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
      },
    });

    expect(computeShipStepState(releasingRun, 'pr')).toBe('done');
    expect(computeShipStepState(releasingRun, 'ci')).toBe('done');
    expect(computeShipStepState(releasingRun, 'merged')).toBe('done');
    expect(computeShipStepState(releasingRun, 'release_pipeline')).toBe('active');
    expect(computeShipStepState(releasingRun, 'released')).toBe('active');

    const completedRun = makeRun({
      status: 'completed',
      prNumber: 42,
      mergedAt: '2026-12-11T03:01:00.000Z',
      releaseTag: 'v3.19.0',
      releaseUrl: 'https://github.com/org/repo/releases/tag/v3.19.0',
      pipelineDetails: {
        prChecks: [],
        releaseWorkflowStatus: 'passing',
        releaseWorkflowRuns: [],
        releasePublished: true,
        releaseDraft: false,
      },
    });
    expect(computeShipStepState(completedRun, 'release_pipeline')).toBe('done');
    expect(computeShipStepState(completedRun, 'released')).toBe('done');

    const failedReleaseRun = makeRun({
      status: 'failed',
      prNumber: 42,
      mergedAt: '2026-12-11T03:01:00.000Z',
      releaseTag: 'v3.19.0',
      pipelineDetails: {
        prChecks: [],
        releaseWorkflowStatus: 'failing',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
      },
    });
    expect(computeShipStepState(failedReleaseRun, 'release_pipeline')).toBe('failed');
    expect(computeShipStepState(failedReleaseRun, 'released')).toBe('failed');
  });

  it('summarizes active CI and Release stages with job and step detail', () => {
    const ciRun = makeRun({
      status: 'ci_running',
      ciStatus: 'pending',
      pipelineDetails: {
        prChecks: [
          {
            id: 1,
            name: 'Lint',
            status: 'completed',
            conclusion: 'success',
            steps: [],
          },
          {
            id: 2,
            name: 'Typecheck, Build & Test',
            status: 'in_progress',
            conclusion: null,
            steps: [
              { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
              { number: 2, name: 'Run Vitest', status: 'in_progress', conclusion: null },
            ],
          },
        ],
        releaseWorkflowStatus: 'none',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
      },
    });

    const ciSummary = summarizeShipStage(ciRun);
    expect(ciSummary.badge).toBe('CI 1/2');
    expect(ciSummary.summary).toBe('CI 1/2 · Typecheck, Build & Test');
    expect(ciSummary.detail).toBe('Run Vitest');
    expect(ciSummary.spinning).toBe(true);

    const releaseRun = makeRun({
      status: 'releasing',
      releaseTag: 'v3.19.0',
      pipelineDetails: {
        prChecks: [],
        releaseWorkflowStatus: 'running',
        releaseWorkflowRuns: [
          {
            id: 9001,
            name: 'Release',
            status: 'in_progress',
            conclusion: null,
            jobs: [
              {
                id: 301,
                name: 'publish-containers-and-helm',
                status: 'in_progress',
                conclusion: null,
                steps: [
                  {
                    number: 1,
                    name: 'Build & Push Server Image',
                    status: 'in_progress',
                    conclusion: null,
                  },
                ],
              },
              {
                id: 302,
                name: 'build-windows-runner',
                status: 'queued',
                conclusion: null,
                steps: [],
              },
            ],
          },
        ],
        releasePublished: false,
        releaseDraft: false,
      },
    });

    const relSummary = summarizeShipStage(releaseRun);
    expect(relSummary.badge).toBe('Release 0/2');
    expect(relSummary.summary).toBe('Release 0/2 · publish-containers-and-helm');
    expect(relSummary.detail).toBe('Build & Push Server Image');

    expect(isActiveShipRunStatus('releasing')).toBe(true);
    expect(isActiveShipRunStatus('completed')).toBe(false);
    expect(isActiveShipRunStatus('failed')).toBe(false);

    expect(
      formatPipelineDuration('2026-12-11T03:00:00.000Z', '2026-12-11T03:03:45.000Z'),
    ).toBe('3m 45s');
    expect(
      formatPipelineDuration('2026-12-11T03:00:00.000Z', '2026-12-11T03:00:12.000Z'),
    ).toBe('12s');
  });

  it('handles releaseSkipped on completed merged-only ship runs', () => {
    const skippedRun = makeRun({
      status: 'completed',
      prNumber: 201,
      mergedAt: '2026-12-17T00:02:00.000Z',
      releaseTag: 'v1.8.2',
      pipelineDetails: {
        prHeadSha: null,
        prChecks: [],
        releaseTargetSha: null,
        releaseTaggedAt: null,
        releaseWorkflowStatus: 'failing',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
        releaseSkipped: true,
        updatedAt: '2026-12-17T00:03:00.000Z',
      },
    });

    expect(computeShipStepState(skippedRun, 'merged')).toBe('done');
    expect(computeShipStepState(skippedRun, 'release_pipeline')).toBe('idle');
    expect(computeShipStepState(skippedRun, 'released')).toBe('idle');

    const summary = summarizeShipStage(skippedRun);
    expect(summary.summary).toBe('Merged #201 (release skipped)');
    expect(summary.detail).toBe('Skipped v1.8.2');
    expect(summary.tone).toBe('emerald');
  });
});

describe('queued release stage summaries', () => {
  it('shows a Queued badge for coalesced releasing runs folded into another release', () => {
    const coalescedRun = makeRun({
      status: 'releasing',
      prNumber: 202,
      mergedAt: '2026-12-28T00:01:00.000Z',
      pipelineDetails: {
        prChecks: [],
        releaseWorkflowStatus: 'running',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
        releaseCoalescedIntoRunId: 'ship-leader',
        releaseQueuedBehindTag: 'v3.20.0',
      },
    });

    const summary = summarizeShipStage(coalescedRun);
    expect(summary.badge).toBe('Queued');
    expect(summary.summary).toBe('Coalesced into release');
    expect(summary.detail).toBe('v3.20.0');
    expect(summary.tone).toBe('indigo');
    expect(summary.spinning).toBe(true);
  });

  it('shows a Queued badge while waiting for an in-flight release on the same repo', () => {
    const waitingRun = makeRun({
      status: 'releasing',
      prNumber: 203,
      mergedAt: '2026-12-28T00:01:00.000Z',
      pipelineDetails: {
        prChecks: [],
        releaseWorkflowStatus: 'waiting_for_release',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
        releaseQueuedBehindRunId: 'ship-leader',
        releaseQueuedBehindTag: 'v3.20.0',
      },
    });

    const summary = summarizeShipStage(waitingRun);
    expect(summary.badge).toBe('Queued');
    expect(summary.summary).toBe('Waiting for v3.20.0');
    expect(summary.detail).toBe('Will coalesce after it finishes');

    // Without a known tag yet, fall back to the generic waiting copy
    const waitingNoTag = makeRun({
      status: 'releasing',
      pipelineDetails: {
        prChecks: [],
        releaseWorkflowStatus: 'waiting_for_release',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
        releaseQueuedBehindRunId: 'ship-leader',
        releaseQueuedBehindTag: null,
      },
    });
    const fallback = summarizeShipStage(waitingNoTag);
    expect(fallback.badge).toBe('Queued');
    expect(fallback.summary).toBe('Waiting for active release');
  });

  it('still shows Tagging for an untagged releasing run with no queue pointers', () => {
    const taggingRun = makeRun({
      status: 'releasing',
      pipelineDetails: {
        prChecks: [],
        releaseWorkflowStatus: 'none',
        releaseWorkflowRuns: [],
        releasePublished: false,
        releaseDraft: false,
      },
    });
    const summary = summarizeShipStage(taggingRun);
    expect(summary.badge).toBe('Tagging');
    expect(summary.summary).toBe('Tagging release…');
  });
});

/**
 * Mirrors the server's `buildDashboardActiveShip` projection so the parity test
 * below compares the Dashboard card against the TopBar pill for the same run.
 */
function activeShipFromRun(run: ShipRunDto): DashboardActiveShip {
  const prChecks = run.pipelineDetails?.prChecks ?? [];
  const releaseJobs = (run.pipelineDetails?.releaseWorkflowRuns ?? []).flatMap(
    (r) => r.jobs ?? [],
  );
  const jobs =
    run.status === 'releasing' ? releaseJobs : run.status === 'ci_running' ? prChecks : [];
  const activeJob =
    jobs.find((j) => j.status === 'in_progress') ??
    jobs.find((j) => j.status !== 'completed') ??
    null;
  const activeStep = activeJob?.steps.find((s) => s.status === 'in_progress') ?? null;
  return {
    id: run.id,
    status: run.status,
    branchName: run.branchName,
    prNumber: run.prNumber ?? null,
    prUrl: run.prUrl ?? null,
    ciStatus: run.ciStatus,
    ciFixAttempts: run.ciFixAttempts,
    reviewFixAttempts: run.reviewFixAttempts ?? 0,
    ciChecksTotal: prChecks.length,
    ciChecksCompleted: prChecks.filter((j) => j.status === 'completed').length,
    releaseJobsTotal: releaseJobs.length,
    releaseJobsCompleted: releaseJobs.filter((j) => j.status === 'completed').length,
    activeJobName: activeJob?.name ?? null,
    activeStepName: activeStep?.name ?? null,
    releaseTag: run.releaseTag ?? null,
    releaseWorkflowStatus: run.pipelineDetails?.releaseWorkflowStatus ?? 'none',
    releaseQueuedBehindTag: run.pipelineDetails?.releaseQueuedBehindTag ?? null,
    releaseCoalescedIntoRunId: run.pipelineDetails?.releaseCoalescedIntoRunId ?? null,
    lastError: run.lastError ?? run.error ?? null,
    review: run.reviewSessionId
      ? {
          sessionId: run.reviewSessionId,
          status: 'running',
          providerName: null,
          lastActivityAt: '2026-12-29T12:00:00.000Z',
        }
      : null,
  };
}

function makeActiveShip(overrides: Partial<DashboardActiveShip> = {}): DashboardActiveShip {
  return {
    id: 'ship-1',
    status: 'ci_running',
    branchName: 'agentmesh/test',
    prNumber: null,
    prUrl: null,
    ciStatus: 'unknown',
    ciFixAttempts: 0,
    reviewFixAttempts: 0,
    ciChecksTotal: 0,
    ciChecksCompleted: 0,
    releaseJobsTotal: 0,
    releaseJobsCompleted: 0,
    activeJobName: null,
    activeStepName: null,
    releaseTag: null,
    releaseWorkflowStatus: 'none',
    releaseQueuedBehindTag: null,
    releaseCoalescedIntoRunId: null,
    lastError: null,
    review: null,
    ...overrides,
  };
}

describe('summarizeActiveShipStage', () => {
  it('renders pushing / pr_open stages', () => {
    expect(summarizeActiveShipStage(makeActiveShip({ status: 'pushing' })).badge).toBe('Pushing');
    expect(
      summarizeActiveShipStage(makeActiveShip({ status: 'pushing' })).detail,
      'agentmesh/test',
    ).toBe('agentmesh/test');
    expect(summarizeActiveShipStage(makeActiveShip({ status: 'pr_open', prNumber: 42 }))).toEqual({
      badge: 'PR Open',
      summary: 'PR #42',
      detail: null,
      tone: 'indigo',
      spinning: true,
    });
  });

  it('renders CI progress with check counts and the active step', () => {
    expect(summarizeActiveShipStage(makeActiveShip({ status: 'ci_running' }))).toEqual({
      badge: 'CI',
      summary: 'CI running',
      detail: null,
      tone: 'indigo',
      spinning: true,
    });
    expect(
      summarizeActiveShipStage(
        makeActiveShip({
          status: 'ci_running',
          ciChecksTotal: 4,
          ciChecksCompleted: 2,
          activeJobName: 'Build',
          activeStepName: 'Run vitest',
        }),
      ),
    ).toEqual({
      badge: 'CI 2/4',
      summary: 'CI 2/4 · Build',
      detail: 'Run vitest',
      tone: 'indigo',
      spinning: true,
    });
  });

  it('renders fix stages in amber with the PR number as detail', () => {
    expect(
      summarizeActiveShipStage(
        makeActiveShip({ status: 'ci_fixing', ciFixAttempts: 2, prNumber: 42 }),
      ),
    ).toEqual({
      badge: 'CI Fix',
      summary: 'Fixing CI (2)',
      detail: 'PR #42',
      tone: 'amber',
      spinning: true,
    });
    expect(
      summarizeActiveShipStage(
        makeActiveShip({ status: 'pr_review_fixing', reviewFixAttempts: 1, prNumber: 42 }),
      ),
    ).toEqual({
      badge: 'Review Fix',
      summary: 'Fixing review findings (1)',
      detail: 'PR #42',
      tone: 'amber',
      spinning: true,
    });
  });

  it('renders review, merge, and releasing stages', () => {
    expect(
      summarizeActiveShipStage(
        makeActiveShip({ status: 'pr_reviewing', prNumber: 42, review: null }),
      ),
    ).toEqual({
      badge: 'PR Review',
      summary: 'Reviewing PR #42',
      detail: null,
      tone: 'indigo',
      spinning: true,
    });
    expect(
      summarizeActiveShipStage(makeActiveShip({ status: 'merging', prNumber: 42 })).summary,
    ).toBe('Merging #42');

    expect(
      summarizeActiveShipStage(
        makeActiveShip({
          status: 'releasing',
          releaseTag: 'v1.8.2',
          releaseJobsTotal: 2,
          releaseJobsCompleted: 0,
          activeJobName: 'publish',
          activeStepName: 'Build image',
        }),
      ),
    ).toEqual({
      badge: 'Release 0/2',
      summary: 'Release 0/2 · publish',
      detail: 'Build image',
      tone: 'indigo',
      spinning: true,
    });

    expect(
      summarizeActiveShipStage(
        makeActiveShip({
          status: 'releasing',
          releaseWorkflowStatus: 'waiting_for_release',
          releaseQueuedBehindTag: 'v3.20.0',
        }),
      ).summary,
    ).toBe('Waiting for v3.20.0');

    expect(
      summarizeActiveShipStage(
        makeActiveShip({
          status: 'releasing',
          releaseTag: 'v1.8.2',
          releaseWorkflowStatus: 'discovering',
        }),
      ),
    ).toEqual({
      badge: 'Release',
      summary: 'Watching v1.8.2',
      detail: 'Discovering workflows…',
      tone: 'indigo',
      spinning: true,
    });
  });

  it('renders a failed ship run without a spinner', () => {
    expect(
      summarizeActiveShipStage(
        makeActiveShip({ status: 'failed', lastError: 'release workflow failed' }),
      ),
    ).toEqual({
      badge: 'Failed',
      summary: 'Ship failed',
      detail: 'release workflow failed',
      tone: 'rose',
      spinning: false,
    });
  });

  it('matches summarizeShipStage exactly for the same underlying ship run', () => {
    const runs: ShipRunDto[] = [
      makeRun({ status: 'pushing' }),
      makeRun({ status: 'pr_open', prNumber: 42 }),
      makeRun({ status: 'ci_running', ciStatus: 'pending' }),
      makeRun({
        status: 'ci_running',
        ciStatus: 'pending',
        pipelineDetails: {
          prChecks: [
            { id: 1, name: 'Lint', status: 'completed', conclusion: 'success', steps: [] },
            {
              id: 2,
              name: 'Typecheck, Build & Test',
              status: 'in_progress',
              conclusion: null,
              steps: [
                { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
                { number: 2, name: 'Run Vitest', status: 'in_progress', conclusion: null },
              ],
            },
          ],
          releaseWorkflowStatus: 'none',
          releaseWorkflowRuns: [],
          releasePublished: false,
          releaseDraft: false,
        },
      }),
      makeRun({ status: 'ci_fixing', ciFixAttempts: 2, prNumber: 7 }),
      makeRun({ status: 'pr_reviewing', prNumber: 42, reviewSessionId: 'sess-review' }),
      makeRun({ status: 'pr_review_fixing', reviewFixAttempts: 1, prNumber: 8 }),
      makeRun({ status: 'merging', prNumber: 9 }),
      makeRun({
        status: 'releasing',
        pipelineDetails: {
          prChecks: [],
          releaseWorkflowStatus: 'running',
          releaseWorkflowRuns: [],
          releasePublished: false,
          releaseDraft: false,
          releaseCoalescedIntoRunId: 'ship-leader',
          releaseQueuedBehindTag: 'v3.20.0',
        },
      }),
      makeRun({
        status: 'releasing',
        prNumber: 10,
        releaseTag: 'v1.8.2',
        pipelineDetails: {
          prChecks: [],
          releaseWorkflowStatus: 'running',
          releaseWorkflowRuns: [
            {
              id: 9001,
              name: 'Release',
              status: 'in_progress',
              conclusion: null,
              jobs: [
                {
                  id: 301,
                  name: 'publish-containers-and-helm',
                  status: 'in_progress',
                  conclusion: null,
                  steps: [
                    {
                      number: 1,
                      name: 'Build & Push Server Image',
                      status: 'in_progress',
                      conclusion: null,
                    },
                  ],
                },
                {
                  id: 302,
                  name: 'build-windows-runner',
                  status: 'queued',
                  conclusion: null,
                  steps: [],
                },
              ],
            },
          ],
          releasePublished: false,
          releaseDraft: false,
        },
      }),
      makeRun({ status: 'failed', lastError: 'boom', prNumber: 12 }),
    ];

    for (const run of runs) {
      expect(summarizeActiveShipStage(activeShipFromRun(run))).toEqual(summarizeShipStage(run));
    }
  });
});

describe('formatShippingBreakdown', () => {
  const zero: DashboardShippingBreakdown = {
    pushing: 0,
    ci: 0,
    reviewing: 0,
    fixing: 0,
    merging: 0,
    releasing: 0,
  };

  it('falls back to the static copy when missing or all zero', () => {
    expect(formatShippingBreakdown()).toBe('in CI/PR');
    expect(formatShippingBreakdown(zero)).toBe('in CI/PR');
  });

  it('joins only the non-zero buckets', () => {
    expect(formatShippingBreakdown({ ...zero, ci: 1 })).toBe('1 CI');
    expect(
      formatShippingBreakdown({ ...zero, ci: 1, reviewing: 1, fixing: 2 }),
    ).toBe('1 CI · 1 review · 2 fixing');
    expect(
      formatShippingBreakdown({
        pushing: 1,
        ci: 2,
        reviewing: 3,
        fixing: 4,
        merging: 5,
        releasing: 6,
      }),
    ).toBe('1 pushing · 2 CI · 3 review · 4 fixing · 5 merging · 6 releasing');
  });
});

describe('shipStageToneClasses', () => {
  it('maps each tone to distinct border/background/text classes', () => {
    expect(shipStageToneClasses('amber')).toContain('border-amber-600/45');
    expect(shipStageToneClasses('rose')).toContain('border-rose-600/45');
    expect(shipStageToneClasses('emerald')).toContain('border-emerald-600/45');
    expect(shipStageToneClasses('indigo')).toContain('border-indigo-600/45');
  });
});
