import { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  TimerOff,
  X,
} from 'lucide-react';
import type { McpApprovalRequestDto } from '@agentmesh/shared';
import { apiClient } from '../api/client';

/**
 * Approvals / Audit tab under Skills & MCP: the persisted approval-gate
 * trail (secret-redacted arguments only) with live decision buttons for
 * pending requests.
 */
export function McpApprovalsPanel() {
  const [approvals, setApprovals] = useState<McpApprovalRequestDto[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await apiClient.listMcpApprovals({ limit: 100 });
      setApprovals(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load approvals.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const decide = async (
    id: string,
    decision: 'approve_once' | 'approve_session' | 'approve_always' | 'deny',
    reason?: string,
  ) => {
    setBusyId(id);
    setError(null);
    try {
      await apiClient.decideMcpApproval(id, {
        decision,
        ...(reason ? { reason } : {}),
      });
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to record decision.');
    } finally {
      setBusyId(null);
    }
  };

  const pendingCount = (approvals ?? []).filter((a) => a.status === 'pending').length;

  return (
    <div className="space-y-3" data-testid="mcp-approvals-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            MCP Approvals &amp; Audit
          </h2>
          <p className="text-[11px] text-[var(--text-muted)]">
            Human-in-the-loop decisions for gated MCP tool calls. Arguments are stored
            secret-redacted; approval decisions are bound to an argument hash.
            {pendingCount > 0 && (
              <span className="ml-1 font-medium text-amber-700 dark:text-amber-400">
                {pendingCount} pending
              </span>
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-50"
        >
          {loading ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <RefreshCw className="h-3.5 w-3.5" />
          )}
          Refresh
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-600/35 bg-rose-500/10 p-2 text-[11px] text-rose-700 dark:text-rose-400">
          {error}
        </div>
      )}

      {approvals !== null && approvals.length === 0 && (
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-4 text-center text-[11px] text-[var(--text-muted)]">
          <ShieldCheck className="mx-auto mb-1 h-5 w-5 text-emerald-600 dark:text-emerald-400" />
          No MCP approval requests yet. Gated tool calls from servers with an approval
          mode will appear here.
        </div>
      )}

      <div className="space-y-2">
        {(approvals ?? []).map((approval) => (
          <ApprovalRow
            key={approval.id}
            approval={approval}
            busy={busyId === approval.id}
            onDecide={decide}
          />
        ))}
      </div>
    </div>
  );
}

function statusMeta(approval: McpApprovalRequestDto): {
  icon: typeof ShieldAlert;
  label: string;
  className: string;
} {
  switch (approval.status) {
    case 'pending':
      return {
        icon: ShieldAlert,
        label: 'Pending',
        className:
          'border-amber-600/35 bg-amber-500/10 text-amber-800 dark:text-amber-400',
      };
    case 'approved':
      return {
        icon: ShieldCheck,
        label:
          approval.decision === 'approve_always'
            ? 'Approved · always'
            : approval.decision === 'approve_session'
              ? 'Approved · session'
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
}

/** Exported for tests: one audit row with live decision controls. */
export function ApprovalRow({
  approval,
  busy,
  onDecide,
}: {
  approval: McpApprovalRequestDto;
  busy: boolean;
  onDecide: (
    id: string,
    decision: 'approve_once' | 'approve_session' | 'approve_always' | 'deny',
    reason?: string,
  ) => Promise<void>;
}) {
  const meta = statusMeta(approval);
  const [denyReason, setDenyReason] = useState('');
  const argsPreview =
    approval.redactedArgs === null || approval.redactedArgs === undefined
      ? null
      : JSON.stringify(approval.redactedArgs);

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-[11px] font-semibold text-[var(--text-primary)]">
              {approval.toolName}
            </span>
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${meta.className}`}
            >
              <meta.icon className="h-3 w-3" />
              {meta.label}
            </span>
          </div>
          <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
            {approval.serverName} · session {approval.sessionId.slice(0, 8)} ·{' '}
            {new Date(approval.createdAt).toLocaleString()}
          </p>
          {approval.reason && (
            <p className="mt-0.5 text-[11px] text-[var(--text-secondary)]">
              Reason: <span className="italic">{approval.reason}</span>
            </p>
          )}
          {approval.outcome && (
            <p className="mt-0.5 text-[10px] text-[var(--text-muted)]">
              Outcome: {approval.outcome}
            </p>
          )}
        </div>
        {approval.status === 'pending' && (
          <div className="flex shrink-0 flex-col items-end gap-1.5">
            <input
              type="text"
              value={denyReason}
              onChange={(e) => setDenyReason(e.target.value)}
              placeholder="Denial reason (optional)"
              aria-label={`Denial reason for ${approval.toolName}`}
              className="w-44 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[10px] text-[var(--text-primary)] focus:border-rose-500 focus:outline-none"
            />
            <div className="flex flex-wrap justify-end gap-1.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => void onDecide(approval.id, 'approve_once')}
                className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2 py-1 text-[10px] font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
                Approve
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onDecide(approval.id, 'approve_session')}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-600/40 px-2 py-1 text-[10px] font-medium text-emerald-700 hover:bg-emerald-500/10 disabled:opacity-50 dark:text-emerald-400"
              >
                <Check className="h-3 w-3" />
                Session
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onDecide(approval.id, 'approve_always')}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-600/40 px-2 py-1 text-[10px] font-medium text-emerald-700 hover:bg-emerald-500/10 disabled:opacity-50 dark:text-emerald-400"
              >
                <Check className="h-3 w-3" />
                Always
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onDecide(approval.id, 'deny', denyReason.trim() || undefined)}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-600/40 px-2 py-1 text-[10px] font-medium text-rose-700 hover:bg-rose-500/10 disabled:opacity-50 dark:text-rose-400"
              >
                <X className="h-3 w-3" />
                Deny
              </button>
            </div>
          </div>
        )}
      </div>
      {argsPreview && (
        <pre className="mt-2 max-h-32 overflow-auto rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2 font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]">
          {argsPreview.length > 800 ? `${argsPreview.slice(0, 800)}\n…` : argsPreview}
        </pre>
      )}
    </div>
  );
}