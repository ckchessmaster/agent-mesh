import type {
  ShipPipelineJob,
  ShipReleaseWorkflowState,
  ShipRunStatus,
} from '@agentmesh/shared';
import type { DashboardActiveShip, DashboardShippingBreakdown, ShipRunDto } from '../api/types';

export const SHIP_STEP_ORDER = [
  'pr',
  'ci',
  'review',
  'merged',
  'release_pipeline',
  'released',
] as const;

export type ShipStepKey = (typeof SHIP_STEP_ORDER)[number];
export type ShipStepVisualState = 'idle' | 'active' | 'done' | 'failed';

const ACTIVE_SHIP_STATUSES = new Set<string>([
  'pending',
  'pushing',
  'pr_open',
  'ci_running',
  'ci_fixing',
  'pr_reviewing',
  'pr_review_fixing',
  'merging',
  'releasing',
]);

export function isActiveShipRunStatus(status: ShipRunStatus | string | null | undefined): boolean {
  return Boolean(status && ACTIVE_SHIP_STATUSES.has(status));
}

export function formatPipelineDuration(
  startedAt?: string | null,
  completedAt?: string | null,
  nowMs = Date.now(),
): string | null {
  if (!startedAt) return null;
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  const endMs = completedAt ? Date.parse(completedAt) : nowMs;
  if (!Number.isFinite(endMs)) return null;

  const totalSeconds = Math.max(0, Math.round((endMs - startMs) / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) {
    return `${minutes}m ${seconds}s`;
  }
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return `${hours}h ${remMinutes}m`;
}

export function computeShipStepState(
  run: ShipRunDto | null,
  step: ShipStepKey,
): ShipStepVisualState {
  if (!run) return 'idle';
  const s = run.status;

  if (step === 'pr') {
    if (
      run.prNumber ||
      [
        'pr_open',
        'ci_running',
        'ci_fixing',
        'pr_reviewing',
        'pr_review_fixing',
        'merging',
        'releasing',
        'completed',
      ].includes(s)
    ) {
      return 'done';
    }
    if (['pending', 'pushing'].includes(s)) return 'active';
    return s === 'failed' ? 'failed' : 'idle';
  }

  if (step === 'ci') {
    if (
      run.ciStatus === 'passing' ||
      ['pr_reviewing', 'pr_review_fixing', 'merging', 'releasing', 'completed'].includes(s)
    ) {
      return 'done';
    }
    if (['pr_open', 'ci_running', 'ci_fixing'].includes(s)) return 'active';
    if (run.ciStatus === 'failing' || s === 'failed') return 'failed';
    return 'idle';
  }

  if (step === 'review') {
    if (s === 'pr_reviewing' || s === 'pr_review_fixing') return 'active';
    const reviewVerdict = run.pipelineDetails?.reviewVerdict;
    const reviewed = Boolean(
      reviewVerdict || run.pipelineDetails?.reviewSessionId || run.reviewSessionId,
    );
    if (['merging', 'releasing', 'completed'].includes(s)) {
      // A run that skipped review entirely (policy disabled) shows this step idle.
      return reviewed ? 'done' : 'idle';
    }
    if (
      s === 'failed' &&
      reviewed &&
      (reviewVerdict === 'request_changes' || reviewVerdict === 'comment')
    ) {
      return 'failed';
    }
    return 'idle';
  }

  if (step === 'merged') {
    if (run.mergedAt || ['releasing', 'completed'].includes(s)) return 'done';
    if (s === 'merging') return 'active';
    if (s === 'failed' && run.ciStatus === 'passing' && !run.releaseTag) return 'failed';
    return 'idle';
  }

  if (step === 'release_pipeline') {
    const wfStatus = run.pipelineDetails?.releaseWorkflowStatus;
    if (s === 'releasing') return 'active';
    if (s === 'completed' && run.pipelineDetails?.releaseSkipped) {
      return 'idle';
    }
    if (s === 'completed' && (wfStatus === 'passing' || Boolean(run.releaseTag))) {
      return 'done';
    }
    if (s === 'failed' && (wfStatus === 'failing' || Boolean(run.releaseTag))) {
      return 'failed';
    }
    return 'idle';
  }

  if (step === 'released') {
    if (s === 'completed' && Boolean(run.releaseTag) && !run.pipelineDetails?.releaseSkipped) {
      return 'done';
    }
    if (s === 'releasing') return 'active';
    if (s === 'failed' && Boolean(run.releaseTag)) return 'failed';
    return 'idle';
  }

  return 'idle';
}

export type ShipStageTone = 'indigo' | 'emerald' | 'amber' | 'rose';

export interface ShipStageSummary {
  badge: string;
  summary: string;
  detail: string | null;
  tone: ShipStageTone;
  spinning: boolean;
}

/** Shared amber/indigo/rose/emerald pill styling used by the TopBar and Dashboard. */
export function shipStageToneClasses(tone: ShipStageTone): string {
  switch (tone) {
    case 'rose':
      return 'border-rose-600/45 dark:border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-400 hover:bg-rose-500/25';
    case 'amber':
      return 'border-amber-600/45 dark:border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300 hover:bg-amber-500/25';
    case 'emerald':
      return 'border-emerald-600/45 dark:border-emerald-500/45 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/25';
    default:
      return 'border-indigo-600/45 dark:border-indigo-500/45 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/25';
  }
}

function findActiveJobAndStep(jobs: ShipPipelineJob[]): {
  job: ShipPipelineJob | null;
  stepName: string | null;
} {
  const activeJob =
    jobs.find((j) => j.status === 'in_progress') ??
    jobs.find((j) => j.status !== 'completed') ??
    null;
  if (!activeJob) return { job: null, stepName: null };
  const activeStep = activeJob.steps.find((st) => st.status === 'in_progress');
  return { job: activeJob, stepName: activeStep?.name ?? null };
}

export interface ShipStageProgress {
  total: number;
  completed: number;
  jobName: string | null;
  stepName: string | null;
}

function emptyStageProgress(): ShipStageProgress {
  return { total: 0, completed: 0, jobName: null, stepName: null };
}

function stageProgressFromJobs(jobs: ShipPipelineJob[]): ShipStageProgress {
  if (jobs.length === 0) return emptyStageProgress();
  const completed = jobs.filter((j) => j.status === 'completed').length;
  const { job, stepName } = findActiveJobAndStep(jobs);
  return { total: jobs.length, completed, jobName: job?.name ?? null, stepName };
}

/**
 * Normalized facts the stage summarizer needs. The chat TopBar adapts a full
 * `ShipRunDto` and the Dashboard Overview adapts the compact
 * `DashboardActiveShip` projection into this one shape, so the two surfaces can
 * never drift on badge, label, tone, or spinner.
 */
export interface ShipStageSource {
  status: ShipRunStatus;
  branchName: string;
  prNumber: number | null;
  ciFixAttempts: number;
  reviewFixAttempts: number;
  reviewerAttached: boolean;
  ciProgress: ShipStageProgress;
  releaseProgress: ShipStageProgress;
  releaseTag: string | null;
  releaseWorkflowStatus: ShipReleaseWorkflowState;
  releaseQueuedBehindTag: string | null;
  releaseCoalescedIntoRunId: string | null;
  releaseWorkflowName: string | null;
  releaseSkipped: boolean;
  mergedAt: string | null;
  lastError: string | null;
}

export function shipRunStageSource(run: ShipRunDto): ShipStageSource {
  const details = run.pipelineDetails ?? null;
  const releaseRuns = details?.releaseWorkflowRuns ?? [];
  return {
    status: run.status,
    branchName: run.branchName,
    prNumber: run.prNumber ?? null,
    ciFixAttempts: run.ciFixAttempts,
    reviewFixAttempts: run.reviewFixAttempts ?? 0,
    reviewerAttached: Boolean(run.reviewSessionId),
    ciProgress: stageProgressFromJobs(details?.prChecks ?? []),
    releaseProgress: stageProgressFromJobs(releaseRuns.flatMap((r) => r.jobs ?? [])),
    releaseTag: run.releaseTag ?? null,
    releaseWorkflowStatus: details?.releaseWorkflowStatus ?? 'none',
    releaseQueuedBehindTag: details?.releaseQueuedBehindTag ?? null,
    releaseCoalescedIntoRunId: details?.releaseCoalescedIntoRunId ?? null,
    releaseWorkflowName: releaseRuns[0]?.name ?? null,
    releaseSkipped: Boolean(details?.releaseSkipped),
    mergedAt: run.mergedAt ?? null,
    lastError: run.lastError ?? run.error ?? null,
  };
}

export function activeShipStageSource(ship: DashboardActiveShip): ShipStageSource {
  return {
    status: ship.status,
    branchName: ship.branchName,
    prNumber: ship.prNumber,
    ciFixAttempts: ship.ciFixAttempts,
    reviewFixAttempts: ship.reviewFixAttempts,
    // The projection only carries a reviewer once the attached child session has
    // been resolved, so the Dashboard claims one only when it can actually show it.
    reviewerAttached: Boolean(ship.review),
    ciProgress: {
      total: ship.ciChecksTotal,
      completed: ship.ciChecksCompleted,
      jobName: ship.activeJobName,
      stepName: ship.activeStepName,
    },
    releaseProgress: {
      total: ship.releaseJobsTotal,
      completed: ship.releaseJobsCompleted,
      jobName: ship.status === 'releasing' ? ship.activeJobName : null,
      stepName: ship.status === 'releasing' ? ship.activeStepName : null,
    },
    releaseTag: ship.releaseTag,
    releaseWorkflowStatus: ship.releaseWorkflowStatus,
    releaseQueuedBehindTag: ship.releaseQueuedBehindTag,
    releaseCoalescedIntoRunId: ship.releaseCoalescedIntoRunId,
    // Release workflow run names are not projected (the Dashboard surfaces the
    // release tag / queue state instead).
    releaseWorkflowName: null,
    releaseSkipped: false,
    mergedAt: null,
    lastError: ship.lastError,
  };
}

function summarizeStage(src: ShipStageSource): ShipStageSummary {
  switch (src.status) {
    case 'pending':
    case 'pushing':
      return {
        badge: 'Pushing',
        summary: 'Pushing branch',
        detail: src.branchName || null,
        tone: 'indigo',
        spinning: true,
      };

    case 'pr_open':
      return {
        badge: 'PR Open',
        summary: src.prNumber ? `PR #${src.prNumber}` : 'Opening PR',
        detail: null,
        tone: 'indigo',
        spinning: true,
      };

    case 'ci_running': {
      const badge =
        src.ciProgress.total > 0
          ? `CI ${src.ciProgress.completed}/${src.ciProgress.total}`
          : 'CI';
      return {
        badge,
        summary: src.ciProgress.jobName ? `${badge} · ${src.ciProgress.jobName}` : 'CI running',
        detail: src.ciProgress.stepName,
        tone: 'indigo',
        spinning: true,
      };
    }

    case 'ci_fixing':
      return {
        badge: 'CI Fix',
        summary: `Fixing CI (${src.ciFixAttempts})`,
        detail: src.prNumber ? `PR #${src.prNumber}` : null,
        tone: 'amber',
        spinning: true,
      };

    case 'pr_reviewing':
      return {
        badge: 'PR Review',
        summary: src.prNumber ? `Reviewing PR #${src.prNumber}` : 'Reviewing PR',
        detail: src.reviewerAttached ? 'Attached reviewer session' : null,
        tone: 'indigo',
        spinning: true,
      };

    case 'pr_review_fixing':
      return {
        badge: 'Review Fix',
        summary: `Fixing review findings (${src.reviewFixAttempts})`,
        detail: src.prNumber ? `PR #${src.prNumber}` : null,
        tone: 'amber',
        spinning: true,
      };

    case 'merging':
      return {
        badge: 'Merging',
        summary: src.prNumber ? `Merging #${src.prNumber}` : 'Merging PR',
        detail: null,
        tone: 'indigo',
        spinning: true,
      };

    case 'releasing': {
      if (!src.releaseTag) {
        if (src.releaseCoalescedIntoRunId) {
          return {
            badge: 'Queued',
            summary: 'Coalesced into release',
            detail: src.releaseQueuedBehindTag,
            tone: 'indigo',
            spinning: true,
          };
        }
        if (src.releaseWorkflowStatus === 'waiting_for_release') {
          const behindTag = src.releaseQueuedBehindTag;
          return {
            badge: 'Queued',
            summary: behindTag ? `Waiting for ${behindTag}` : 'Waiting for active release',
            detail: 'Will coalesce after it finishes',
            tone: 'indigo',
            spinning: true,
          };
        }
        return {
          badge: 'Tagging',
          summary: 'Tagging release…',
          detail: null,
          tone: 'indigo',
          spinning: true,
        };
      }
      if (src.releaseProgress.total > 0) {
        const badge = `Release ${src.releaseProgress.completed}/${src.releaseProgress.total}`;
        return {
          badge,
          summary: src.releaseProgress.jobName
            ? `${badge} · ${src.releaseProgress.jobName}`
            : `Release ${src.releaseTag}`,
          detail: src.releaseProgress.stepName ?? src.releaseTag,
          tone: 'indigo',
          spinning: true,
        };
      }
      if (src.releaseWorkflowStatus === 'discovering') {
        return {
          badge: 'Release',
          summary: `Watching ${src.releaseTag}`,
          detail: 'Discovering workflows…',
          tone: 'indigo',
          spinning: true,
        };
      }
      return {
        badge: 'Release',
        summary: `Releasing ${src.releaseTag}`,
        detail: src.releaseWorkflowName,
        tone: 'indigo',
        spinning: true,
      };
    }

    case 'failed':
      return {
        badge: 'Failed',
        summary: src.releaseTag ? 'Release failed' : 'Ship failed',
        detail: src.lastError,
        tone: 'rose',
        spinning: false,
      };

    case 'completed': {
      if (src.releaseSkipped) {
        return {
          badge: 'Done',
          summary: src.mergedAt
            ? `Merged${src.prNumber ? ` #${src.prNumber}` : ''} (release skipped)`
            : 'Release skipped',
          detail: src.releaseTag ? `Skipped ${src.releaseTag}` : null,
          tone: 'emerald',
          spinning: false,
        };
      }
      return {
        badge: 'Done',
        summary: src.releaseTag
          ? `Released ${src.releaseTag}`
          : src.mergedAt
            ? `Merged${src.prNumber ? ` #${src.prNumber}` : ''}`
            : 'Ship ready',
        detail: null,
        tone: 'emerald',
        spinning: false,
      };
    }

    case 'cancelled':
      return {
        badge: 'Cancelled',
        summary: 'Ship cancelled',
        detail: null,
        tone: 'amber',
        spinning: false,
      };
  }
}

export function summarizeShipStage(run: ShipRunDto): ShipStageSummary {
  return summarizeStage(shipRunStageSource(run));
}

export function summarizeActiveShipStage(ship: DashboardActiveShip): ShipStageSummary {
  return summarizeStage(activeShipStageSource(ship));
}

const SHIPPING_BREAKDOWN_LABELS: ReadonlyArray<[keyof DashboardShippingBreakdown, string]> = [
  ['pushing', 'pushing'],
  ['ci', 'CI'],
  ['reviewing', 'review'],
  ['fixing', 'fixing'],
  ['merging', 'merging'],
  ['releasing', 'releasing'],
];

/**
 * Compact "what is shipping right now" subtitle for the Shipping KPI card, e.g.
 * `1 CI · 1 review · 2 fixing`. Falls back to the previous static copy when the
 * breakdown is missing or everything is zero.
 */
export function formatShippingBreakdown(
  breakdown?: DashboardShippingBreakdown | null,
): string {
  if (!breakdown) return 'in CI/PR';
  const parts = SHIPPING_BREAKDOWN_LABELS.filter(([key]) => breakdown[key] > 0).map(
    ([key, label]) => `${breakdown[key]} ${label}`,
  );
  return parts.length > 0 ? parts.join(' · ') : 'in CI/PR';
}
