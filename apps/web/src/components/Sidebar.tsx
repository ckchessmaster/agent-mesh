import { useMemo, useState } from 'react';
import { isAutopilotMode } from '@agentmesh/shared';
import {
  Archive,
  ArchiveRestore,
  BarChart3,
  BookOpen,
  Brain,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  FolderPlus,
  GitBranch,
  LayoutDashboard,
  LogOut,
  MessageSquare,
  MessageSquarePlus,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Search,
  Server,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { ProjectDto, RepoDto, SessionDto } from '../api/types';
import { formatRelativeTime } from '../utils/format';
import { ProjectIcon } from './ProjectIcon';

export interface SidebarProps {
  open: boolean;
  onCloseMobile: () => void;
  projects: ProjectDto[];
  activeProjectId: string | null;
  repos: RepoDto[];
  sessions: SessionDto[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onSelectProject: (projectId: string) => void;
  onOpenNewProject: () => void;
  onOpenNewSession: (defaultProjectId?: string | null) => void;
  onUpdateSession: (
    sessionId: string,
    patch: { pinned?: boolean; archivedAt?: string | null; projectId?: string | null },
  ) => void;
  onDeleteSession: (sessionId: string) => void;
  onOpenReposView: () => void;
  onOpenDashboardView?: () => void;
  onOpenSkillsView?: () => void;
  onOpenMemoriesView?: () => void;
  onOpenFleetView?: () => void;
  onOpenBenchmarksView?: () => void;
  onOpenRoutingConsole: () => void;
  onOpenSettingsView?: () => void;
  activeView?: 'dashboard' | 'chat' | 'project' | 'repos' | 'routing' | 'skills' | 'memories' | 'fleet' | 'benchmarks' | 'settings';
  showSignOut: boolean;
  userName?: string;
  onSignOut: () => void;
}

const SESSION_PREVIEW_LIMIT = 5;

function statusDotClass(status: SessionDto['status']): string {
  switch (status) {
    case 'running':
      return 'bg-emerald-400 motion-safe:animate-pulse';
    case 'shipping':
      return 'bg-indigo-400 motion-safe:animate-pulse';
    case 'queued':
      return 'bg-sky-400';
    case 'waiting_user':
      return 'bg-amber-400';
    case 'completed':
      return 'bg-teal-500';
    case 'error':
      return 'bg-rose-500';
    default:
      return 'bg-zinc-500/70';
  }
}

function sortSessionsForTree(list: SessionDto[]): SessionDto[] {
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function Sidebar({
  open,
  onCloseMobile,
  projects,
  activeProjectId,
  repos,
  sessions,
  activeSessionId,
  onSelectSession,
  onSelectProject,
  onOpenNewProject,
  onOpenNewSession,
  onUpdateSession,
  onDeleteSession,
  onOpenReposView,
  onOpenDashboardView,
  onOpenSkillsView,
  onOpenMemoriesView,
  onOpenFleetView,
  onOpenBenchmarksView,
  onOpenRoutingConsole,
  onOpenSettingsView,
  activeView = 'chat',
  showSignOut,
  userName,
  onSignOut,
}: SidebarProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [chatsExpanded, setChatsExpanded] = useState(true);
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({});
  const [showAllByBucket, setShowAllByBucket] = useState<Record<string, boolean>>({});
  const [menuSessionId, setMenuSessionId] = useState<string | null>(null);

  const repoMap = useMemo(() => new Map(repos.map((r) => [r.id, r])), [repos]);

  const visibleSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sessions.filter((s) => {
      if (!showArchived && s.archivedAt) return false;
      if (!q) return true;
      const repoName = s.repoId ? repoMap.get(s.repoId)?.name.toLowerCase() ?? '' : '';
      return (
        s.title.toLowerCase().includes(q) ||
        repoName.includes(q) ||
        (s.branchName?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [sessions, showArchived, searchQuery, repoMap]);

  const ungroupedChats = useMemo(
    () => sortSessionsForTree(visibleSessions.filter((s) => !s.projectId)),
    [visibleSessions],
  );

  const sortedProjects = useMemo(() => {
    return [...projects]
      .filter((p) => (showArchived ? true : !p.archivedAt))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }, [projects, showArchived]);

  const isProjectExpanded = (projectId: string) => {
    if (searchQuery.trim().length > 0) return true;
    return expandedProjects[projectId] ?? (projectId === activeProjectId || projects.length <= 4);
  };

  const renderSessionRow = (session: SessionDto) => {
    const active = activeView === 'chat' && session.id === activeSessionId;
    const repo = session.repoId ? repoMap.get(session.repoId) : null;
    const menuOpen = menuSessionId === session.id;

    return (
      <div
        key={session.id}
        className={`group relative flex items-start gap-2 rounded-xl px-2 py-1.5 transition ${
          active
            ? 'bg-[var(--accent-soft)] text-[var(--text-primary)] ring-1 ring-indigo-500/30'
            : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
        }`}
      >
        <button
          type="button"
          onClick={() => {
            setMenuSessionId(null);
            onSelectSession(session.id);
            onCloseMobile();
          }}
          className="flex min-w-0 flex-1 items-start gap-2 text-left"
        >
          <span
            className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${statusDotClass(session.status)}`}
          />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1">
              {session.pinned && <Pin className="h-2.5 w-2.5 shrink-0 text-amber-800 dark:text-amber-400" />}
              <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                {session.title}
              </span>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
              {repo && <span className="max-w-[85px] truncate">{repo.name}</span>}
              {isAutopilotMode(session.mode) ? (
                <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1 text-emerald-700 dark:text-emerald-400">
                  <MessageSquare className="h-2.5 w-2.5" />
                  Chat
                </span>
              ) : (
                <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1 text-amber-800 dark:text-amber-400">
                  <Sparkles className="h-2.5 w-2.5" />
                  Plan
                </span>
              )}
              {session.branchName && (
                <span className="inline-flex max-w-[80px] items-center gap-0.5 truncate font-mono">
                  <GitBranch className="h-2.5 w-2.5 shrink-0" />
                  {session.branchName.replace(/^agentmesh\//, '')}
                </span>
              )}
              <span>{formatRelativeTime(session.updatedAt)}</span>
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setMenuSessionId(menuOpen ? null : session.id);
          }}
          className="rounded-lg p-1.5 text-[var(--text-muted)] opacity-100 transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100"
          title="Session actions"
          aria-label={`Session actions for ${session.title}`}
        >
          <MoreHorizontal className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
        </button>

        {menuOpen && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute right-1 top-9 z-30 w-48 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1 text-xs shadow-xl sm:text-[11px]"
          >
            <button
              type="button"
              onClick={() => {
                onUpdateSession(session.id, { pinned: !session.pinned });
                setMenuSessionId(null);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
            >
              {session.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
              {session.pinned ? 'Unpin session' : 'Pin session'}
            </button>
            <button
              type="button"
              onClick={() => {
                onUpdateSession(session.id, {
                  archivedAt: session.archivedAt ? null : new Date().toISOString(),
                });
                setMenuSessionId(null);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[var(--text-primary)] hover:bg-[var(--bg-elevated)]"
            >
              {session.archivedAt ? (
                <ArchiveRestore className="h-3.5 w-3.5" />
              ) : (
                <Archive className="h-3.5 w-3.5" />
              )}
              {session.archivedAt ? 'Unarchive' : 'Archive'}
            </button>

            <div className="my-1 border-t border-[var(--border-subtle)] px-2 pt-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Move to
            </div>
            {session.projectId !== null && (
              <button
                type="button"
                onClick={() => {
                  onUpdateSession(session.id, { projectId: null });
                  setMenuSessionId(null);
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
              >
                <MessageSquare className="h-3 w-3" />
                Chats (ungrouped)
              </button>
            )}
            {projects
              .filter((p) => p.id !== session.projectId)
              .map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    onUpdateSession(session.id, { projectId: p.id });
                    setMenuSessionId(null);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                >
                  <ProjectIcon icon={p.icon} color={p.color} className="h-3 w-3 shrink-0" />
                  <span className="truncate">{p.name}</span>
                </button>
              ))}

            <div className="my-1 border-t border-[var(--border-subtle)]" />
            <button
              type="button"
              onClick={() => {
                onDeleteSession(session.id);
                setMenuSessionId(null);
              }}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-rose-700 dark:text-rose-400 hover:bg-rose-500/15"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete session
            </button>
          </div>
        )}
      </div>
    );
  };

  const content = (
    <div
      className="flex h-full flex-col bg-[var(--bg-surface)]"
      onClick={() => {
        if (menuSessionId) setMenuSessionId(null);
      }}
    >
      {/* Brand */}
      <div className="safe-top border-b border-[var(--border-subtle)]">
        <div className="flex items-center justify-between px-3.5 py-3">
          <div className="flex items-center gap-2">
            <img src="/icon.svg" alt="AgentMesh" className="h-7 w-7 rounded-lg" />
            <div>
              <div className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
                AgentMesh
              </div>
              <div className="text-[10px] font-medium uppercase tracking-wider text-indigo-700 dark:text-indigo-400">
                v3 workspace
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={onCloseMobile}
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] lg:hidden"
            aria-label="Close sidebar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Quick Action Buttons */}
      <div className="space-y-1.5 border-b border-[var(--border-subtle)] p-3">
        {onOpenDashboardView && (
          <button
            type="button"
            onClick={() => {
              onOpenDashboardView();
              onCloseMobile();
            }}
            className={`flex w-full items-center gap-2 rounded-xl px-3 py-2 text-xs font-medium transition ${
              activeView === 'dashboard'
                ? 'bg-indigo-500/15 text-indigo-700 ring-1 ring-indigo-500/30 dark:text-indigo-400'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
            }`}
          >
            <LayoutDashboard className="h-3.5 w-3.5" />
            Dashboard
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            onOpenNewSession(activeView === 'project' ? activeProjectId : null);
            onCloseMobile();
          }}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-500 active:scale-[0.98]"
        >
          <MessageSquarePlus className="h-3.5 w-3.5" />
          New Chat
        </button>
      </div>

      {/* Search & Archived Filter */}
      <div className="border-b border-[var(--border-subtle)] px-3 py-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter sessions or repos…"
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] py-1.5 pl-8 pr-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-indigo-500 focus:outline-none"
          />
        </div>
        <label className="mt-1.5 inline-flex cursor-pointer items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(e) => setShowArchived(e.target.checked)}
            className="accent-indigo-600"
          />
          Show archived
        </label>
      </div>

      {/* Hybrid Chats + Projects Tree */}
      <div className="flex-1 space-y-4 overflow-y-auto px-2.5 py-2.5">
        {/* Ungrouped Chats Section */}
        <div>
          <div className="mb-1 flex items-center justify-between px-1">
            <button
              type="button"
              onClick={() => setChatsExpanded((p) => !p)}
              className="flex items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              {chatsExpanded ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              <span>Chats ({ungroupedChats.length})</span>
            </button>
            <button
              type="button"
              onClick={() => {
                onOpenNewSession(null);
                onCloseMobile();
              }}
              className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-indigo-700 dark:hover:text-indigo-400"
              title="New ungrouped chat"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          {chatsExpanded && (
            <div className="space-y-0.5">
              {ungroupedChats.length === 0 ? (
                <div className="px-2 py-1 text-[11px] text-[var(--text-muted)]">
                  No ungrouped chats
                </div>
              ) : (
                <>
                  {(showAllByBucket['chats']
                    ? ungroupedChats
                    : ungroupedChats.slice(0, SESSION_PREVIEW_LIMIT)
                  ).map(renderSessionRow)}
                  {ungroupedChats.length > SESSION_PREVIEW_LIMIT && (
                    <button
                      type="button"
                      onClick={() =>
                        setShowAllByBucket((prev) => ({
                          ...prev,
                          chats: !prev['chats'],
                        }))
                      }
                      className="w-full rounded-lg px-2 py-1 text-left text-[11px] font-medium text-indigo-700 dark:text-indigo-400 hover:bg-[var(--bg-elevated)]"
                    >
                      {showAllByBucket['chats']
                        ? 'Show fewer'
                        : `See all (${ungroupedChats.length})`}
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Projects Tree */}
        <div>
          <div className="mb-1.5 flex items-center justify-between px-1">
            <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
              Projects ({sortedProjects.length})
            </span>
            <button
              type="button"
              onClick={() => {
                onOpenNewProject();
                onCloseMobile();
              }}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-indigo-700 dark:text-indigo-400 transition hover:bg-indigo-500/10"
            >
              <FolderPlus className="h-3 w-3" />
              New Project
            </button>
          </div>

          {sortedProjects.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-3.5 text-center text-[11px] text-[var(--text-muted)]">
              Create a Project to group repos, files, instructions, and sessions.
            </div>
          ) : (
            <div className="space-y-2">
              {sortedProjects.map((project) => {
                const expanded = isProjectExpanded(project.id);
                const projectSessions = sortSessionsForTree(
                  visibleSessions.filter((s) => s.projectId === project.id),
                );
                const showAll = showAllByBucket[project.id] ?? false;
                const displayed = showAll
                  ? projectSessions
                  : projectSessions.slice(0, SESSION_PREVIEW_LIMIT);
                const isProjectActive =
                  activeView === 'project' && activeProjectId === project.id;

                return (
                  <div key={project.id} className="space-y-0.5">
                    <div
                      className={`group flex items-center gap-1 rounded-xl px-1.5 py-1.5 transition ${
                        isProjectActive
                          ? 'bg-[var(--accent-soft)] ring-1 ring-indigo-500/35'
                          : 'hover:bg-[var(--bg-elevated)]'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedProjects((prev) => ({
                            ...prev,
                            [project.id]: !expanded,
                          }))
                        }
                        className="rounded-lg p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] sm:p-1"
                        aria-label={`Toggle ${project.name}`}
                      >
                        {expanded ? (
                          <ChevronDown className="h-3.5 w-3.5" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5" />
                        )}
                      </button>

                      <button
                        type="button"
                        onClick={() => {
                          onSelectProject(project.id);
                          onCloseMobile();
                        }}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <ProjectIcon
                          icon={project.icon}
                          color={project.color}
                          className="h-3.5 w-3.5 shrink-0"
                        />
                        <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                          {project.name}
                        </span>
                        <span className="ml-auto text-[10px] text-[var(--text-muted)]">
                          {projectSessions.length}
                        </span>
                      </button>

                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenNewSession(project.id);
                          onCloseMobile();
                        }}
                        className="rounded-lg p-1.5 text-[var(--text-muted)] opacity-100 transition hover:bg-[var(--bg-subtle)] hover:text-indigo-700 dark:hover:text-indigo-400 sm:p-1 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-within:opacity-100"
                        title={`New chat in ${project.name}`}
                        aria-label={`New chat in ${project.name}`}
                      >
                        <Plus className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {expanded && (
                      <div className="ml-3 space-y-0.5 border-l border-[var(--border-subtle)] pl-1.5">
                        {displayed.length === 0 ? (
                          <div className="px-2 py-1 text-[11px] text-[var(--text-muted)]">
                            No sessions yet
                          </div>
                        ) : (
                          <>
                            {displayed.map(renderSessionRow)}
                            {projectSessions.length > SESSION_PREVIEW_LIMIT && (
                              <button
                                type="button"
                                onClick={() =>
                                  setShowAllByBucket((prev) => ({
                                    ...prev,
                                    [project.id]: !showAll,
                                  }))
                                }
                                className="w-full rounded-lg px-2 py-1 text-left text-[11px] font-medium text-indigo-700 dark:text-indigo-400 hover:bg-[var(--bg-elevated)]"
                              >
                                {showAll ? 'Show fewer' : `See all (${projectSessions.length})`}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Footer */}
      <div className="safe-bottom border-t border-[var(--border-subtle)]">
        <div className="space-y-1 p-2.5">
          <button
            type="button"
            onClick={() => {
              onOpenReposView();
              onCloseMobile();
            }}
            className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2.5 text-xs font-medium transition sm:py-2 ${
              activeView === 'repos'
                ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
            }`}
          >
            <span className="flex items-center gap-2">
              <FolderGit2 className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />
              <span>Repositories</span>
            </span>
            <span className="text-[10px] text-[var(--text-muted)]">{repos.length}</span>
          </button>

          {onOpenSkillsView && (
            <button
              type="button"
              onClick={() => {
                onOpenSkillsView();
                onCloseMobile();
              }}
              className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2.5 text-xs font-medium transition sm:py-2 ${
                activeView === 'skills'
                  ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span className="flex items-center gap-2">
                <BookOpen className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />
                <span>Skills &amp; MCP</span>
              </span>
            </button>
          )}

          {onOpenMemoriesView && (
            <button
              type="button"
              onClick={() => {
                onOpenMemoriesView();
                onCloseMobile();
              }}
              className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2.5 text-xs font-medium transition sm:py-2 ${
                activeView === 'memories'
                  ? 'bg-violet-500/15 text-violet-700 dark:text-violet-400'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span className="flex items-center gap-2">
                <Brain className="h-3.5 w-3.5 text-violet-700 dark:text-violet-400" />
                <span>Memory</span>
              </span>
            </button>
          )}

          {onOpenFleetView && (
            <button
              type="button"
              onClick={() => {
                onOpenFleetView();
                onCloseMobile();
              }}
              className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2.5 text-xs font-medium transition sm:py-2 ${
                activeView === 'fleet'
                  ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-400'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span className="flex items-center gap-2">
                <Server className="h-3.5 w-3.5 text-cyan-700 dark:text-cyan-400" />
                <span>Fleet</span>
              </span>
            </button>
          )}

          {onOpenBenchmarksView && (
            <button
              type="button"
              onClick={() => {
                onOpenBenchmarksView();
                onCloseMobile();
              }}
              className={`flex w-full items-center justify-between rounded-xl px-2.5 py-2.5 text-xs font-medium transition sm:py-2 ${
                activeView === 'benchmarks'
                  ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
              }`}
            >
              <span className="flex items-center gap-2">
                <BarChart3 className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />
                <span>Benchmarks</span>
              </span>
            </button>
          )}

          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                onOpenRoutingConsole();
                onCloseMobile();
              }}
              className={`flex flex-1 items-center gap-2 rounded-xl px-2.5 py-2.5 text-xs font-medium transition sm:py-2 ${
                activeView === 'routing'
                  ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />
              <span>Routing &amp; Quotas</span>
            </button>
            {onOpenSettingsView && (
              <button
                type="button"
                onClick={() => {
                  onOpenSettingsView();
                  onCloseMobile();
                }}
                title="Settings"
                aria-label="Settings"
                className={`inline-flex h-9 w-9 items-center justify-center rounded-xl transition sm:h-8 sm:w-8 ${
                  activeView === 'settings'
                    ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                    : 'text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Settings className="h-4 w-4" />
              </button>
            )}
            {showSignOut && (
              <button
                type="button"
                onClick={onSignOut}
                title={`Sign out${userName ? ` (${userName})` : ''}`}
                className="inline-flex h-9 w-9 items-center justify-center rounded-xl text-[var(--text-muted)] transition hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400 sm:h-8 sm:w-8"
                aria-label="Sign out"
              >
                <LogOut className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  return (
    <>
      <aside
        className={`hidden shrink-0 border-r border-[var(--border-subtle)] transition-[width] duration-200 lg:block ${
          open ? 'w-72' : 'w-0 overflow-hidden border-r-0'
        }`}
      >
        <div className="h-full w-72">{content}</div>
      </aside>

      {open && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/75"
            onClick={onCloseMobile}
          />
          <div className="relative z-10 h-full w-[82vw] max-w-xs shadow-2xl">{content}</div>
        </div>
      )}
    </>
  );
}
