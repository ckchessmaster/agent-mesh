import type {
  ShipPipelineJob,
  ShipRunStatus,
} from '@agentmesh/shared';
import type { ShipRunDto } from '../api/types';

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

export interface ShipStageSummary {
  badge: string;
  summary: string;
  detail: string | null;
  tone: 'indigo' | 'emerald' | 'amber' | 'rose';
  spinning: boolean;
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

export function summarizeShipStage(run: ShipRunDto): ShipStageSummary {
  switch (run.status) {
    case 'pending':
    case 'pushing':
      return {
        badge: 'Pushing',
        summary: 'Pushing branch',
        detail: run.branchName || null,
        tone: 'indigo',
        spinning: true,
      };

    case 'pr_open':
      return {
        badge: 'PR Open',
        summary: run.prNumber ? `PR #${run.prNumber}` : 'Opening PR',
        detail: null,
        tone: 'indigo',
        spinning: true,
      };

    case 'ci_running': {
      const checks = run.pipelineDetails?.prChecks ?? [];
      const completed = checks.filter((j) => j.status === 'completed').length;
      const { job, stepName } = findActiveJobAndStep(checks);
      const badge = checks.length > 0 ? `CI ${completed}/${checks.length}` : 'CI';
      return {
        badge,
        summary: job ? `${badge} · ${job.name}` : 'CI running',
        detail: stepName,
        tone: 'indigo',
        spinning: true,
      };
    }

    case 'ci_fixing':
      return {
        badge: 'CI Fix',
        summary: `Fixing CI (${run.ciFixAttempts})`,
        detail: run.prNumber ? `PR #${run.prNumber}` : null,
        tone: 'amber',
        spinning: true,
      };

    case 'pr_reviewing':
      return {
        badge: 'PR Review',
        summary: run.prNumber ? `Reviewing PR #${run.prNumber}` : 'Reviewing PR',
        detail: run.reviewSessionId ? 'Attached reviewer session' : null,
        tone: 'indigo',
        spinning: true,
      };

    case 'pr_review_fixing':
      return {
        badge: 'Review Fix',
        summary: `Fixing review findings (${run.reviewFixAttempts ?? 0})`,
        detail: run.prNumber ? `PR #${run.prNumber}` : null,
        tone: 'amber',
        spinning: true,
      };

    case 'merging':
      return {
        badge: 'Merging',
        summary: run.prNumber ? `Merging #${run.prNumber}` : 'Merging PR',
        detail: null,
        tone: 'indigo',
        spinning: true,
      };

    case 'releasing': {
      const wfStatus = run.pipelineDetails?.releaseWorkflowStatus;
      const runs = run.pipelineDetails?.releaseWorkflowRuns ?? [];
      const allJobs = runs.flatMap((r) => r.jobs ?? []);
      if (!run.releaseTag) {
        if (run.pipelineDetails?.releaseCoalescedIntoRunId) {
          return {
            badge: 'Queued',
            summary: 'Coalesced into release',
            detail: run.pipelineDetails?.releaseQueuedBehindTag ?? null,
            tone: 'indigo',
            spinning: true,
          };
        }
        if (run.pipelineDetails?.releaseWorkflowStatus === 'waiting_for_release') {
          const behindTag = run.pipelineDetails?.releaseQueuedBehindTag;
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
      if (allJobs.length > 0) {
        const completed = allJobs.filter((j) => j.status === 'completed').length;
        const { job, stepName } = findActiveJobAndStep(allJobs);
        const badge = `Release ${completed}/${allJobs.length}`;
        return {
          badge,
          summary: job ? `${badge} · ${job.name}` : `Release ${run.releaseTag}`,
          detail: stepName ?? run.releaseTag,
          tone: 'indigo',
          spinning: true,
        };
      }
      if (wfStatus === 'discovering') {
        return {
          badge: 'Release',
          summary: `Watching ${run.releaseTag}`,
          detail: 'Discovering workflows…',
          tone: 'indigo',
          spinning: true,
        };
      }
      return {
        badge: 'Release',
        summary: `Releasing ${run.releaseTag}`,
        detail: runs[0]?.name ?? null,
        tone: 'indigo',
        spinning: true,
      };
    }

    case 'failed':
      return {
        badge: 'Failed',
        summary: run.releaseTag ? 'Release failed' : 'Ship failed',
        detail: run.lastError ?? run.error ?? null,
        tone: 'rose',
        spinning: false,
      };

    case 'completed': {
      if (run.pipelineDetails?.releaseSkipped) {
        return {
          badge: 'Done',
          summary: run.mergedAt
            ? `Merged${run.prNumber ? ` #${run.prNumber}` : ''} (release skipped)`
            : 'Release skipped',
          detail: run.releaseTag ? `Skipped ${run.releaseTag}` : null,
          tone: 'emerald',
          spinning: false,
        };
      }
      return {
        badge: 'Done',
        summary: run.releaseTag
          ? `Released ${run.releaseTag}`
          : run.mergedAt
            ? `Merged${run.prNumber ? ` #${run.prNumber}` : ''}`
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
