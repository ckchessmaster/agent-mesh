import { Clock, Loader2, Rocket, XCircle } from 'lucide-react';
import type { DashboardActiveSession } from '../../api/types';
import { formatRelativeTime } from '../../utils/format';
import { shipStageToneClasses, summarizeActiveShipStage } from '../../utils/ship';
import { costTierBadgeClass } from './ReadyToShipSection';

export function phaseBadgeLabel(phase: string): string {
  switch (phase) {
    case 'grill_me':
      return 'Grill / Plan';
    case 'implement':
      return 'Implement';
    case 'pr_review':
      return 'Review';
    case 'ci_fix':
      return 'CI Fix';
    case 'ship':
      return 'Shipping';
    case 'qa':
      return 'QA';
    case 'triage':
      return 'Triage';
    default:
      return 'Chat';
  }
}

/**
 * Status dot vocabulary. Stalled wins over everything (it is the actionable
 * state), then an in-flight CI / review fix turn (the session itself reads as
 * `running`, but the ship stage is what matters), then the plain session status.
 */
function statusDotClass(s: DashboardActiveSession): string {
  if (s.isStalled) return 'bg-orange-500';
  if (
    s.activeShip &&
    (s.activeShip.status === 'ci_fixing' || s.activeShip.status === 'pr_review_fixing') &&
    (s.status === 'running' || s.status === 'queued')
  ) {
    return 'motion-safe:animate-pulse bg-amber-400';
  }
  if (s.status === 'running') return 'motion-safe:animate-pulse bg-emerald-400';
  if (s.status === 'shipping') return 'motion-safe:animate-pulse bg-indigo-400';
  if (s.status === 'waiting_user') return 'bg-amber-400';
  return 'bg-sky-400';
}

export interface ActiveSessionsSectionProps {
  sessions: DashboardActiveSession[];
  onOpenSession: (sessionId: string) => void;
  onOpenShipSession?: (sessionId: string) => void;
}

/**
 * "Active Sessions" panel: live sessions with the same ship-stage vocabulary as
 * the chat TopBar pill. Rows are containers (not buttons) so the ship-stage badge
 * and reviewer link can be sibling buttons without invalid nesting.
 */
export function ActiveSessionsSection({
  sessions,
  onOpenSession,
  onOpenShipSession,
}: ActiveSessionsSectionProps) {
  return (
    <section
      data-testid="active-sessions-section"
      className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
          <Clock className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
          Active Sessions
        </h3>
        <span
          data-testid="active-sessions-count"
          className="text-[11px] text-[var(--text-muted)]"
        >
          {sessions.length} active
        </span>
      </div>

      {sessions.length > 0 ? (
        <div className="space-y-2">
          {sessions.map((s) => {
            const stage = s.activeShip ? summarizeActiveShipStage(s.activeShip) : null;
            const reviewer =
              s.activeShip?.status === 'pr_reviewing' ? (s.activeShip.review ?? null) : null;
            const openShip = () =>
              onOpenShipSession ? onOpenShipSession(s.id) : onOpenSession(s.id);

            return (
              <div
                key={s.id}
                data-testid={`active-session-row-${s.id}`}
                className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3 transition hover:border-indigo-500/40"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <button
                    type="button"
                    onClick={() => onOpenSession(s.id)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        data-testid={`active-session-dot-${s.id}`}
                        className={`h-2 w-2 shrink-0 rounded-full ${statusDotClass(s)}`}
                      />
                      <span className="truncate text-sm font-medium text-[var(--text-primary)]">
                        {s.title}
                      </span>
                    </div>

                    {stage?.detail && (
                      <div
                        data-testid={`active-session-detail-${s.id}`}
                        className="mt-1 truncate font-mono text-[11px] text-[var(--text-secondary)]"
                      >
                        {stage.detail}
                      </div>
                    )}

                    <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[10px]">
                      {s.projectName && (
                        <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 text-[var(--text-secondary)]">
                          {s.projectName}
                        </span>
                      )}
                      {!stage && (
                        <span className="rounded bg-indigo-500/15 px-1.5 py-0.5 font-medium text-indigo-700 dark:text-indigo-300">
                          {phaseBadgeLabel(s.phase)}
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
                    </div>
                  </button>

                  <div className="flex shrink-0 flex-col gap-1.5 sm:items-end">
                    {stage && (
                      <button
                        type="button"
                        data-testid={`active-session-ship-badge-${s.id}`}
                        onClick={openShip}
                        title={stage.detail ? `${stage.summary} — ${stage.detail}` : stage.summary}
                        className={`inline-flex h-7 max-w-[220px] items-center gap-1.5 rounded-xl border px-2.5 text-xs font-medium transition ${shipStageToneClasses(stage.tone)}`}
                      >
                        {stage.spinning ? (
                          <Loader2 className="h-3.5 w-3.5 shrink-0 motion-safe:animate-spin" />
                        ) : stage.tone === 'rose' ? (
                          <XCircle className="h-3.5 w-3.5 shrink-0" />
                        ) : (
                          <Rocket className="h-3.5 w-3.5 shrink-0" />
                        )}
                        <span className="truncate">{stage.summary}</span>
                      </button>
                    )}

                    {reviewer && (
                      <button
                        type="button"
                        data-testid={`active-session-reviewer-link-${s.id}`}
                        onClick={() => onOpenSession(reviewer.sessionId)}
                        title="Open the attached PR review session"
                        className="inline-flex h-7 max-w-[220px] items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                      >
                        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-400" />
                        <span className="truncate">
                          Reviewer: {reviewer.providerName ?? 'PR Review'} · {reviewer.status}
                        </span>
                      </button>
                    )}

                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)] sm:justify-end">
                      <span className="font-mono">
                        {formatRelativeTime(s.lastActivityAt)}
                      </span>
                      {s.isStalled && (
                        <span className="font-semibold text-orange-600 dark:text-orange-400">
                          Stalled &gt;30m
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div
          data-testid="active-sessions-empty"
          className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-xs text-[var(--text-muted)]"
        >
          No active sessions right now. Start one with <strong>+ New Session</strong>.
        </div>
      )}
    </section>
  );
}