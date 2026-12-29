import { Archive, Loader2, Rocket } from 'lucide-react';
import type { CostTier, DashboardReadyToShipSession } from '../../api/types';
import { formatRelativeTime } from '../../utils/format';

export function costTierBadgeClass(tier: CostTier | null): string {
  switch (tier) {
    case 'local':
      return 'border-emerald-600/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400';
    case 'subscription':
      return 'border-sky-600/35 bg-sky-500/15 text-sky-700 dark:text-sky-400';
    case 'metered':
      return 'border-amber-600/35 bg-amber-500/15 text-amber-800 dark:text-amber-300';
    default:
      return 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]';
  }
}

export interface ReadyToShipSectionProps {
  sessions: DashboardReadyToShipSession[];
  total: number;
  busyArchiveId: string | null;
  onOpenSession: (sessionId: string) => void;
  onOpenShipSession?: (sessionId: string) => void;
  onArchiveSession: (sessionId: string) => void;
}

/**
 * "Ready to Ship" section: coding sessions that finished in autopilot mode
 * (idle in implement phase, repo-linked, latest turn succeeded, nothing shipped
 * yet) surfaced for review and shipping. Rendered directly below Active Sessions
 * on the Dashboard Overview tab.
 */
export function ReadyToShipSection({
  sessions,
  total,
  busyArchiveId,
  onOpenSession,
  onOpenShipSession,
  onArchiveSession,
}: ReadyToShipSectionProps) {
  return (
    <section
      data-testid="ready-to-ship-section"
      className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
          <Rocket className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          Ready to Ship
        </h3>
        <span
          data-testid="ready-to-ship-count"
          className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)]"
        >
          {total}
        </span>
      </div>

      {sessions.length > 0 ? (
        <div className="space-y-2">
          {sessions.map((s) => {
            const busy = busyArchiveId === s.id;
            return (
              <div
                key={s.id}
                data-testid={`ready-to-ship-row-${s.id}`}
                className="flex flex-col gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3 transition hover:border-emerald-500/40 sm:flex-row sm:items-center sm:justify-between"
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
                    <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-medium text-indigo-700 dark:text-indigo-300">
                      Implement
                    </span>
                    {s.branchName && (
                      <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[var(--text-muted)]">
                        {s.branchName}
                      </span>
                    )}
                    {s.shipPolicyMode && (
                      <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[var(--text-muted)]">
                        {s.shipPolicyMode}
                      </span>
                    )}
                    {s.providerName && (
                      <span
                        className={`rounded border px-1.5 py-0.5 font-medium ${costTierBadgeClass(s.costTier)}`}
                      >
                        {s.providerName}
                      </span>
                    )}
                    <span className="font-mono text-[var(--text-muted)]">
                      {formatRelativeTime(s.lastActivityAt)}
                    </span>
                  </div>
                </button>

                <div className="flex shrink-0 items-center justify-end gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      onOpenShipSession ? onOpenShipSession(s.id) : onOpenSession(s.id)
                    }
                    className="inline-flex h-9 items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
                  >
                    <Rocket className="h-3.5 w-3.5" />
                    <span>Ship</span>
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
              data-testid="ready-to-ship-truncated"
              className="pt-1 text-center text-[11px] text-[var(--text-muted)]"
            >
              Showing {sessions.length} of {total} sessions ready to ship.
            </p>
          )}
        </div>
      ) : (
        <div
          data-testid="ready-to-ship-empty"
          className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-xs text-[var(--text-muted)]"
        >
          No finished coding sessions waiting to ship.
        </div>
      )}
    </section>
  );
}