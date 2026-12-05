import { useEffect, useState } from 'react';
import type { ShipPolicyMode } from '@agentmesh/shared';
import {
  CheckSquare,
  FileText,
  GitPullRequest,
  Layers,
  Loader2,
  RefreshCw,
  Rocket,
  Search,
  Server,
  Square,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  GitHubIssueDto,
  ProjectDto,
  ProviderStatusItem,
  RepoDto,
  RoutingPolicyDto,
  SessionDto,
} from '../api/types';
import { buildRoutingOptions } from '../utils/composer';
import { parseMilestoneTasksPreview } from '../utils/format';

export interface BatchDispatchModalProps {
  projects?: ProjectDto[];
  defaultProjectId?: string | null;
  repos: RepoDto[];
  defaultRepoId: string | null;
  providerStatuses: ProviderStatusItem[];
  policy?: RoutingPolicyDto | null;
  onClose: () => void;
  onDispatched: (sessions: SessionDto[]) => void;
}

export function BatchDispatchModal({
  projects = [],
  defaultProjectId = null,
  repos,
  defaultRepoId,
  providerStatuses,
  policy = null,
  onClose,
  onDispatched,
}: BatchDispatchModalProps) {
  const [projectId, setProjectId] = useState<string>(defaultProjectId ?? '');
  const selectedProject = projects.find((p) => p.id === projectId) ?? null;
  const scopedRepos =
    selectedProject && selectedProject.repoIds.length > 0
      ? repos.filter((r) => selectedProject.repoIds.includes(r.id))
      : repos;
  const [repoId, setRepoId] = useState(
    defaultRepoId ?? scopedRepos[0]?.id ?? repos[0]?.id ?? '',
  );
  const [mode, setMode] = useState<'issues' | 'milestone_markdown'>('issues');

  // GitHub issues tab state
  const [issues, setIssues] = useState<GitHubIssueDto[]>([]);
  const [issuesLoading, setIssuesLoading] = useState(false);
  const [issuesError, setIssuesError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIssueNumbers, setSelectedIssueNumbers] = useState<number[]>([]);

  // Milestone markdown tab state
  const [milestoneMarkdown, setMilestoneMarkdown] = useState('');

  // Shared dispatch controls
  const [routingOverride, setRoutingOverride] = useState('');
  const [shipMode, setShipMode] = useState<ShipPolicyMode>('pr_only');
  const [homelabContextEnabled, setHomelabContextEnabled] = useState(false);
  const [autoStart, setAutoStart] = useState(true);
  const [dispatching, setDispatching] = useState(false);
  const [dispatchError, setDispatchError] = useState<string | null>(null);

  const routingOptions = buildRoutingOptions(providerStatuses, policy);

  const loadIssues = async (targetRepoId: string) => {
    if (!targetRepoId) return;
    setIssuesLoading(true);
    setIssuesError(null);
    setSelectedIssueNumbers([]);
    try {
      const list = await apiClient.listRepoIssues(targetRepoId);
      setIssues(list);
    } catch (err) {
      setIssues([]);
      setIssuesError(err instanceof Error ? err.message : 'Failed to load GitHub issues');
    } finally {
      setIssuesLoading(false);
    }
  };

  useEffect(() => {
    if (mode === 'issues' && repoId) {
      void loadIssues(repoId);
    }
  }, [mode, repoId]);

  const filteredIssues = issues.filter((issue) => {
    if (!searchQuery.trim()) return true;
    const q = searchQuery.toLowerCase();
    return (
      issue.title.toLowerCase().includes(q) ||
      String(issue.number).includes(q)
    );
  });

  const toggleIssue = (num: number) => {
    setSelectedIssueNumbers((prev) =>
      prev.includes(num) ? prev.filter((n) => n !== num) : [...prev, num],
    );
  };

  const parsedMilestoneTasks = parseMilestoneTasksPreview(milestoneMarkdown);
  const dispatchCount =
    mode === 'issues' ? selectedIssueNumbers.length : parsedMilestoneTasks.length;

  const canDispatch =
    Boolean(repoId) &&
    !dispatching &&
    (mode === 'issues'
      ? selectedIssueNumbers.length > 0
      : milestoneMarkdown.trim().length > 0);

  const handleDispatch = async () => {
    if (!canDispatch) return;
    setDispatching(true);
    setDispatchError(null);

    try {
      const selectedIssues = issues
        .filter((i) => selectedIssueNumbers.includes(i.number))
        .map((i) => ({
          number: i.number,
          title: i.title,
          body: i.body ?? null,
          url: i.htmlUrl ?? i.url,
        }));

      const res = await apiClient.createBatchSessions(repoId, {
        projectId: projectId || null,
        mode,
        ...(mode === 'issues'
          ? { issues: selectedIssues }
          : { milestoneMarkdown }),
        routingOverride: routingOverride || null,
        shipPolicy: { mode: shipMode },
        homelabContextEnabled,
        autoStart,
      });

      onDispatched(res.sessions);
    } catch (err) {
      setDispatchError(err instanceof Error ? err.message : 'Batch dispatch failed');
    } finally {
      setDispatching(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-xs sm:items-center sm:p-4">
      <div className="flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl sm:rounded-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5 sm:py-3.5">
          <div className="flex items-center gap-2">
            <Layers className="h-5 w-5 text-indigo-400" />
            <div>
              <h3 className="text-base font-semibold text-[var(--text-primary)]">
                Parallel Batch Dispatch
              </h3>
              <p className="text-[11px] text-[var(--text-secondary)]">
                Launch isolated worktree sessions across GitHub issues or a Milestone spec.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs sm:p-5">
          {/* Project + Repo + Mode Switcher */}
          {projects.length > 0 && (
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Project (optional)
              </span>
              <select
                value={projectId}
                onChange={(e) => {
                  const nextProjId = e.target.value;
                  setProjectId(nextProjId);
                  const proj = projects.find((p) => p.id === nextProjId);
                  if (proj && proj.repoIds.length > 0 && !proj.repoIds.includes(repoId)) {
                    setRepoId(proj.repoIds[0]!);
                  }
                }}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              >
                <option value="">No Project (ungrouped)</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Target Repository
              </span>
              <select
                value={repoId}
                onChange={(e) => setRepoId(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              >
                {scopedRepos.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>

            <div>
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Batch Source
              </span>
              <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
                <button
                  type="button"
                  onClick={() => setMode('issues')}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition ${
                    mode === 'issues'
                      ? 'bg-indigo-600 text-white'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <GitPullRequest className="h-3.5 w-3.5" />
                  GitHub Issues
                </button>
                <button
                  type="button"
                  onClick={() => setMode('milestone_markdown')}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-lg py-1.5 font-medium transition ${
                    mode === 'milestone_markdown'
                      ? 'bg-indigo-600 text-white'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <FileText className="h-3.5 w-3.5" />
                  Milestone MD
                </button>
              </div>
            </div>
          </div>

          {/* GitHub Issues Selector */}
          {mode === 'issues' && (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="relative flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter open issues by # or title…"
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] py-1.5 pl-8 pr-3 text-base text-[var(--text-primary)] sm:text-xs"
                  />
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() =>
                      setSelectedIssueNumbers(filteredIssues.map((i) => i.number))
                    }
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] hover:bg-[var(--bg-subtle)]"
                  >
                    Select All
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedIssueNumbers([])}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] hover:bg-[var(--bg-subtle)]"
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    disabled={issuesLoading}
                    onClick={() => void loadIssues(repoId)}
                    className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-1.5 hover:bg-[var(--bg-subtle)]"
                    title="Reload issues"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${issuesLoading ? 'animate-spin' : ''}`} />
                  </button>
                </div>
              </div>

              {issuesError && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-rose-400">
                  {issuesError}
                </div>
              )}

              <div className="max-h-60 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-2">
                {issuesLoading ? (
                  <div className="flex items-center justify-center py-8 text-[var(--text-muted)]">
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Fetching open GitHub issues…
                  </div>
                ) : filteredIssues.length === 0 ? (
                  <div className="py-8 text-center text-[var(--text-muted)]">
                    No open issues found for this repository.
                  </div>
                ) : (
                  filteredIssues.map((issue) => {
                    const checked = selectedIssueNumbers.includes(issue.number);
                    return (
                      <button
                        key={issue.number}
                        type="button"
                        onClick={() => toggleIssue(issue.number)}
                        className={`flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition ${
                          checked
                            ? 'bg-indigo-500/15 ring-1 ring-indigo-500/40'
                            : 'hover:bg-[var(--bg-elevated)]'
                        }`}
                      >
                        {checked ? (
                          <CheckSquare className="mt-0.5 h-4 w-4 shrink-0 text-indigo-400" />
                        ) : (
                          <Square className="mt-0.5 h-4 w-4 shrink-0 text-[var(--text-muted)]" />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-[11px] font-semibold text-indigo-400">
                              #{issue.number}
                            </span>
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              {issue.title}
                            </span>
                          </div>
                          {issue.labels && issue.labels.length > 0 && (
                            <div className="mt-1 flex flex-wrap gap-1">
                              {issue.labels.map((lbl, idx) => {
                                const name = typeof lbl === 'string' ? lbl : lbl.name;
                                return (
                                  <span
                                    key={idx}
                                    className="rounded-md bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                                  >
                                    {name}
                                  </span>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {/* Milestone Markdown Paste */}
          {mode === 'milestone_markdown' && (
            <div className="space-y-2">
              <textarea
                rows={8}
                value={milestoneMarkdown}
                onChange={(e) => setMilestoneMarkdown(e.target.value)}
                placeholder={`## Task 1: Add Redis rate limiting\nDetails and acceptance criteria...\n\n## Task 2: Add health check endpoint\nDetails...`}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-3 font-mono text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
              />
              {parsedMilestoneTasks.length > 0 && (
                <div className="rounded-xl border border-indigo-500/25 bg-indigo-500/10 px-3 py-2 text-[11px] text-indigo-300">
                  Detected <strong>{parsedMilestoneTasks.length}</strong> task
                  {parsedMilestoneTasks.length === 1 ? '' : 's'}:{' '}
                  {parsedMilestoneTasks.slice(0, 3).join(' · ')}
                  {parsedMilestoneTasks.length > 3 ? ` +${parsedMilestoneTasks.length - 3} more` : ''}
                </div>
              )}
            </div>
          )}

          {/* Shared Options */}
          <div className="grid gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Routing Tier / Provider
              </span>
              <select
                value={routingOverride}
                onChange={(e) => setRoutingOverride(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[var(--text-primary)]"
              >
                {routingOptions.map((opt) => (
                  <option key={opt.value ?? 'auto'} value={opt.value ?? ''}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Ship Policy
              </span>
              <select
                value={shipMode}
                onChange={(e) => setShipMode(e.target.value as ShipPolicyMode)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[var(--text-primary)]"
              >
                <option value="pr_only">PR Only</option>
                <option value="auto_merge">Auto-Merge on Green</option>
                <option value="merge_and_release">Merge + Release</option>
              </select>
            </label>

            <label className="flex items-center gap-2 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={homelabContextEnabled}
                onChange={(e) => setHomelabContextEnabled(e.target.checked)}
                className="accent-indigo-600"
              />
              <Server className="h-3.5 w-3.5 text-emerald-400" />
              <span>Homelab K8s (RO) context</span>
            </label>

            <label className="flex items-center gap-2 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={autoStart}
                onChange={(e) => setAutoStart(e.target.checked)}
                className="accent-indigo-600"
              />
              <Rocket className="h-3.5 w-3.5 text-indigo-400" />
              <span>Auto-start turns immediately</span>
            </label>
          </div>

          {dispatchError && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-2.5 text-rose-400">
              {dispatchError}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="safe-bottom flex items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-4 py-3 sm:px-5 sm:py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-[var(--border-strong)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canDispatch}
            onClick={() => void handleDispatch()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-40"
          >
            {dispatching ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Layers className="h-3.5 w-3.5" />
            )}
            <span>
              Launch {dispatchCount > 0 ? dispatchCount : ''} Parallel Session
              {dispatchCount === 1 ? '' : 's'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
