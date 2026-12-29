import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  GitMerge,
  Loader2,
  MessageSquare,
  Plus,
  RefreshCw,
  Rocket,
  RotateCcw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Wrench,
} from 'lucide-react';
import { apiClient } from '../../api/client';
import type {
  AttentionQueueItem,
  DashboardOverviewResponse,
} from '../../api/types';
import { formatDurationMs, formatRelativeTime } from '../../utils/format';
import { costTierBadgeClass, ReadyToShipSection } from './ReadyToShipSection';

export interface DashboardOverviewTabProps {
  refreshKey?: number;
  onNewSession: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenShipSession?: (sessionId: string) => void;
  onOpenAnalytics: () => void;
  onOpenProjectSecurity?: (projectId: string) => void;
  onOpenFleet?: () => void;
  onOpenRouting?: () => void;
  onOverviewLoaded?: (overview: DashboardOverviewResponse) => void;
  onArchiveSession?: (sessionId: string) => Promise<void>;
}

const POLL_INTERVAL_MS = 30_000;

function phaseBadgeLabel(phase: string): string {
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

export function DashboardOverviewTab({
  refreshKey = 0,
  onNewSession,
  onOpenSession,
  onOpenShipSession,
  onOpenAnalytics,
  onOpenProjectSecurity,
  onOpenFleet,
  onOpenRouting,
  onOverviewLoaded,
  onArchiveSession,
}: DashboardOverviewTabProps) {
  const [data, setData] = useState<DashboardOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanningAll, setScanningAll] = useState(false);
  const [scanNotice, setScanNotice] = useState<string | null>(null);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [busyArchiveId, setBusyArchiveId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const onOverviewLoadedRef = useRef(onOverviewLoaded);
  onOverviewLoadedRef.current = onOverviewLoaded;
  const inFlightRef = useRef(false);

  const loadOverview = useCallback(async (opts: { silent?: boolean } = {}) => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    if (!opts.silent) setRefreshing(true);
    try {
      const res = await apiClient.getDashboardOverview();
      setData(res);
      setError(null);
      onOverviewLoadedRef.current?.(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load dashboard overview');
    } finally {
      inFlightRef.current = false;
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview({ silent: data !== null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey]);

  useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadOverview({ silent: true });
      }
    }, POLL_INTERVAL_MS);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void loadOverview({ silent: true });
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [loadOverview]);

  const handleScanAll = async () => {
    setScanningAll(true);
    setScanNotice(null);
    setActionError(null);
    try {
      const res = await apiClient.scanAllSecurity();
      const parts: string[] = [];
      if (res.triggered.length > 0) {
        parts.push(`Started ${res.triggered.length} project scan${res.triggered.length === 1 ? '' : 's'}`);
      }
      const alreadyScanning = res.skipped.filter((s) => s.reason === 'already_scanning').length;
      if (alreadyScanning > 0) {
        parts.push(`skipped ${alreadyScanning} already scanning`);
      }
      if (res.errors.length > 0) {
        parts.push(`${res.errors.length} failed`);
      }
      setScanNotice(parts.length > 0 ? parts.join(' · ') : 'No eligible projects to scan.');
      await loadOverview({ silent: true });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to trigger security scans');
    } finally {
      setScanningAll(false);
    }
  };

  const handleQueueAction = async (item: AttentionQueueItem) => {
    setActionError(null);
    if (item.kind === 'waiting_user') {
      onOpenSession(item.sessionId);
      return;
    }

    if (item.kind === 'stalled_session' && item.status === 'shipping') {
      // ShipRunner.retryShip() rejects active (409), completed (400), and missing (404)
      // ship runs, so open the session's Ship drawer directly for inspection/recovery.
      if (onOpenShipSession) {
        onOpenShipSession(item.sessionId);
      } else {
        onOpenSession(item.sessionId);
      }
      return;
    }

    setBusyActionId(item.id);
    try {
      if (item.kind === 'failed_session' || item.kind === 'stalled_session') {
        await apiClient.retryLastTurn(item.sessionId);
        await loadOverview({ silent: true });
      } else if (item.kind === 'failed_ship') {
        await apiClient.retryShip(item.sessionId);
        await loadOverview({ silent: true });
      } else if (item.kind === 'security_finding') {
        const res = await apiClient.fixSecurityFindings(item.projectId, [item.findingId]);
        await loadOverview({ silent: true });
        onOpenSession(res.session.id);
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setBusyActionId(null);
    }
  };

  const handleArchiveSession = async (sessionId: string) => {
    setActionError(null);
    setBusyArchiveId(sessionId);
    try {
      if (onArchiveSession) {
        await onArchiveSession(sessionId);
      } else {
        await apiClient.updateSession(sessionId, {
          archivedAt: new Date().toISOString(),
        });
      }
      // Silently refetch so the row disappears and header counts stay accurate.
      await loadOverview({ silent: true });
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Failed to archive session',
      );
    } finally {
      setBusyArchiveId(null);
    }
  };

  if (loading && !data) {
    return (
      <div className="flex items-center justify-center py-20 text-sm text-[var(--text-muted)]">
        <Loader2 className="mr-2 h-5 w-5 animate-spin text-indigo-500" />
        Loading dashboard overview…
      </div>
    );
  }

  const kpis = data?.kpis ?? {
    needsInput: 0,
    running: 0,
    shipping: 0,
    openFindings: 0,
    openFindingsTotal: 0,
    criticalFindings: 0,
    highFindings: 0,
  };

  const pulse = data?.pulse7d ?? {
    totalTurns: 0,
    successRate: null,
    fallbackCount: 0,
    medianTurnMs: null,
  };

  const renderAttentionCard = (item: AttentionQueueItem) => {
    const busy = busyActionId === item.id;
    let badgeClass = 'border-amber-600/40 bg-amber-500/15 text-amber-800 dark:text-amber-300';
    let badgeLabel = 'Needs Input';
    let detail = '';
    let actionLabel = 'Answer';
    let ActionIcon = MessageSquare;
    let actionTone = 'bg-amber-500 text-black hover:bg-amber-400';

    if (item.kind === 'waiting_user') {
      detail = `${phaseBadgeLabel(item.phase)} · waiting ${formatDurationMs(item.durationMs) || 'just now'}`;
    } else if (item.kind === 'failed_session') {
      badgeClass = 'border-rose-600/40 bg-rose-500/15 text-rose-700 dark:text-rose-300';
      badgeLabel = 'Error';
      detail = item.errorSummary ?? 'Turn failed';
      actionLabel = 'Retry';
      ActionIcon = RotateCcw;
      actionTone = 'bg-rose-600 text-white hover:bg-rose-500';
    } else if (item.kind === 'stalled_session') {
      badgeClass = 'border-orange-600/40 bg-orange-500/15 text-orange-700 dark:text-orange-300';
      badgeLabel = item.status === 'shipping' ? 'Ship Stalled' : 'Stalled';
      detail = item.errorSummary ?? `Idle ${Math.round(item.stalledMs / 60_000)}m`;
      actionLabel = item.status === 'shipping' ? 'Open Ship' : 'Retry';
      ActionIcon = item.status === 'shipping' ? Rocket : RotateCcw;
      actionTone = 'bg-orange-600 text-white hover:bg-orange-500';
    } else if (item.kind === 'failed_ship') {
      badgeClass = 'border-rose-600/40 bg-rose-500/15 text-rose-700 dark:text-rose-300';
      badgeLabel = 'Ship Failed';
      detail = `${item.prNumber ? `PR #${item.prNumber}` : item.branchName}${item.lastError ? ` · ${item.lastError}` : ''}`;
      actionLabel = 'Retry';
      ActionIcon = RotateCcw;
      actionTone = 'bg-rose-600 text-white hover:bg-rose-500';
    } else if (item.kind === 'security_finding') {
      badgeClass =
        item.severity === 'critical'
          ? 'border-rose-600/45 bg-rose-500/15 text-rose-700 dark:text-rose-300'
          : 'border-orange-600/45 bg-orange-500/15 text-orange-700 dark:text-orange-300';
      badgeLabel = item.severity === 'critical' ? 'Critical' : 'High';
      detail = `${item.category}${item.packageName ? ` · ${item.packageName}` : item.filePath ? ` · ${item.filePath}` : ''}`;
      actionLabel = 'Fix with Agent';
      ActionIcon = Wrench;
      actionTone = 'bg-indigo-600 text-white hover:bg-indigo-500';
    }

    const title = item.title;
    const projectName = item.projectName;

    return (
      <div
        key={item.id}
        data-testid={`attention-item-${item.kind}`}
        className="flex flex-col gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3.5 transition hover:border-[var(--border-strong)] sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${badgeClass}`}
            >
              {badgeLabel}
            </span>
            {projectName && (
              <span className="rounded-md bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                {projectName}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() =>
              item.kind === 'security_finding'
                ? onOpenProjectSecurity?.(item.projectId)
                : onOpenSession(item.sessionId)
            }
            className="block max-w-full truncate text-left text-sm font-semibold text-[var(--text-primary)] hover:text-indigo-700 dark:hover:text-indigo-400"
          >
            {title}
          </button>
          <p className="truncate text-xs text-[var(--text-muted)]">{detail}</p>
        </div>

        <button
          type="button"
          disabled={busy}
          onClick={() => void handleQueueAction(item)}
          className={`inline-flex h-10 w-full shrink-0 items-center justify-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold transition disabled:opacity-50 sm:h-9 sm:w-auto ${actionTone}`}
        >
          {busy ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <ActionIcon className="h-3.5 w-3.5" />
          )}
          <span>{actionLabel}</span>
        </button>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* Header row with quick actions */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div>
          <h2 className="text-lg font-semibold text-[var(--text-primary)]">Overview</h2>
          <p className="hidden text-xs text-[var(--text-muted)] sm:block">
            Action queue first, live system status second.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadOverview()}
            disabled={refreshing}
            className="inline-flex h-9 w-9 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:opacity-50"
            title="Refresh overview"
            aria-label="Refresh overview"
          >
            <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => void handleScanAll()}
            disabled={scanningAll}
            className="hidden h-9 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 text-xs font-semibold text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:opacity-50 sm:inline-flex"
          >
            {scanningAll ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <ShieldAlert className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />
            )}
            <span>Scan All</span>
          </button>
          <button
            type="button"
            onClick={onNewSession}
            className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-indigo-600 px-3 text-xs font-semibold text-white transition hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" />
            <span className="sm:hidden">New</span>
            <span className="hidden sm:inline">New Session</span>
          </button>
        </div>
      </div>

      {/* Inline error / scan summary banners */}
      {(error || actionError) && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-600/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
          <AlertCircle className="h-4 w-4 shrink-0" />
          <span>{actionError ?? error}</span>
        </div>
      )}
      {scanNotice && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-600/35 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{scanNotice}</span>
        </div>
      )}

      {/* KPI Strip: horizontal scrollable pills on mobile, 4-card grid on desktop */}
      <div className="flex snap-x gap-2.5 overflow-x-auto pb-1 sm:grid sm:grid-cols-2 sm:overflow-visible sm:pb-0 lg:grid-cols-4">
        <div className="min-w-[140px] shrink-0 snap-start rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 sm:min-w-0">
          <div className="text-[11px] font-medium text-[var(--text-muted)]">Needs Input</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-amber-700 dark:text-amber-400">
              {kpis.needsInput}
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">waiting</span>
          </div>
        </div>

        <div className="min-w-[140px] shrink-0 snap-start rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 sm:min-w-0">
          <div className="text-[11px] font-medium text-[var(--text-muted)]">Running</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-emerald-700 dark:text-emerald-400">
              {kpis.running}
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">active</span>
          </div>
        </div>

        <div className="min-w-[140px] shrink-0 snap-start rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 sm:min-w-0">
          <div className="text-[11px] font-medium text-[var(--text-muted)]">Shipping</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-indigo-700 dark:text-indigo-400">
              {kpis.shipping}
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">in CI/PR</span>
          </div>
        </div>

        <div className="min-w-[155px] shrink-0 snap-start rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5 sm:min-w-0">
          <div className="text-[11px] font-medium text-[var(--text-muted)]">Open Findings</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-rose-700 dark:text-rose-400">
              {kpis.openFindings}
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">
              {kpis.criticalFindings}C / {kpis.highFindings}H
            </span>
          </div>
        </div>
      </div>

      {/* Compact 7-day pulse strip linking directly to Analytics */}
      <button
        type="button"
        onClick={onOpenAnalytics}
        data-testid="overview-pulse-strip"
        className="flex w-full flex-wrap items-center justify-between gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2.5 text-left text-xs transition hover:border-indigo-500/40 hover:bg-[var(--bg-elevated)]/60"
      >
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
          <span className="inline-flex items-center gap-1.5 font-semibold text-indigo-700 dark:text-indigo-400">
            <Activity className="h-3.5 w-3.5" />
            7-Day Pulse
          </span>
          <span className="text-[var(--text-secondary)]">
            Success:{' '}
            <strong className="text-[var(--text-primary)]">
              {pulse.successRate !== null ? `${pulse.successRate}%` : '—'}
            </strong>
          </span>
          <span className="text-[var(--text-secondary)]">
            Fallbacks:{' '}
            <strong className="text-[var(--text-primary)]">{pulse.fallbackCount}</strong>
          </span>
          <span className="text-[var(--text-secondary)]">
            Median turn:{' '}
            <strong className="text-[var(--text-primary)]">
              {pulse.medianTurnMs !== null ? formatDurationMs(pulse.medianTurnMs) : '—'}
            </strong>
          </span>
        </div>
        <span className="inline-flex items-center gap-1 font-medium text-indigo-700 dark:text-indigo-400">
          Analytics
          <ArrowRight className="h-3.5 w-3.5" />
        </span>
      </button>

      {/* Main 70/30 asymmetric grid */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-10">
        {/* Left 70%: Action Queue + Active Sessions + Ready to Ship */}
        <div className="space-y-4 lg:col-span-7">
          {/* Needs Your Attention (Hero Panel) */}
          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400" />
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  Needs Your Attention
                </h3>
                <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-secondary)]">
                  {data?.attentionQueue.length ?? 0}
                </span>
              </div>
              <span className="text-[11px] text-[var(--text-muted)]">
                Open Critical/High only
              </span>
            </div>

            {data && data.attentionQueue.length > 0 ? (
              <div className="space-y-2.5">
                {data.attentionQueue.map(renderAttentionCard)}
                {data.attentionQueueTruncated && (
                  <p
                    data-testid="attention-queue-truncated"
                    className="pt-1 text-center text-[11px] text-[var(--text-muted)]"
                  >
                    Showing {data.attentionQueue.length} of{' '}
                    {data.attentionQueueTotal ?? data.attentionQueue.length} items — open a
                    project&apos;s Security tab to view all findings.
                  </p>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-subtle)] py-8 text-center">
                <CheckCircle2 className="mb-2 h-6 w-6 text-emerald-600 dark:text-emerald-400" />
                <p className="text-sm font-medium text-[var(--text-primary)]">
                  All clear — nothing needs your input
                </p>
                <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                  No waiting sessions, failed runs, stalled turns, or open Critical/High findings.
                </p>
              </div>
            )}
          </section>

          {/* Active Sessions */}
          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <Clock className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                Active Sessions
              </h3>
              <span className="text-[11px] text-[var(--text-muted)]">
                {data?.activeSessions.length ?? 0} active
              </span>
            </div>

            {data && data.activeSessions.length > 0 ? (
              <div className="space-y-2">
                {data.activeSessions.map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => onOpenSession(s.id)}
                    className="flex w-full flex-col gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3 text-left transition hover:border-indigo-500/40 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            s.isStalled
                              ? 'bg-orange-500'
                              : s.status === 'running'
                                ? 'motion-safe:animate-pulse bg-emerald-400'
                                : s.status === 'shipping'
                                  ? 'motion-safe:animate-pulse bg-indigo-400'
                                  : s.status === 'waiting_user'
                                    ? 'bg-amber-400'
                                    : 'bg-sky-400'
                          }`}
                        />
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
                          {phaseBadgeLabel(s.phase)}
                        </span>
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
                    </div>

                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)] sm:flex-col sm:items-end sm:gap-0.5">
                      <span className="font-mono">
                        {formatRelativeTime(s.lastActivityAt)}
                      </span>
                      {s.isStalled && (
                        <span className="font-semibold text-orange-600 dark:text-orange-400">
                          Stalled &gt;30m
                        </span>
                      )}
                    </div>
                  </button>
                ))}
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-[var(--border-subtle)] py-6 text-center text-xs text-[var(--text-muted)]">
                No active sessions right now. Start one with <strong>+ New Session</strong>.
              </div>
            )}
          </section>

          {/* Ready to Ship: finished autopilot coding sessions awaiting a ship */}
          <ReadyToShipSection
            sessions={data?.readyToShip ?? []}
            total={data?.readyToShipTotal ?? data?.readyToShip?.length ?? 0}
            busyArchiveId={busyArchiveId}
            onOpenSession={onOpenSession}
            onOpenShipSession={onOpenShipSession}
            onArchiveSession={(sessionId) => void handleArchiveSession(sessionId)}
          />
        </div>

        {/* Right 30%: System Status */}
        <div className="space-y-4 lg:col-span-3">
          {/* Runners & Providers */}
          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <Server className="h-4 w-4 text-cyan-700 dark:text-cyan-400" />
                Runners &amp; Providers
              </h3>
              <div className="flex items-center gap-2 text-[11px]">
                {onOpenFleet && (
                  <button
                    type="button"
                    onClick={onOpenFleet}
                    className="font-medium text-indigo-700 hover:underline dark:text-indigo-400"
                  >
                    Fleet
                  </button>
                )}
                {onOpenRouting && (
                  <button
                    type="button"
                    onClick={onOpenRouting}
                    className="font-medium text-indigo-700 hover:underline dark:text-indigo-400"
                  >
                    Routing
                  </button>
                )}
              </div>
            </div>

            <div className="space-y-3 text-xs">
              <div className="grid grid-cols-2 gap-2">
                <div className="rounded-xl bg-[var(--bg-elevated)] p-2.5">
                  <div className="text-[10px] text-[var(--text-muted)]">Runners</div>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {(data?.runnersAndProviders.onlineRunnerCount ?? 0) +
                      (data?.runnersAndProviders.standbyRunnerCount ?? 0)}{' '}
                    online
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)]">
                    {data?.runnersAndProviders.onlineRunnerCount ?? 0} busy ·{' '}
                    {data?.runnersAndProviders.standbyRunnerCount ?? 0} standby
                  </div>
                </div>
                <div className="rounded-xl bg-[var(--bg-elevated)] p-2.5">
                  <div className="text-[10px] text-[var(--text-muted)]">Providers</div>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {data?.runnersAndProviders.healthyProviderCount ?? 0} healthy
                  </div>
                  <div
                    className={`text-[10px] ${
                      (data?.runnersAndProviders.degradedProviderCount ?? 0) > 0
                        ? 'font-medium text-amber-700 dark:text-amber-400'
                        : 'text-[var(--text-muted)]'
                    }`}
                  >
                    {data?.runnersAndProviders.degradedProviderCount ?? 0} degraded/cooldown
                  </div>
                </div>
              </div>

              {(data?.runnersAndProviders.runners.length ?? 0) > 0 && (
                <div className="space-y-1.5">
                  {data!.runnersAndProviders.runners.slice(0, 5).map((r) => (
                    <div
                      key={r.runnerId}
                      className="flex items-center justify-between gap-2 rounded-lg bg-[var(--bg-elevated)]/50 px-2.5 py-1.5"
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            r.status === 'online'
                              ? 'bg-emerald-400'
                              : r.status === 'standby'
                                ? 'bg-sky-400'
                                : 'bg-zinc-500'
                          }`}
                        />
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {r.name}
                        </span>
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                        {r.activeTurns}/{r.maxConcurrentTurns}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          {/* Security by Project */}
          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <ShieldCheck className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                Security by Project
              </h3>
              <button
                type="button"
                onClick={() => void handleScanAll()}
                disabled={scanningAll}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-700 hover:underline disabled:opacity-50 dark:text-indigo-400"
              >
                {scanningAll ? 'Scanning…' : 'Scan Now'}
              </button>
            </div>

            {data && data.securityByProject.length > 0 ? (
              <div className="space-y-2">
                {data.securityByProject.slice(0, 6).map((p) => {
                  const total =
                    p.openSummary.critical +
                    p.openSummary.high +
                    p.openSummary.medium +
                    p.openSummary.low;
                  return (
                    <button
                      key={p.projectId}
                      type="button"
                      onClick={() => onOpenProjectSecurity?.(p.projectId)}
                      className="w-full rounded-xl bg-[var(--bg-elevated)]/50 p-2.5 text-left transition hover:bg-[var(--bg-elevated)]"
                    >
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {p.projectName}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                          {p.scanInProgress
                            ? 'Scanning…'
                            : total === 0
                              ? 'Clean'
                              : `${p.openSummary.critical}C ${p.openSummary.high}H`}
                        </span>
                      </div>
                      <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-[var(--bg-surface)]">
                        {total > 0 ? (
                          <>
                            {p.openSummary.critical > 0 && (
                              <div
                                className="bg-rose-500"
                                style={{ width: `${(p.openSummary.critical / total) * 100}%` }}
                              />
                            )}
                            {p.openSummary.high > 0 && (
                              <div
                                className="bg-orange-500"
                                style={{ width: `${(p.openSummary.high / total) * 100}%` }}
                              />
                            )}
                            {p.openSummary.medium > 0 && (
                              <div
                                className="bg-amber-400"
                                style={{ width: `${(p.openSummary.medium / total) * 100}%` }}
                              />
                            )}
                            {p.openSummary.low > 0 && (
                              <div
                                className="bg-sky-400"
                                style={{ width: `${(p.openSummary.low / total) * 100}%` }}
                              />
                            )}
                          </>
                        ) : (
                          <div className="w-full bg-emerald-500/40" />
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <p className="text-xs text-[var(--text-muted)]">No active projects found.</p>
            )}
          </section>

          {/* Recent Ships */}
          <section className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                <GitMerge className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                Recent Ships
              </h3>
              <Rocket className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            </div>

            {data && data.recentShips.length > 0 ? (
              <div className="space-y-2">
                {data.recentShips.slice(0, 5).map((ship) => (
                  <div
                    key={ship.id}
                    className="flex items-start justify-between gap-2 rounded-xl bg-[var(--bg-elevated)]/50 p-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <button
                        type="button"
                        onClick={() => onOpenSession(ship.sessionId)}
                        className="block max-w-full truncate text-left font-medium text-[var(--text-primary)] hover:text-indigo-700 dark:hover:text-indigo-400"
                      >
                        {ship.sessionTitle}
                      </button>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                        {ship.prNumber && <span className="font-mono">PR #{ship.prNumber}</span>}
                        {ship.releaseTag && (
                          <span className="rounded bg-emerald-500/15 px-1 text-emerald-700 dark:text-emerald-400">
                            {ship.releaseTag}
                          </span>
                        )}
                        <span>{formatRelativeTime(ship.mergedAt)}</span>
                      </div>
                    </div>
                    {ship.prUrl && (
                      <a
                        href={ship.prUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                        title="Open PR on GitHub"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-xs text-[var(--text-muted)]">No merged PRs yet.</p>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
