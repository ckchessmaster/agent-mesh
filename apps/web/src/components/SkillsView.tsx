import { useEffect, useMemo, useState } from 'react';
import { formatSkillMarkdown } from '@agentmesh/shared';
import {
  ArrowLeft,
  BookOpen,
  Check,
  Copy,
  Download,
  FileCode2,
  Loader2,
  Package,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type { ProjectDto, SkillInfo, SkillSource, SkillsListResponse } from '../api/types';
import { CustomSkillModal } from './CustomSkillModal';
import { InstallNpxSkillModal } from './InstallNpxSkillModal';
import { MarkdownContent } from './MarkdownContent';

export interface SkillsViewProps {
  initialData?: SkillsListResponse | null;
  projects?: ProjectDto[];
  activeProjectId?: string | null;
  onStartWithSkill?: (skill: SkillInfo) => void;
  onSkillsChanged?: () => void;
}

const SOURCE_ORDER: readonly SkillSource[] = [
  'agentmesh',
  'agy',
  'copilot',
  'claude',
  'codex',
  'agents',
];

const SOURCE_LABELS: Record<SkillSource, string> = {
  agentmesh: 'AgentMesh',
  agy: 'Antigravity (agy)',
  copilot: 'Copilot CLI',
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  agents: 'Shared (.agents)',
};

function sourceBadgeClass(source: SkillSource): string {
  switch (source) {
    case 'agentmesh':
      return 'border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400';
    case 'agy':
      return 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-400';
    case 'copilot':
      return 'border-sky-600/35 dark:border-sky-500/35 bg-sky-500/15 text-sky-700 dark:text-sky-400';
    case 'claude':
      return 'border-orange-600/35 dark:border-orange-500/35 bg-orange-500/15 text-orange-800 dark:text-orange-400';
    case 'codex':
      return 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400';
    case 'agents':
      return 'border-zinc-500/35 bg-zinc-500/15 text-slate-700 dark:text-zinc-300';
  }
}

export function SkillsView({
  initialData = null,
  projects = [],
  activeProjectId = null,
  onStartWithSkill,
  onSkillsChanged,
}: SkillsViewProps) {
  const [data, setData] = useState<SkillsListResponse | null>(initialData);
  const [loading, setLoading] = useState(!initialData);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [sourceFilter, setSourceFilter] = useState<SkillSource | 'all' | 'custom' | 'packages'>(
    'all',
  );
  const [selectedId, setSelectedId] = useState<string | null>(
    initialData?.skills[0]?.id ?? null,
  );
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [modalState, setModalState] = useState<{
    open: boolean;
    editingSkill?: SkillInfo | null;
    cloneFromSkill?: SkillInfo | null;
  }>({ open: false });
  const [npxModalOpen, setNpxModalOpen] = useState(false);
  const [updatingPackageId, setUpdatingPackageId] = useState<string | null>(null);
  const [confirmUninstallPkgId, setConfirmUninstallPkgId] = useState<string | null>(null);
  const [uninstallingPkgId, setUninstallingPkgId] = useState<string | null>(null);
  const [packageNotice, setPackageNotice] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) {
      map.set(p.id, p.name);
    }
    return map;
  }, [projects]);

  const loadSkills = async (selectSkillId?: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.listSkills();
      setData(res);
      setSelectedId((prev) => {
        if (selectSkillId && res.skills.some((s) => s.id === selectSkillId)) {
          return selectSkillId;
        }
        if (prev && res.skills.some((s) => s.id === prev)) return prev;
        return res.skills[0]?.id ?? null;
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load skills');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!initialData) {
      void loadSkills();
    }
  }, [initialData]);

  const skills = data?.skills ?? [];
  const packages = data?.packages ?? [];
  const npxSkillInstallAvailable = Boolean(data?.npxSkillInstallAvailable);

  const customCount = useMemo(
    () => skills.filter((s) => s.scope === 'custom').length,
    [skills],
  );

  const availableSources = useMemo(() => {
    const present = new Set(skills.map((s) => s.source));
    return SOURCE_ORDER.filter((s) => present.has(s));
  }, [skills]);

  const filteredSkills = useMemo(() => {
    const q = search.trim().toLowerCase();
    return skills.filter((s) => {
      if (sourceFilter === 'packages') {
        return Boolean(s.packageId);
      }
      if (sourceFilter === 'custom') {
        if (s.scope !== 'custom') return false;
      } else if (sourceFilter !== 'all' && s.source !== sourceFilter) {
        return false;
      }
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.sourceLabel.toLowerCase().includes(q) ||
        (s.packageName?.toLowerCase().includes(q) ?? false) ||
        (s.slashCommand?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [skills, sourceFilter, search]);

  const selectedSkill =
    filteredSkills.find((s) => s.id === selectedId) ?? filteredSkills[0] ?? null;

  const handleCopy = async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((curr) => (curr === id ? null : curr)), 1800);
    } catch {
      // Clipboard unavailable in non-secure/SSR context
    }
  };

  const handleExportMarkdown = (skill: SkillInfo) => {
    const md = formatSkillMarkdown({
      name: skill.name,
      description: skill.description,
      content: skill.content,
    });
    const slug =
      skill.name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'skill';
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${slug}.SKILL.md`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const handleDeleteCustomSkill = async (skill: SkillInfo) => {
    if (!skill.customSkillId) return;
    setDeletingId(skill.customSkillId);
    setError(null);
    try {
      await apiClient.deleteCustomSkill(skill.customSkillId);
      setConfirmDeleteId(null);
      await loadSkills();
      onSkillsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete custom skill');
    } finally {
      setDeletingId(null);
    }
  };

  const handleUpdatePackage = async (pkgId: string, pkgName: string) => {
    setUpdatingPackageId(pkgId);
    setError(null);
    setPackageNotice(null);
    try {
      const res = await apiClient.updateSkillPackage(pkgId, { pruneStale: false });
      setPackageNotice(
        `Updated "${pkgName}": ${res.addedCount} added, ${res.updatedCount} updated.`,
      );
      await loadSkills();
      onSkillsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to update package "${pkgName}"`);
    } finally {
      setUpdatingPackageId(null);
    }
  };

  const handleUninstallPackage = async (pkgId: string, pkgName: string) => {
    setUninstallingPkgId(pkgId);
    setError(null);
    setPackageNotice(null);
    try {
      const res = await apiClient.deleteSkillPackage(pkgId);
      setConfirmUninstallPkgId(null);
      setPackageNotice(
        `Uninstalled "${pkgName}" (${res.removedSkillCount} skill${res.removedSkillCount === 1 ? '' : 's'} removed).`,
      );
      await loadSkills();
      onSkillsChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to uninstall package "${pkgName}"`);
    } finally {
      setUninstallingPkgId(null);
    }
  };

  const renderCustomBadges = (skill: SkillInfo) => {
    if (skill.scope !== 'custom') return null;
    const scopeText = skill.projectId
      ? projectNameById.get(skill.projectId) ?? 'Project'
      : 'Global';
    const triggerMode = skill.triggerMode ?? (skill.autoInject ? 'always' : 'manual');
    return (
      <>
        <span className="rounded-full border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
          {scopeText}
        </span>
        {triggerMode === 'auto' && (
          <span className="rounded-full border border-teal-600/35 dark:border-teal-500/35 bg-teal-500/10 px-1.5 py-0.5 text-[10px] font-medium text-teal-700 dark:text-teal-300">
            Auto-trigger
          </span>
        )}
        {triggerMode === 'always' && (
          <span className="rounded-full border border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
            Always inject
          </span>
        )}
        {triggerMode === 'manual' && (
          <span className="rounded-full border border-zinc-500/35 bg-zinc-500/10 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:text-zinc-400">
            Manual
          </span>
        )}
        {skill.modeHint === 'grill_me' && (
          <span className="rounded-full border border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-400">
            Plan
          </span>
        )}
        {skill.modeHint === 'autopilot' && (
          <span className="rounded-full border border-sky-600/35 dark:border-sky-500/35 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-400">
            Chat
          </span>
        )}
        {skill.enabled === false && (
          <span className="rounded-full border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-400">
            Disabled
          </span>
        )}
        {skill.packageName && (
          <span className="rounded-full border border-violet-600/35 dark:border-violet-500/35 bg-violet-500/10 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
            npx: {skill.packageName}
          </span>
        )}
        {skill.companionFileCount && skill.companionFileCount > 0 ? (
          <span className="rounded-full border border-zinc-500/35 bg-zinc-500/10 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:text-zinc-400">
            +{skill.companionFileCount} file{skill.companionFileCount === 1 ? '' : 's'}
          </span>
        ) : null}
      </>
    );
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-canvas)]">
      {/* Header & Filters */}
      <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-3 sm:px-6 sm:py-3.5">
        <div className="mx-auto max-w-6xl space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <BookOpen className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                <h2 className="text-base font-semibold text-[var(--text-primary)]">
                  Skills &amp; Workflows
                </h2>
                <span className="rounded-full bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                  {skills.length}
                </span>
              </div>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                Built-in AgentMesh workflows and <code className="font-mono">SKILL.md</code>{' '}
                definitions discovered across your runner CLIs.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {data && (
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${
                    data.runnerOnline
                      ? 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
                      : 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-400'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      data.runnerOnline ? 'bg-emerald-400' : 'bg-amber-400'
                    }`}
                  />
                  {data.runnerOnline ? 'Runner online' : 'Runner offline (built-ins only)'}
                </span>
              )}

              <button
                type="button"
                onClick={() => setNpxModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 px-3 py-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-300 transition hover:bg-indigo-500/20"
              >
                <Package className="h-3.5 w-3.5" />
                Install via npx
              </button>

              <button
                type="button"
                onClick={() => setModalState({ open: true })}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-indigo-500"
              >
                <Plus className="h-3.5 w-3.5" />
                New Skill
              </button>

              <button
                type="button"
                disabled={loading}
                onClick={() => void loadSkills()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-50"
              >
                {loading ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                Refresh
              </button>
            </div>
          </div>

          {error && (
            <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
              {error}
            </div>
          )}

          {packageNotice && (
            <div className="rounded-xl border border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-400">
              {packageNotice}
            </div>
          )}

          {data?.runnerError && data.runnerOnline && (
            <div className="rounded-xl border border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-400">
              Runner skill scan warning: {data.runnerError}
            </div>
          )}

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search skills by name, description, or /command…"
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] py-2 pl-9 pr-3 text-base text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-indigo-500 focus:outline-none sm:py-1.5 sm:text-xs"
              />
            </div>

            <div className="no-scrollbar flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible sm:pb-0">
              <button
                type="button"
                onClick={() => setSourceFilter('all')}
                className={`shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition sm:py-1 ${
                  sourceFilter === 'all'
                    ? 'bg-indigo-600 text-white'
                    : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                All ({skills.length})
              </button>
              <button
                type="button"
                onClick={() => setSourceFilter('custom')}
                className={`shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition sm:py-1 ${
                  sourceFilter === 'custom'
                    ? 'bg-indigo-600 text-white'
                    : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                Custom ({customCount})
              </button>
              {packages.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSourceFilter('packages')}
                  className={`shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition sm:py-1 ${
                    sourceFilter === 'packages'
                      ? 'bg-indigo-600 text-white'
                      : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  npx Packages ({packages.length})
                </button>
              )}
              {availableSources.map((src) => {
                const count = skills.filter((s) => s.source === src).length;
                return (
                  <button
                    key={src}
                    type="button"
                    onClick={() => setSourceFilter(src)}
                    className={`shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-[11px] font-medium transition sm:py-1 ${
                      sourceFilter === src
                        ? 'bg-indigo-600 text-white'
                        : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {SOURCE_LABELS[src]} ({count})
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {sourceFilter === 'packages' && packages.length > 0 && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-3 sm:px-6">
          <div className="mx-auto max-w-6xl space-y-2">
            {packages.map((pkg) => (
              <div
                key={pkg.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2.5"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Package className="h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                    <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                      {pkg.name}
                    </span>
                    <span className="rounded-full bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                      {pkg.skillCount ?? 0} skill{(pkg.skillCount ?? 0) === 1 ? '' : 's'}
                    </span>
                    <span className="rounded-full border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                      {pkg.projectId ? projectNameById.get(pkg.projectId) ?? 'Project' : 'Global'}
                    </span>
                  </div>
                  <p className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]">
                    {pkg.command}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={updatingPackageId === pkg.id || !npxSkillInstallAvailable}
                    onClick={() => void handleUpdatePackage(pkg.id, pkg.name)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-50"
                  >
                    {updatingPackageId === pkg.id ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3 w-3" />
                    )}
                    Update
                  </button>

                  {confirmUninstallPkgId === pkg.id ? (
                    <div className="inline-flex items-center gap-1 rounded-lg border border-rose-600/40 bg-rose-500/10 px-2 py-0.5">
                      <button
                        type="button"
                        disabled={uninstallingPkgId === pkg.id}
                        onClick={() => void handleUninstallPackage(pkg.id, pkg.name)}
                        className="rounded bg-rose-600 px-1.5 py-0.5 text-[10px] font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                      >
                        {uninstallingPkgId === pkg.id ? 'Removing…' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmUninstallPkgId(null)}
                        className="rounded px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
                      >
                        Cancel
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmUninstallPkgId(pkg.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-600/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-400 hover:bg-rose-500/20"
                    >
                      <Trash2 className="h-3 w-3" />
                      Uninstall
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Master-Detail Body */}
      <div className="mx-auto flex min-h-0 w-full max-w-6xl min-w-0 flex-1 flex-col md:flex-row">
        {/* Skill List */}
        <div
          className={`${
            mobileDetailOpen ? 'hidden md:block' : 'flex-1 md:flex-none'
          } min-h-0 overflow-y-auto overscroll-contain border-b border-[var(--border-subtle)] p-3 md:w-80 md:border-b-0 md:border-r lg:w-96`}
        >
          {loading && skills.length === 0 ? (
            <div className="flex items-center justify-center py-12 text-xs text-[var(--text-muted)]">
              <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              Discovering skills…
            </div>
          ) : filteredSkills.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
              No matching skills found.
            </div>
          ) : (
            <div className="space-y-1.5">
              {filteredSkills.map((skill) => {
                const active = selectedSkill?.id === skill.id;
                return (
                  <button
                    key={skill.id}
                    type="button"
                    onClick={() => {
                      setSelectedId(skill.id);
                      setMobileDetailOpen(true);
                    }}
                    className={`w-full rounded-xl border p-3 text-left transition ${
                      active
                        ? 'border-indigo-500/50 bg-[var(--accent-soft)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-elevated)]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          {skill.name}
                        </span>
                        {skill.slashCommand && (
                          <code className="shrink-0 rounded bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] text-indigo-700 dark:text-indigo-400">
                            {skill.slashCommand}
                          </code>
                        )}
                      </div>
                      <span
                        className={`shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${sourceBadgeClass(
                          skill.source,
                        )}`}
                      >
                        {skill.sourceLabel}
                      </span>
                    </div>
                    {skill.description && (
                      <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-[var(--text-secondary)]">
                        {skill.description}
                      </p>
                    )}
                    {skill.scope === 'custom' && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1">
                        {renderCustomBadges(skill)}
                      </div>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Skill Detail */}
        <div
          className={`${
            mobileDetailOpen ? 'flex-1' : 'hidden md:block md:flex-1'
          } min-h-0 min-w-0 overflow-y-auto overscroll-contain p-3.5 sm:p-6`}
        >
          {!selectedSkill ? (
            <div className="flex h-full items-center justify-center text-xs text-[var(--text-muted)]">
              Select a skill to view its documentation.
            </div>
          ) : (
            <div className="space-y-4">
              {/* Mobile Back-to-List Sticky Header */}
              <div className="sticky top-0 z-10 -mx-3.5 -mt-3.5 mb-1 flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)]/95 px-3.5 py-2.5 backdrop-blur md:hidden">
                <button
                  type="button"
                  onClick={() => setMobileDetailOpen(false)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)]"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  <span>All Skills</span>
                </button>
                <span className="min-w-0 truncate text-xs font-semibold text-[var(--text-secondary)]">
                  {selectedSkill.name}
                </span>
              </div>

              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--border-subtle)] pb-4">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-lg font-semibold text-[var(--text-primary)]">
                      {selectedSkill.name}
                    </h3>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${sourceBadgeClass(
                        selectedSkill.source,
                      )}`}
                    >
                      {selectedSkill.sourceLabel}
                    </span>
                    <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
                      {selectedSkill.scope}
                    </span>
                    {renderCustomBadges(selectedSkill)}
                  </div>
                  {selectedSkill.description && (
                    <p className="mt-1.5 text-xs leading-relaxed text-[var(--text-secondary)]">
                      {selectedSkill.description}
                    </p>
                  )}
                  {selectedSkill.filePath && (
                    <div className="mt-2 flex items-center gap-1.5 font-mono text-[11px] text-[var(--text-muted)]">
                      <FileCode2 className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{selectedSkill.filePath}</span>
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  {selectedSkill.slashCommand && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleCopy(selectedSkill.slashCommand!, `${selectedSkill.id}:cmd`)
                      }
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                    >
                      {copiedId === `${selectedSkill.id}:cmd` ? (
                        <Check className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
                      ) : (
                        <Terminal className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />
                      )}
                      {selectedSkill.slashCommand}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => void handleCopy(selectedSkill.content, selectedSkill.id)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                  >
                    {copiedId === selectedSkill.id ? (
                      <Check className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" />
                    )}
                    {copiedId === selectedSkill.id ? 'Copied' : 'Copy Markdown'}
                  </button>

                  {selectedSkill.editable && selectedSkill.customSkillId ? (
                    <>
                      <button
                        type="button"
                        onClick={() => handleExportMarkdown(selectedSkill)}
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Export SKILL.md
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setModalState({ open: true, editingSkill: selectedSkill })
                        }
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        Edit
                      </button>

                      {confirmDeleteId === selectedSkill.customSkillId ? (
                        <div className="inline-flex items-center gap-1.5 rounded-xl border border-rose-600/40 dark:border-rose-500/40 bg-rose-500/10 px-2.5 py-1">
                          <span className="text-[11px] text-rose-700 dark:text-rose-300">Delete?</span>
                          <button
                            type="button"
                            disabled={deletingId === selectedSkill.customSkillId}
                            onClick={() => void handleDeleteCustomSkill(selectedSkill)}
                            className="rounded-lg bg-rose-600 px-2 py-0.5 text-[11px] font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                          >
                            {deletingId === selectedSkill.customSkillId ? 'Deleting…' : 'Confirm'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="rounded-lg px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(selectedSkill.customSkillId!)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-700 dark:text-rose-400 hover:bg-rose-500/20"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Delete
                        </button>
                      )}
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() =>
                        setModalState({ open: true, cloneFromSkill: selectedSkill })
                      }
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                    >
                      <Copy className="h-3.5 w-3.5" />
                      Clone as Custom Skill
                    </button>
                  )}

                  {onStartWithSkill &&
                    (selectedSkill.slashCommand || selectedSkill.scope === 'custom') && (
                      <button
                        type="button"
                        onClick={() => onStartWithSkill(selectedSkill)}
                        className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
                      >
                        <Sparkles className="h-3.5 w-3.5" />
                        Run in Active Session
                      </button>
                    )}
                </div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
                <MarkdownContent content={selectedSkill.content} />
              </div>
            </div>
          )}
        </div>
      </div>

      {modalState.open && (
        <CustomSkillModal
          projects={projects}
          defaultProjectId={activeProjectId}
          editingSkill={modalState.editingSkill ?? null}
          cloneFromSkill={modalState.cloneFromSkill ?? null}
          onClose={() => setModalState({ open: false })}
          onSaved={(saved) => {
            setModalState({ open: false });
            setMobileDetailOpen(true);
            void loadSkills(saved.skillInfo.id);
            onSkillsChanged?.();
          }}
        />
      )}

      {npxModalOpen && (
        <InstallNpxSkillModal
          projects={projects}
          defaultProjectId={activeProjectId}
          npxSkillInstallAvailable={npxSkillInstallAvailable}
          onClose={() => setNpxModalOpen(false)}
          onInstalled={(res) => {
            setNpxModalOpen(false);
            setMobileDetailOpen(true);
            setPackageNotice(
              `Installed "${res.package.name}" (${res.addedCount} skill${res.addedCount === 1 ? '' : 's'}).`,
            );
            void loadSkills(res.skillInfos[0]?.id);
            onSkillsChanged?.();
          }}
        />
      )}
    </div>
  );
}
