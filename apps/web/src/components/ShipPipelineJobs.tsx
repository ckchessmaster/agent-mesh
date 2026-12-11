import { useState } from 'react';
import type { ShipPipelineJob, ShipWorkflowStep } from '@agentmesh/shared';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  Loader2,
  XCircle,
} from 'lucide-react';
import { formatPipelineDuration } from '../utils/ship';

const FAILING_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'startup_failure',
  'stale',
]);

function isFailing(status: string, conclusion: string | null | undefined): boolean {
  return status === 'completed' && Boolean(conclusion && FAILING_CONCLUSIONS.has(conclusion));
}

function isSkippedOrNeutral(status: string, conclusion: string | null | undefined): boolean {
  return status === 'completed' && (conclusion === 'skipped' || conclusion === 'neutral');
}

function StatusIcon({
  status,
  conclusion,
  sizeClass = 'h-3.5 w-3.5',
}: {
  status: string;
  conclusion?: string | null;
  sizeClass?: string;
}) {
  if (status === 'in_progress') {
    return <Loader2 className={`${sizeClass} shrink-0 animate-spin text-indigo-700 dark:text-indigo-400`} />;
  }
  if (isFailing(status, conclusion)) {
    return <XCircle className={`${sizeClass} shrink-0 text-rose-700 dark:text-rose-400`} />;
  }
  if (isSkippedOrNeutral(status, conclusion)) {
    return (
      <span
        className={`${sizeClass} inline-flex shrink-0 items-center justify-center`}
        title={conclusion ?? 'skipped'}
      >
        <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-muted)]" />
      </span>
    );
  }
  if (status === 'completed') {
    return <CheckCircle2 className={`${sizeClass} shrink-0 text-emerald-700 dark:text-emerald-400`} />;
  }
  return <Clock className={`${sizeClass} shrink-0 text-[var(--text-muted)]`} />;
}

function getJobKey(job: ShipPipelineJob, index: number): string {
  return job.id ? `id:${job.id}` : `idx:${index}:${job.name}`;
}

function formatStepHint(steps: ShipWorkflowStep[]): string | null {
  if (steps.length === 0) return null;
  const activeStep = steps.find((s) => s.status === 'in_progress');
  if (activeStep) {
    return `step ${activeStep.number}/${steps.length} · ${activeStep.name}`;
  }
  const doneCount = steps.filter((s) => s.status === 'completed').length;
  return `${doneCount}/${steps.length} steps`;
}

export interface ShipPipelineJobsProps {
  jobs: ShipPipelineJob[];
  emptyText?: string;
}

export function ShipPipelineJobs({ jobs, emptyText }: ShipPipelineJobsProps) {
  const [toggles, setToggles] = useState<Record<string, boolean>>({});

  if (jobs.length === 0) {
    return emptyText ? (
      <div className="mt-1.5 text-[10px] text-[var(--text-muted)]">{emptyText}</div>
    ) : null;
  }

  return (
    <div className="mt-2 space-y-1.5">
      {jobs.map((job, idx) => {
        const key = getJobKey(job, idx);
        const hasSteps = job.steps.length > 0;
        const autoExpanded =
          job.status === 'in_progress' || isFailing(job.status, job.conclusion);
        const expanded = toggles[key] ?? autoExpanded;
        const duration = formatPipelineDuration(job.startedAt, job.completedAt);
        const stepHint = job.status === 'in_progress' ? formatStepHint(job.steps) : null;

        return (
          <div
            key={key}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 px-2.5 py-1.5"
          >
            <div className="flex items-start justify-between gap-1.5">
              <div className="flex min-w-0 flex-1 items-start gap-1.5">
                {hasSteps ? (
                  <button
                    type="button"
                    onClick={() =>
                      setToggles((prev) => ({ ...prev, [key]: !expanded }))
                    }
                    aria-expanded={expanded}
                    aria-label={`${expanded ? 'Collapse' : 'Expand'} steps for ${job.name}`}
                    className="mt-0.5 rounded text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    {expanded ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                  </button>
                ) : (
                  <span className="w-3.5 shrink-0" />
                )}

                <div className="mt-0.5">
                  <StatusIcon status={job.status} conclusion={job.conclusion} />
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[11px] font-medium text-[var(--text-primary)]">
                      {job.name}
                    </span>
                    {job.workflowName && (
                      <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[9px] text-[var(--text-muted)]">
                        {job.workflowName}
                      </span>
                    )}
                  </div>
                  {(stepHint || duration) && (
                    <div className="text-[10px] text-[var(--text-muted)]">
                      {stepHint ?? duration}
                      {stepHint && duration ? ` · ${duration}` : ''}
                    </div>
                  )}
                </div>
              </div>

              {job.detailsUrl && (
                <a
                  href={job.detailsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={`View ${job.name} on GitHub`}
                  aria-label={`View ${job.name} on GitHub`}
                  className="mt-0.5 shrink-0 text-[var(--text-muted)] hover:text-indigo-700 dark:hover:text-indigo-400"
                >
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>

            {hasSteps && expanded && (
              <ul className="mt-1.5 space-y-1 border-t border-[var(--border-subtle)]/70 pl-5 pt-1.5">
                {job.steps.map((step) => {
                  const stepDuration = formatPipelineDuration(
                    step.startedAt,
                    step.completedAt,
                  );
                  return (
                    <li
                      key={`${key}-step-${step.number}`}
                      className="flex items-center justify-between gap-2 text-[10px]"
                    >
                      <div className="flex min-w-0 items-center gap-1.5">
                        <StatusIcon
                          status={step.status}
                          conclusion={step.conclusion}
                          sizeClass="h-3 w-3"
                        />
                        <span className="font-mono text-[9px] text-[var(--text-muted)]">
                          {step.number}.
                        </span>
                        <span
                          className={`truncate ${
                            isFailing(step.status, step.conclusion)
                              ? 'text-rose-700 dark:text-rose-400'
                              : step.status === 'in_progress'
                                ? 'font-medium text-[var(--text-primary)]'
                                : 'text-[var(--text-secondary)]'
                          }`}
                        >
                          {step.name}
                        </span>
                      </div>
                      {stepDuration && (
                        <span className="shrink-0 font-mono text-[9px] text-[var(--text-muted)]">
                          {stepDuration}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}
