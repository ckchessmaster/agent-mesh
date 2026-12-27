import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  EyeOff,
  Loader2,
  RefreshCw,
  RotateCcw,
  Shield,
  ShieldAlert,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  ProjectSecurityResponse,
  RepoDto,
  SecurityFindingDto,
  SecuritySummary,
} from '../api/types';
import { formatRelativeTime } from '../utils/format';

export interface ProjectSecurityTabProps {
  projectId: string;
  repos: Array<RepoDto & { isPrimary?: boolean }>;
  securityScanEnabled: boolean;
  onSelectSession: (sessionId: string) => void;
  onSummaryChange?: (summary: SecuritySummary) => void;
}

const SEVERITY_BADGE: Record<SecurityFindingDto['severity'], string> = {
  critical:
    'border-rose-600/40 bg-rose-500/15 text-rose-700 dark:text-rose-300',
  high: 'border-orange-600/40 bg-orange-500/15 text-orange-700 dark:text-orange-300',
  medium:
    'border-amber-600/40 bg-amber-500/15 text-amber-700 dark:text-amber-300',
  low: 'border-sky-600/40 bg-sky-500/15 text-sky-700 dark:text-sky-300',
  unknown:
    'border-[var(--border-subtle)] bg-[var(--bg-muted)] text-[var(--text-muted)]',
};

const STATUS_BADGE: Record<SecurityFindingDto['status'], string> = {
  open: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
  in_progress:
    'border-indigo-500/30 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300',
  ignored:
    'border-[var(--border-subtle)] bg-[var(--bg-muted)] text-[var(--text-muted)]',
  resolved:
    'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
};

export function ProjectSecurityTab({
  projectId,
  repos,
  securityScanEnabled,
  onSelectSession,
  onSummaryChange,
}: ProjectSecurityTabProps) {
  const [data, setData] = useState<ProjectSecurityResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [fixingIds, setFixingIds] = useState<Set<string>>(new Set());
  const [updatingIds, setUpdatingIds] = useState<Set<string>>(new Set());
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [expandedScanId, setExpandedScanId] = useState<string | null>(null);

  const [repoFilter, setRepoFilter] = useState<string>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [severityFilter, setSeverityFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('open');

  const fetchSecurity = useCallback(async () => {
    try {
      const res = await apiClient.getProjectSecurity(projectId, {
        ...(repoFilter !== 'all' ? { repoId: repoFilter } : {}),
        ...(categoryFilter !== 'all' ? { category: categoryFilter } : {}),
        ...(severityFilter !== 'all' ? { severity: severityFilter } : {}),
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      });
      setData(res);
      onSummaryChange?.(res.openSummary);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load security findings');
    } finally {
      setLoading(false);
    }
  }, [projectId, repoFilter, categoryFilter, severityFilter, statusFilter, onSummaryChange]);

  useEffect(() => {
    setLoading(true);
    void fetchSecurity();
  }, [fetchSecurity]);

  const hasActiveScan = useMemo(
    () =>
      Boolean(
        data?.scans.some((s) => s.status === 'queued' || s.status === 'running'),
      ),
    [data],
  );

  const expandedScan = useMemo(
    () => data?.scans.find((s) => s.id === expandedScanId) ?? null,
    [data, expandedScanId],
  );

  useEffect(() => {
    if (!hasActiveScan) return;
    const timer = setInterval(() => {
      void fetchSecurity();
    }, 3000);
    return () => clearInterval(timer);
  }, [hasActiveScan, fetchSecurity]);

  const handleScanNow = async () => {
    setScanning(true);
    setError(null);
    try {
      await apiClient.triggerProjectSecurityScan(projectId);
      await fetchSecurity();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start security scan');
    } finally {
      setScanning(false);
    }
  };

  const handleUpdateStatus = async (
    finding: SecurityFindingDto,
    nextStatus: 'open' | 'ignored' | 'resolved',
  ) => {
    setUpdatingIds((prev) => {
      const next = new Set(prev);
      next.add(finding.id);
      return next;
    });
    setError(null);
    try {
      await apiClient.updateSecurityFindingStatus(projectId, finding.id, nextStatus);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(finding.id);
        return next;
      });
      await fetchSecurity();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update finding');
    } finally {
      setUpdatingIds((prev) => {
        const next = new Set(prev);
        next.delete(finding.id);
        return next;
      });
    }
  };

  const handleFix = async (findingIds: string[]) => {
    if (findingIds.length === 0) return;
    setFixingIds(new Set(findingIds));
    setError(null);
    try {
      const res = await apiClient.fixSecurityFindings(projectId, findingIds);
      setSelectedIds(new Set());
      onSelectSession(res.session.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to start remediation session');
    } finally {
      setFixingIds(new Set());
    }
  };

  const selectedAnchor = useMemo(() => {
    if (!data || selectedIds.size === 0) return null;
    const first = data.findings.find((f) => selectedIds.has(f.id));
    if (!first) return null;
    return { repoId: first.repoId ?? null, category: first.category };
  }, [data, selectedIds]);

  const toggleSelection = (finding: SecurityFindingDto) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(finding.id)) {
        next.delete(finding.id);
      } else {
        next.add(finding.id);
      }
      return next;
    });
  };

  const summary = data?.openSummary ?? {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    unknown: 0,
  };

  return (
    <div className="space-y-4">
      {/* Header & Summary */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-indigo-600 dark:text-indigo-400" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              Security & Dependency Audits
            </h3>
            <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
              {securityScanEnabled
                ? 'Daily schedule: ON (03:00 UTC)'
                : 'Daily schedule: OFF (manual only)'}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1 text-[11px]">
            <span className={`rounded-md border px-2 py-0.5 font-medium ${SEVERITY_BADGE.critical}`}>
              Critical: {summary.critical}
            </span>
            <span className={`rounded-md border px-2 py-0.5 font-medium ${SEVERITY_BADGE.high}`}>
              High: {summary.high}
            </span>
            <span className={`rounded-md border px-2 py-0.5 font-medium ${SEVERITY_BADGE.medium}`}>
              Medium: {summary.medium}
            </span>
            <span className={`rounded-md border px-2 py-0.5 font-medium ${SEVERITY_BADGE.low}`}>
              Low: {summary.low}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {selectedIds.size > 0 && (
            <button
              type="button"
              disabled={fixingIds.size > 0}
              onClick={() => void handleFix(Array.from(selectedIds))}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-indigo-500 disabled:opacity-50"
            >
              {fixingIds.size > 0 ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              <span>Fix Selected ({selectedIds.size})</span>
            </button>
          )}
          <button
            type="button"
            disabled={scanning || hasActiveScan || repos.length === 0}
            onClick={() => void handleScanNow()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-muted)] disabled:opacity-50"
          >
            {scanning || hasActiveScan ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            <span>{hasActiveScan ? 'Scanning…' : 'Scan Now'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-600/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Recent Scans Strip */}
      {data && data.scans.length > 0 && (
        <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Recent Scans
          </div>
          <div className="flex flex-wrap gap-2">
            {data.scans.slice(0, 6).map((scan) => (
              <div
                key={scan.id}
                className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px]"
              >
                {scan.status === 'running' || scan.status === 'queued' ? (
                  <Loader2 className="h-3 w-3 animate-spin text-indigo-500" />
                ) : scan.status === 'completed' ? (
                  <CheckCircle2 className="h-3 w-3 text-emerald-500" />
                ) : (
                  <AlertTriangle className="h-3 w-3 text-rose-500" />
                )}
                <span className="font-medium text-[var(--text-primary)]">
                  {scan.repoSlug ?? 'Repo'}
                </span>
                <span className="text-[var(--text-muted)]">
                  {scan.status} · {formatRelativeTime(scan.completedAt ?? scan.createdAt)}
                </span>
                {scan.errorMessage && (
                  <button
                    type="button"
                    aria-expanded={expandedScanId === scan.id}
                    onClick={() =>
                      setExpandedScanId((prev) => (prev === scan.id ? null : scan.id))
                    }
                    className="inline-flex items-center gap-1 rounded-md px-1 py-0.5 text-rose-600 hover:bg-rose-500/10 hover:underline dark:text-rose-400"
                  >
                    <span>Tap to view error</span>
                    <ChevronDown
                      className={`h-3 w-3 transition-transform ${
                        expandedScanId === scan.id ? 'rotate-180' : ''
                      }`}
                    />
                  </button>
                )}
              </div>
            ))}
          </div>
          {expandedScan?.errorMessage && (
            <div className="mt-2 rounded-xl border border-rose-600/35 bg-rose-500/10 p-3">
              <div className="mb-1.5 flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold uppercase tracking-wider text-rose-600 dark:text-rose-400">
                  Scan error{expandedScan.repoSlug ? ` · ${expandedScan.repoSlug}` : ''}
                </span>
                <button
                  type="button"
                  onClick={() => setExpandedScanId(null)}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  Hide
                </button>
              </div>
              <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-rose-700 dark:text-rose-300">
                {expandedScan.errorMessage}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {repos.length > 1 && (
          <select
            value={repoFilter}
            onChange={(e) => {
              setRepoFilter(e.target.value);
              setSelectedIds(new Set());
            }}
            className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value="all">All Repos</option>
            {repos.map((r) => (
              <option key={r.id} value={r.id}>
                {r.slug}
              </option>
            ))}
          </select>
        )}
        <select
          value={statusFilter}
          onChange={(e) => {
            setStatusFilter(e.target.value);
            setSelectedIds(new Set());
          }}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
        >
          <option value="open">Open</option>
          <option value="in_progress">In Progress</option>
          <option value="ignored">Ignored</option>
          <option value="resolved">Resolved</option>
          <option value="all">All Statuses</option>
        </select>
        <select
          value={categoryFilter}
          onChange={(e) => {
            setCategoryFilter(e.target.value);
            setSelectedIds(new Set());
          }}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
        >
          <option value="all">All Categories</option>
          <option value="vuln">Vulnerabilities</option>
          <option value="secret">Secrets</option>
          <option value="misconfig">Misconfigurations</option>
        </select>
        <select
          value={severityFilter}
          onChange={(e) => setSeverityFilter(e.target.value)}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
        >
          <option value="all">All Severities</option>
          <option value="critical">Critical</option>
          <option value="high">High</option>
          <option value="medium">Medium</option>
          <option value="low">Low</option>
        </select>
      </div>

      {/* Findings List */}
      {loading && !data ? (
        <div className="flex items-center justify-center rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-xs text-[var(--text-muted)]">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          Loading security findings…
        </div>
      ) : !data || data.findings.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-surface)] p-8 text-center text-xs text-[var(--text-muted)]">
          <ShieldAlert className="mx-auto mb-2 h-6 w-6 opacity-50" />
          {repos.length === 0
            ? 'Link a repository to this project to run security scans.'
            : 'No security findings match the current filters.'}
        </div>
      ) : (
        <div className="space-y-2">
          {data.findings.map((finding) => {
            const isSelected = selectedIds.has(finding.id);
            const isSelectable =
              finding.status === 'open' &&
              (!selectedAnchor ||
                (selectedAnchor.repoId === (finding.repoId ?? null) &&
                  selectedAnchor.category === finding.category));
            const isFixingThis = fixingIds.has(finding.id);
            const isUpdatingThis = updatingIds.has(finding.id);

            return (
              <div
                key={finding.id}
                className="flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
              >
                <div className="flex min-w-0 flex-1 items-start gap-3">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    disabled={!isSelected && !isSelectable}
                    onChange={() => toggleSelection(finding)}
                    title={
                      !isSelected && !isSelectable
                        ? 'Batch selection must share the same repository and category'
                        : 'Select for batch fix'
                    }
                    className="mt-1 h-4 w-4 rounded border-[var(--border-subtle)]"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-md border px-1.5 py-0.5 text-[10px] font-semibold uppercase ${SEVERITY_BADGE[finding.severity]}`}
                      >
                        {finding.severity}
                      </span>
                      <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-muted)] px-1.5 py-0.5 text-[10px] font-medium uppercase text-[var(--text-secondary)]">
                        {finding.category}
                      </span>
                      <span
                        className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${STATUS_BADGE[finding.status]}`}
                      >
                        {finding.status}
                      </span>
                      <span className="font-mono text-[11px] font-semibold text-[var(--text-primary)]">
                        {finding.ruleId}
                      </span>
                      {finding.repoSlug && (
                        <span className="text-[11px] text-[var(--text-muted)]">
                          · {finding.repoSlug}
                        </span>
                      )}
                    </div>
                    <div className="text-xs font-medium text-[var(--text-primary)]">
                      {finding.title}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-muted)]">
                      {finding.filePath && (
                        <span className="font-mono">
                          {finding.filePath}
                          {finding.startLine ? `:${finding.startLine}` : ''}
                        </span>
                      )}
                      {finding.packageName && (
                        <span>
                          {finding.packageName}{' '}
                          {finding.installedVer ? `${finding.installedVer}` : ''}
                          {finding.fixedVer ? ` → ${finding.fixedVer}` : ''}
                        </span>
                      )}
                      {finding.status === 'resolved' &&
                        (finding.resolvedReason || finding.resolvedAt) && (
                          <span className="text-emerald-700 dark:text-emerald-300">
                            {finding.resolvedReason === 'scan'
                              ? 'Resolved by scan'
                              : finding.resolvedReason === 'manual'
                                ? 'Resolved manually'
                                : 'Resolved'}
                            {finding.resolvedAt
                              ? ` · ${formatRelativeTime(finding.resolvedAt)}`
                              : ''}
                          </span>
                        )}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {finding.sessionId && (
                    <button
                      type="button"
                      onClick={() => onSelectSession(finding.sessionId!)}
                      className="rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-2.5 py-1 text-[11px] font-medium text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/20"
                    >
                      View Session
                    </button>
                  )}
                  {finding.status === 'open' && (
                    <button
                      type="button"
                      disabled={isFixingThis || isUpdatingThis}
                      onClick={() => void handleFix([finding.id])}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                    >
                      {isFixingThis ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Wrench className="h-3 w-3" />
                      )}
                      <span>Fix with Agent</span>
                    </button>
                  )}
                  {(finding.status === 'open' || finding.status === 'in_progress') && (
                    <button
                      type="button"
                      disabled={isUpdatingThis}
                      onClick={() => void handleUpdateStatus(finding, 'resolved')}
                      className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
                    >
                      <CheckCircle2 className="h-3 w-3" />
                      <span>Mark Resolved</span>
                    </button>
                  )}
                  {(finding.status === 'in_progress' ||
                    finding.status === 'ignored' ||
                    finding.status === 'resolved') && (
                    <button
                      type="button"
                      disabled={isUpdatingThis}
                      onClick={() => void handleUpdateStatus(finding, 'open')}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>Reopen</span>
                    </button>
                  )}
                  {(finding.status === 'open' || finding.status === 'in_progress') && (
                    <button
                      type="button"
                      disabled={isUpdatingThis}
                      onClick={() => void handleUpdateStatus(finding, 'ignored')}
                      className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    >
                      <EyeOff className="h-3 w-3" />
                      <span>Ignore</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
