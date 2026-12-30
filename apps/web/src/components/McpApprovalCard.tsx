import { useEffect, useState } from 'react';
import {
  Check,
  Loader2,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  TimerOff,
  X,
} from 'lucide-react';
import type { LiveMcpApproval } from '../hooks/streamReducer';
import type { McpApprovalDecision } from '@agentmesh/shared';

export interface McpApprovalCardProps {
  approval: LiveMcpApproval;
  /** Records the user's decision; the SSE resolved event updates the card. */
  onDecide?: (
    requestId: string,
    decision: McpApprovalDecision,
    reason?: string,
  ) => Promise<void> | void;
  now?: Date;
}

function formatArgsPreview(redactedArgs: unknown): string | null {
  if (redactedArgs === null || redactedArgs === undefined) return null;
  try {
    const text = JSON.stringify(redactedArgs, null, 2);
    return text.length > 1200 ? `${text.slice(0, 1200)}\n…` : text;
  } catch {
    return null;
  }
}

function formatCountdown(expiresAt: string, nowMs: number): string | null {
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs)) return null;
  const remainingMs = expiresMs - nowMs;
  if (remainingMs <= 0) return 'expired';
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0
    ? `${minutes}m ${String(seconds).padStart(2, '0')}s left`
    : `${seconds}s left`;
}

/**
 * In-chat approval gate card for a paused MCP tool call. Pending cards offer
 * Approve once / Approve for this session / Always approve (two-step
 * confirmation, persists the tool as read) / Deny (optional reason). Resolved
 * cards show the outcome as a read-only audit trail.
 */
export function McpApprovalCard({ approval, onDecide, now }: McpApprovalCardProps) {
  const [busy, setBusy] = useState(false);
  const [confirmAlways, setConfirmAlways] = useState(false);
  const [denying, setDenying] = useState(false);
  const [denyReason, setDenyReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => (now ?? new Date()).getTime());

  const isPending = approval.status === 'pending';

  useEffect(() => {
    if (!isPending) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [isPending]);

  const decide = async (decision: McpApprovalDecision, reason?: string) => {
    if (!onDecide || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onDecide(approval.requestId, decision, reason);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setConfirmAlways(false);
      setDenying(false);
      setDenyReason('');
    }
  };

  const countdown = isPending ? formatCountdown(approval.expiresAt, nowMs) : null;
  const argsPreview = formatArgsPreview(approval.redactedArgs);

  const statusPill = (() => {
    switch (approval.status) {
      case 'approved':
        return {
          icon: ShieldCheck,
          label: approval.decision === 'approve_always'
            ? 'Approved · always'
            : approval.decision === 'approve_session'
              ? 'Approved · this session'
              : 'Approved',
          className:
            'border-emerald-600/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
        };
      case 'denied':
        return {
          icon: ShieldX,
          label: 'Denied',
          className: 'border-rose-600/35 bg-rose-500/10 text-rose-700 dark:text-rose-400',
        };
      case 'expired':
        return {
          icon: TimerOff,
          label: 'Expired',
          className:
            'border-amber-600/35 bg-amber-500/10 text-amber-800 dark:text-amber-400',
        };
      default:
        return {
          icon: X,
          label: 'Cancelled',
          className:
            'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]',
        };
    }
  })();

  return (
    <div className="flex justify-center py-1.5" data-testid="mcp-approval-card">
      <div className="w-full max-w-xl rounded-2xl border border-indigo-600/35 bg-indigo-500/5 p-3.5 shadow-sm dark:border-indigo-500/35">
        <div className="flex items-start gap-2.5">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-indigo-600 dark:text-indigo-400" />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                MCP approval required
              </span>
              {isPending ? (
                countdown && (
                  <span className="rounded-full border border-amber-600/35 bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-400">
                    {countdown}
                  </span>
                )
              ) : (
                <span
                  className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusPill.className}`}
                >
                  <statusPill.icon className="h-3 w-3" />
                  {statusPill.label}
                </span>
              )}
            </div>
            <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
              <span className="font-medium text-[var(--text-primary)]">{approval.serverName}</span>{' '}
              wants to run tool{' '}
              <code className="rounded bg-[var(--bg-elevated)] px-1 py-0.5 font-mono text-[10px]">
                {approval.toolName}
              </code>
            </p>

            {argsPreview && (
              <pre className="mt-2 max-h-40 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]">
                {argsPreview}
              </pre>
            )}

            {approval.reason && (
              <p className="mt-1.5 text-[11px] text-[var(--text-secondary)]">
                Reason: <span className="italic">{approval.reason}</span>
              </p>
            )}

            {error && (
              <p className="mt-1.5 text-[11px] text-rose-600 dark:text-rose-400">{error}</p>
            )}

            {isPending && onDecide && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                {denying ? (
                  <>
                    <input
                      type="text"
                      value={denyReason}
                      onChange={(e) => setDenyReason(e.target.value)}
                      placeholder="Reason (optional)"
                      aria-label="Denial reason"
                      className="min-w-0 flex-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-[11px] text-[var(--text-primary)] outline-none focus:border-rose-500"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => decide('deny', denyReason.trim() || undefined)}
                      className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-rose-500 disabled:opacity-50"
                    >
                      {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <X className="h-3 w-3" />}
                      Send denial
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        setDenying(false);
                        setDenyReason('');
                      }}
                      className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => decide('approve_once')}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
                    >
                      {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                      Approve once
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => decide('approve_session')}
                      className="inline-flex items-center gap-1 rounded-lg border border-emerald-600/40 px-2.5 py-1.5 text-[11px] font-medium text-emerald-700 transition hover:bg-emerald-500/10 disabled:opacity-50 dark:text-emerald-400"
                    >
                      Approve for this session
                    </button>
                    {confirmAlways ? (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => decide('approve_always')}
                        className="inline-flex items-center gap-1 rounded-lg border border-amber-600/50 bg-amber-500/10 px-2.5 py-1.5 text-[11px] font-medium text-amber-800 transition hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-400"
                        title="Saves this tool with a standing always-approve policy in the server's tool policies"
                      >
                        Confirm: always allow (saved as always-approved)
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setConfirmAlways(true)}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
                        title="Always approve saves this tool with a standing always-approve policy in the server's tool policies"
                      >
                        Always approve
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setDenying(true)}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-600/40 px-2.5 py-1.5 text-[11px] font-medium text-rose-700 transition hover:bg-rose-500/10 disabled:opacity-50 dark:text-rose-400"
                    >
                      <X className="h-3 w-3" />
                      Deny
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}