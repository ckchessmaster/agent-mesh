import { describe, expect, it } from 'vitest';
import type { ShipRunDto } from '../api/types';
import {
  computeShipStepState,
  formatPipelineDuration,
  isActiveShipRunStatus,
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
