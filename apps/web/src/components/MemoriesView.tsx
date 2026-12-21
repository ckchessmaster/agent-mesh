import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MemoryCategory, MemoryDto, MemoryScope, MemorySource } from '@agentmesh/shared';
import {
  Brain,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Globe,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Tag,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type { ProjectDto } from '../api/types';
import { formatRelativeTime } from '../utils/format';
import { MarkdownContent } from './MarkdownContent';
import { MemoryModal } from './MemoryModal';

export interface MemoriesViewProps {
  projects: ProjectDto[];
  /**
   * When set, the view is scoped to this project (embedded in ProjectDashboard):
   * shows the project's memories plus global ones, with a project filter hidden.
   */
  projectId?: string | null;
  /** Hide the scope filter row (project-scoped embedding). */
  hideScopeFilter?: boolean;
  /** Default scope when creating a memory (project embedding defaults to `project`). */
  defaultScope?: MemoryScope;
  /**
   * When true, omit the dedicated scroll container and outer page padding so an ancestor
   * scroll container (e.g. ProjectDashboard) owns scrolling.
   */
  embedded?: boolean;
  onMemoriesChanged?: () => void;
  onOpenProject?: (projectId: string) => void;
  onOpenSession?: (sessionId: string) => void;
}

const CATEGORY_OPTIONS: Array<{ value: MemoryCategory | 'all'; label: string }> = [
  { value: 'all', label: 'All categories' },
  { value: 'preference', label: 'Preference' },
  { value: 'architecture', label: 'Architecture' },
  { value: 'convention', label: 'Convention' },
  { value: 'fact', label: 'Fact' },
  { value: 'workflow', label: 'Workflow' },
  { value: 'troubleshooting', label: 'Troubleshooting' },
  { value: 'other', label: 'Other' },
];

const SOURCE_OPTIONS: Array<{ value: MemorySource | 'all'; label: string }> = [
  { value: 'all', label: 'All sources' },
  { value: 'user', label: 'User' },
  { value: 'agent', label: 'Agent' },
];

const PAGE_SIZE = 30;
/** Max tag pills rendered per memory card before collapsing behind a "+N" pill. */
const CARD_TAG_LIMIT = 3;
/** Max tag chips rendered in the filter strip before a "more" toggle. */
const FILTER_TAG_LIMIT = 10;

/** Sorts tags by cross-list frequency (desc); the stable sort keeps insertion order for ties. */
export function sortTagsByFrequency(
  tags: readonly string[],
  frequency: ReadonlyMap<string, number>,
): string[] {
  return [...tags].sort((a, b) => (frequency.get(b) ?? 0) - (frequency.get(a) ?? 0));
}

interface MemoryTagPillsProps {
  tags: readonly string[];
  /** Cross-memory tag counts used to order pills (most useful first). */
  frequency: ReadonlyMap<string, number>;
  expanded: boolean;
  activeTag: string | null;
  onSelectTag: (tag: string) => void;
  /** Called when the "+N" overflow pill is clicked (expands the card). */
  onOverflowClick: () => void;
}

/** Tag pills for one memory card: frequency-ordered, capped, with a "+N" expand pill. */
export function MemoryTagPills({
  tags,
  frequency,
  expanded,
  activeTag,
  onSelectTag,
  onOverflowClick,
}: MemoryTagPillsProps) {
  if (tags.length === 0) return null;
  const sorted = sortTagsByFrequency(tags, frequency);
  const visible = expanded ? sorted : sorted.slice(0, CARD_TAG_LIMIT);
  const hiddenCount = sorted.length - visible.length;
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-1">
      {visible.map((tag) => (
        <button
          key={tag}
          type="button"
          onClick={() => onSelectTag(tag)}
          className={`rounded-full border px-1.5 py-0.5 text-[10px] transition ${
            activeTag === tag
              ? 'border-violet-500/50 bg-violet-500/20 text-violet-700 dark:text-violet-300'
              : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
          }`}
        >
          {tag}
        </button>
      ))}
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={onOverflowClick}
          className="rounded-full border border-dashed border-[var(--border-strong)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
          title="Show all tags"
        >
          +{hiddenCount}
        </button>
      )}
    </div>
  );
}

interface MemoryTagFilterStripProps {
  /** Frequency-ordered unique tags across the loaded memories. */
  knownTags: readonly string[];
  activeTag: string | null;
  showAll: boolean;
  onSelectTag: (tag: string) => void;
  onToggleShowAll: () => void;
}

/** Filter strip above the memory list: top-N chips by frequency plus a "more" toggle. */
export function MemoryTagFilterStrip({
  knownTags,
  activeTag,
  showAll,
  onSelectTag,
  onToggleShowAll,
}: MemoryTagFilterStripProps) {
  if (knownTags.length === 0) return null;
  const top = knownTags.slice(0, FILTER_TAG_LIMIT);
  // Keep the active filter visible even when it ranks below the cutoff.
  const visible = showAll
    ? knownTags
    : activeTag && !top.includes(activeTag)
      ? [...top, activeTag]
      : top;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Tag className="h-3 w-3 text-[var(--text-muted)]" />
      {visible.map((tag) => (
        <button
          key={tag}
          type="button"
          onClick={() => onSelectTag(tag)}
          className={`rounded-full border px-2 py-0.5 text-[10px] font-medium transition ${
            activeTag === tag
              ? 'border-violet-500/50 bg-violet-500/20 text-violet-700 dark:text-violet-300'
              : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
          }`}
        >
          {tag}
        </button>
      ))}
      {knownTags.length > FILTER_TAG_LIMIT && (
        <button
          type="button"
          onClick={onToggleShowAll}
          className="rounded-full border border-dashed border-[var(--border-strong)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
        >
          {showAll ? 'less ▴' : `more ▾ (${knownTags.length - FILTER_TAG_LIMIT})`}
        </button>
      )}
    </div>
  );
}

function categoryBadgeClass(category: MemoryCategory): string {
  switch (category) {
    case 'preference':
      return 'border-pink-600/35 dark:border-pink-500/35 bg-pink-500/15 text-pink-700 dark:text-pink-400';
    case 'architecture':
      return 'border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400';
    case 'convention':
      return 'border-sky-600/35 dark:border-sky-500/35 bg-sky-500/15 text-sky-700 dark:text-sky-400';
    case 'fact':
      return 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400';
    case 'workflow':
      return 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-400';
    case 'troubleshooting':
      return 'border-orange-600/35 dark:border-orange-500/35 bg-orange-500/15 text-orange-800 dark:text-orange-400';
    default:
      return 'border-zinc-500/35 bg-zinc-500/15 text-slate-700 dark:text-zinc-300';
  }
}

export function MemoriesView({
  projects,
  projectId = null,
  hideScopeFilter = false,
  defaultScope = 'global',
  embedded = false,
  onMemoriesChanged,
  onOpenProject,
  onOpenSession,
}: MemoriesViewProps) {
  const [memories, setMemories] = useState<MemoryDto[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [searchInput, setSearchInput] = useState('');
  const [query, setQuery] = useState('');
  const [scopeFilter, setScopeFilter] = useState<'all' | MemoryScope>(
    projectId ? 'all' : 'all',
  );
  const [projectFilter, setProjectFilter] = useState<string>(projectId ?? '');
  const [categoryFilter, setCategoryFilter] = useState<MemoryCategory | 'all'>('all');
  const [sourceFilter, setSourceFilter] = useState<MemorySource | 'all'>('all');
  const [pinnedOnly, setPinnedOnly] = useState(false);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [showAllTags, setShowAllTags] = useState(false);

  const [modalState, setModalState] = useState<{ open: boolean; memory: MemoryDto | null }>({
    open: false,
    memory: null,
  });
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);

  const load = useCallback(
    async (options: { offset?: number; append?: boolean } = {}) => {
      const offset = options.offset ?? 0;
      if (offset === 0) {
        setLoading(true);
      } else {
        setLoadingMore(true);
      }
      setError(null);
      try {
        const res = await apiClient.listMemories({
          q: query.trim() || undefined,
          scope: scopeFilter,
          projectId: projectId ?? (projectFilter.trim() || undefined),
          category: categoryFilter === 'all' ? undefined : categoryFilter,
          source: sourceFilter === 'all' ? undefined : sourceFilter,
          tag: tagFilter ?? undefined,
          pinned: pinnedOnly || undefined,
          limit: PAGE_SIZE,
          offset,
        });
        setMemories((prev) => (options.append ? [...prev, ...res.memories] : res.memories));
        setTotal(res.total);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load memories');
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [query, scopeFilter, projectFilter, projectId, categoryFilter, sourceFilter, pinnedOnly, tagFilter, hideScopeFilter],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Debounced search
  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      setQuery(searchInput);
    }, 300);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [searchInput]);

  const tagFrequency = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of memories) {
      for (const t of m.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return counts;
  }, [memories]);

  // Frequency-ordered (desc, alphabetical tiebreak) so the most useful tags surface first.
  const knownTags = useMemo(() => {
    const tags = new Set<string>();
    for (const m of memories) {
      for (const t of m.tags) tags.add(t);
    }
    return Array.from(tags).sort((a, b) => {
      const diff = (tagFrequency.get(b) ?? 0) - (tagFrequency.get(a) ?? 0);
      return diff !== 0 ? diff : a.localeCompare(b);
    });
  }, [memories, tagFrequency]);

  const handleTogglePin = async (memory: MemoryDto) => {
    setBusyId(memory.id);
    try {
      await apiClient.updateMemory(memory.id, { pinned: !memory.pinned });
      await load();
      onMemoriesChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update memory');
    } finally {
      setBusyId(null);
    }
  };

  const handlePromoteToGlobal = async (memory: MemoryDto) => {
    setBusyId(memory.id);
    try {
      await apiClient.updateMemory(memory.id, { scope: 'global', projectId: null });
      await load();
      onMemoriesChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to move memory');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (memory: MemoryDto) => {
    setBusyId(memory.id);
    try {
      await apiClient.deleteMemory(memory.id);
      setConfirmDeleteId(null);
      await load();
      onMemoriesChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete memory');
    } finally {
      setBusyId(null);
    }
  };

  const toggleExpanded = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const hasActiveFilters =
    Boolean(query.trim()) ||
    scopeFilter !== 'all' ||
    Boolean(projectFilter.trim()) ||
    categoryFilter !== 'all' ||
    sourceFilter !== 'all' ||
    pinnedOnly ||
    Boolean(tagFilter);

  const clearFilters = () => {
    setSearchInput('');
    setQuery('');
    setScopeFilter('all');
    if (!projectId) setProjectFilter('');
    setCategoryFilter('all');
    setSourceFilter('all');
    setPinnedOnly(false);
    setTagFilter(null);
  };

  const content = (
    <>
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-violet-600/35 dark:border-violet-500/35 bg-violet-500/15 text-violet-700 dark:text-violet-400">
              <Brain className="h-4.5 w-4.5" />
            </div>
            <div>
              <h2 className="text-base font-semibold text-[var(--text-primary)]">
                {projectId ? 'Project Memory' : 'Memory'}
              </h2>
              <p className="text-[11px] text-[var(--text-secondary)]">
                {projectId
                  ? `Persistent knowledge scoped to ${projectNameById.get(projectId) ?? 'this project'} (plus global memories).`
                  : 'Persistent global & project knowledge shared across sessions and harnesses.'}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void load()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              title="Refresh memories"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={() => setModalState({ open: true, memory: null })}
              className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-3 py-1.5 text-[11px] font-medium text-white hover:bg-violet-500"
            >
              <Plus className="h-3.5 w-3.5" />
              New Memory
            </button>
          </div>
        </div>

        {/* Search & filters */}
        <div className="space-y-2.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <div className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search memories (full-text)…"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] py-2 pl-9 pr-3 text-xs text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!hideScopeFilter && (
              <div className="flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
                {(['all', 'global', 'project'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => setScopeFilter(value)}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-medium capitalize transition ${
                      scopeFilter === value
                        ? 'bg-violet-600 text-white'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {value === 'all' ? 'All' : value}
                  </button>
                ))}
              </div>
            )}

            {!projectId && (
              <select
                value={projectFilter}
                onChange={(e) => setProjectFilter(e.target.value)}
                className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
                aria-label="Filter by project"
              >
                <option value="">All projects</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}

            <select
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as MemoryCategory | 'all')}
              className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
              aria-label="Filter by category"
            >
              {CATEGORY_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <select
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value as MemorySource | 'all')}
              className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
              aria-label="Filter by source"
            >
              {SOURCE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => setPinnedOnly((p) => !p)}
              className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium transition ${
                pinnedOnly
                  ? 'border-violet-600/45 dark:border-violet-500/45 bg-violet-500/15 text-violet-700 dark:text-violet-300'
                  : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              title="Show pinned memories only"
            >
              <Pin className="h-3 w-3" />
              Pinned
            </button>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={clearFilters}
                className="inline-flex items-center gap-1 rounded-xl px-2 py-1.5 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
                Clear
              </button>
            )}
          </div>

          <MemoryTagFilterStrip
            knownTags={knownTags}
            activeTag={tagFilter}
            showAll={showAllTags}
            onSelectTag={(tag) => setTagFilter((prev) => (prev === tag ? null : tag))}
            onToggleShowAll={() => setShowAllTags((prev) => !prev)}
          />
        </div>

        {error && (
          <div className="flex items-center justify-between rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
            <span>{error}</span>
            <button type="button" onClick={() => setError(null)}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* Memory list */}
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading memories…
          </div>
        ) : memories.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-[var(--border-strong)] py-12 text-center">
            <Brain className="h-6 w-6 text-[var(--text-muted)]" />
            <p className="text-xs text-[var(--text-secondary)]">
              {hasActiveFilters ? 'No memories match the current filters.' : 'No memories yet.'}
            </p>
            <p className="max-w-sm text-[11px] text-[var(--text-muted)]">
              Models can save memories autonomously via the <code className="font-mono">agentmesh-memory</code> MCP tools, or you can add one manually.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {memories.map((memory) => {
              const expanded = expandedIds.has(memory.id);
              const busy = busyId === memory.id;
              return (
                <div
                  key={memory.id}
                  className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {memory.pinned && (
                          <span
                            className="inline-flex items-center gap-1 rounded-full border border-violet-600/40 dark:border-violet-500/40 bg-violet-500/15 px-2 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300"
                            title="Pinned memories are always injected into prompts and protected from model deletion"
                          >
                            <Pin className="h-2.5 w-2.5" />
                            Pinned
                          </span>
                        )}
                        {memory.scope === 'global' ? (
                          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                            <Globe className="h-2.5 w-2.5" />
                            Global
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => memory.projectId && onOpenProject?.(memory.projectId)}
                            className="inline-flex items-center gap-1 rounded-full border border-sky-600/35 dark:border-sky-500/35 bg-sky-500/15 px-2 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-400 hover:bg-sky-500/25"
                            title={memory.projectId ? 'Open project' : undefined}
                          >
                            {projectNameById.get(memory.projectId ?? '') ?? 'Project'}
                            {memory.projectId && <ExternalLink className="h-2.5 w-2.5" />}
                          </button>
                        )}
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize ${categoryBadgeClass(memory.category)}`}
                        >
                          {memory.category}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                            memory.source === 'user'
                              ? 'border-zinc-500/35 bg-zinc-500/15 text-slate-700 dark:text-zinc-300'
                              : 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/15 text-amber-800 dark:text-amber-400'
                          }`}
                          title={
                            memory.source === 'user'
                              ? 'Created by you'
                              : memory.sourceSessionId
                                ? 'Created autonomously by a model session'
                                : 'Created by a model'
                          }
                        >
                          {memory.source === 'user' ? (
                            <User className="h-2.5 w-2.5" />
                          ) : (
                            <Brain className="h-2.5 w-2.5" />
                          )}
                          {memory.source === 'user' ? 'User' : 'Agent'}
                        </span>
                      </div>

                      <h4 className="mt-1.5 text-sm font-semibold text-[var(--text-primary)]">
                        {memory.title}
                      </h4>

                      <div className="mt-1 text-[11px] text-[var(--text-secondary)]">
                        {expanded ? (
                          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-2.5">
                            <MarkdownContent content={memory.content} />
                          </div>
                        ) : (
                          <p className="line-clamp-2 whitespace-pre-wrap">{memory.content}</p>
                        )}
                      </div>

                      <MemoryTagPills
                        tags={memory.tags}
                        frequency={tagFrequency}
                        expanded={expanded}
                        activeTag={tagFilter}
                        onSelectTag={(tag) => setTagFilter((prev) => (prev === tag ? null : tag))}
                        onOverflowClick={() => toggleExpanded(memory.id)}
                      />

                      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[10px] text-[var(--text-muted)]">
                        <span>Updated {formatRelativeTime(memory.updatedAt)}</span>
                        {memory.lastAccessedAt && (
                          <span>· Accessed {formatRelativeTime(memory.lastAccessedAt)}</span>
                        )}
                        {memory.source === 'agent' && memory.sourceSessionId && onOpenSession && (
                          <button
                            type="button"
                            onClick={() => onOpenSession(memory.sourceSessionId!)}
                            className="inline-flex items-center gap-0.5 text-indigo-700 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300"
                            title="Open the session that created this memory"
                          >
                            <ExternalLink className="h-2.5 w-2.5" />
                            source session
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-col items-end gap-1">
                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          onClick={() => toggleExpanded(memory.id)}
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                          title={expanded ? 'Collapse' : 'Expand'}
                        >
                          {expanded ? (
                            <ChevronUp className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronDown className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleTogglePin(memory)}
                          className={`rounded-lg p-1.5 hover:bg-[var(--bg-elevated)] ${
                            memory.pinned
                              ? 'text-violet-700 dark:text-violet-400'
                              : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                          }`}
                          title={
                            memory.pinned
                              ? 'Unpin (no longer auto-injected; still protected while pinned)'
                              : 'Pin (always injected into prompts; protected from model deletion)'
                          }
                        >
                          {busy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : memory.pinned ? (
                            <PinOff className="h-3.5 w-3.5" />
                          ) : (
                            <Pin className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <button
                          type="button"
                          onClick={() => setModalState({ open: true, memory })}
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                          title="Edit memory"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                        {memory.scope === 'project' && !projectId && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handlePromoteToGlobal(memory)}
                            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-emerald-700 dark:hover:text-emerald-400"
                            title="Promote to global scope"
                          >
                            <Globe className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(memory.id)}
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400"
                          title="Delete memory"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>

                      {confirmDeleteId === memory.id && (
                        <div className="flex items-center gap-1.5 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-2 py-1.5">
                          <span className="text-[10px] text-rose-700 dark:text-rose-300">Delete?</span>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="rounded px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleDelete(memory)}
                            className="rounded bg-rose-600 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-rose-500"
                          >
                            {busy ? '…' : 'Delete'}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}

            {memories.length < total && (
              <div className="flex justify-center pt-1">
                <button
                  type="button"
                  disabled={loadingMore}
                  onClick={() => void load({ offset: memories.length, append: true })}
                  className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  {loadingMore && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Load more ({total - memories.length} remaining)
                </button>
              </div>
            )}
          </div>
        )}

        {!loading && memories.length > 0 && (
          <p className="pb-2 text-center text-[10px] text-[var(--text-muted)]">
            Showing {memories.length} of {total} memories
          </p>
        )}
    </>
  );

  const modal = modalState.open ? (
    <MemoryModal
      projects={projects}
      memory={modalState.memory}
      lockedProjectId={projectId}
      defaultScope={projectId ? 'project' : defaultScope}
      defaultProjectId={projectId}
      onClose={() => setModalState({ open: false, memory: null })}
      onSaved={() => {
        setModalState({ open: false, memory: null });
        void load();
        onMemoriesChanged?.();
      }}
    />
  ) : null;

  if (embedded) {
    return (
      <div className="min-w-0 space-y-4">
        {content}
        {modal}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain">
      <div className="mx-auto w-full max-w-4xl space-y-4 p-4 sm:p-6">
        {content}
      </div>
      {modal}
    </div>
  );
}