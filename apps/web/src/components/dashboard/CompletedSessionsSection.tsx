import { Archive, CheckCircle2, ExternalLink, Loader2 } from 'lucide-react';
import type { DashboardCompletedSession } from '../../api/types';
import { formatRelativeTime } from '../../utils/format';

export interface CompletedSessionsSectionProps {
  sessions: DashboardCompletedSession[];
  total: number;
  busyArchiveId: string | null;
  onOpenSession: (sessionId: string) => void;
  onArchiveSession: (sessionId: string) => void;
}

/**
 * "Completed" section: unarchived top-level sessions whose PR merged
 * (`auto_merge`) or release finished (`merge_and_release`). Rendered directly
 * below Ready to Ship on the Dashboard Overview tab so finished work can be
 * reviewed and archived in one tap (archiving also drops any remaining
 * ephemeral test Postgres leases).
 */
export function CompletedSessionsSection({
  sessions,
  total,
  busyArchiveId,
  onOpenSession,
  onArchiveSession,
}: CompletedSessionsSectionProps) {
  return (
    <section
      data-testid="completed-sessions-section"
      className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
          <CheckCircle2 className="h-4 w-4 text-teal-700 dark:text-teal-400" />
          Completed
        </h3>
        <span
          data-testid="completed-sessions-count"
          className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)]"
        >
          {total}
        </span>
      </div>

      {sessions.length > 0 ? (
        <div className="space-y-2">
          {sessions.map((s) => {
            const busy = busyArchiveId === s.id;
            const badgeUrl = s.releaseUrl ?? s.prUrl ?? null;
            const badgeLabel = s.releaseTag
              ? s.releaseTag
              : s.prNumber
                ? `PR #${s.prNumber}`
                : null;
            return (
              <div
                key={s.id}
                data-testid={`completed-session-row-${s.id}`}
                className="flex flex-col gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3 transition hover:border-teal-500/40 sm:flex-row sm:items-center sm:justify-between"
              >
                <button
                  type="button"
                  onClick={() => onOpenSession(s.id)}
                  className="min-w-0 flex-1 text-left"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-sm font-medium text-[var(--text-primary)]">
                      {s.title}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
                    {s.projectName && (
                      <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-secondary)]">
                        {s.projectName}
                      </span>
                    )}
                    <span className="rounded bg-teal-500/15 px-1.5 py-0.5 font-medium text-teal-700 dark:text-teal-300">
                      Completed
                    </span>
                    {s.branchName && (
                      <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[var(--text-muted)]">
                        {s.branchName}
                      </span>
                    )}
                    <span className="font-mono text-[var(--text-muted)]">
                      {formatRelativeTime(s.updatedAt)}
                    </span>
                  </div>
                </button>

                <div className="flex shrink-0 items-center justify-end gap-2">
                  {badgeUrl && badgeLabel && (
                    <a
                      href={badgeUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-9 items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                    >
                      <span>{badgeLabel}</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onOpenSession(s.id)}
                    className="inline-flex h-9 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label="Archive session"
                    title="Archive session"
                    onClick={() => onArchiveSession(s.id)}
                    className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    {busy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Archive className="h-3.5 w-3.5" />
                    )}
                  </button>
                </div>
              </div>
            );
          })}

          {total > sessions.length && (
            <p
              data-testid="completed-sessions-truncated"
              className="pt-1 text-center text-[11px] text-[var(--text-muted)]"
            >
              Showing {sessions.length} of {total} completed sessions.
            </p>
          )}
        </div>
      ) : (
        <div
          data-testid="completed-sessions-empty"
          className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-xs text-[var(--text-muted)]"
        >
          No completed unarchived sessions.
        </div>
      )}
    </section>
  );
}
