import {
  FolderGit2,
  GitBranch,
  Layers,
  LogOut,
  MessageSquarePlus,
  Plus,
  Rocket,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type { RepoDto, SessionDto } from '../api/types';
import { formatRelativeTime } from '../utils/format';

export interface SidebarProps {
  open: boolean;
  onCloseMobile: () => void;
  repos: RepoDto[];
  selectedRepoId: string | null;
  onSelectRepoFilter: (repoId: string | null) => void;
  sessions: SessionDto[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onDeleteSession: (sessionId: string) => void;
  onOpenNewSession: () => void;
  onOpenNewRepo: () => void;
  onOpenEditRepo: (repo: RepoDto) => void;
  onOpenBatchDispatch: () => void;
  onOpenRoutingConsole: () => void;
  showSignOut: boolean;
  userName?: string;
  onSignOut: () => void;
}

function statusDotClass(status: SessionDto['status']): string {
  switch (status) {
    case 'running':
      return 'bg-emerald-400 animate-pulse';
    case 'shipping':
      return 'bg-indigo-400 animate-pulse';
    case 'queued':
      return 'bg-sky-400';
    case 'waiting_user':
      return 'bg-amber-400';
    case 'error':
      return 'bg-rose-500';
    default:
      return 'bg-zinc-500/70';
  }
}

export function Sidebar({
  open,
  onCloseMobile,
  repos,
  selectedRepoId,
  onSelectRepoFilter,
  sessions,
  activeSessionId,
  onSelectSession,
  onDeleteSession,
  onOpenNewSession,
  onOpenNewRepo,
  onOpenEditRepo,
  onOpenBatchDispatch,
  onOpenRoutingConsole,
  showSignOut,
  userName,
  onSignOut,
}: SidebarProps) {
  const repoMap = new Map(repos.map((r) => [r.id, r]));
  const filteredSessions = selectedRepoId
    ? sessions.filter((s) => s.repoId === selectedRepoId)
    : sessions;

  const content = (
    <div className="flex h-full flex-col bg-[var(--bg-surface)]">
      {/* Brand & Primary Actions */}
      <div className="safe-top flex items-center justify-between border-b border-[var(--border-subtle)] px-3.5 py-3">
        <div className="flex items-center gap-2">
          <img src="/icon.svg" alt="AgentMesh" className="h-7 w-7 rounded-lg" />
          <div>
            <div className="text-sm font-semibold tracking-tight text-[var(--text-primary)]">
              AgentMesh
            </div>
            <div className="text-[10px] font-medium uppercase tracking-wider text-indigo-400">
              v3 workspace
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onCloseMobile}
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] lg:hidden"
          aria-label="Close sidebar"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Quick Action Buttons */}
      <div className="grid grid-cols-2 gap-2 border-b border-[var(--border-subtle)] p-3">
        <button
          type="button"
          onClick={() => {
            onOpenNewSession();
            onCloseMobile();
          }}
          className="flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-500 active:scale-[0.98]"
        >
          <MessageSquarePlus className="h-3.5 w-3.5" />
          New Chat
        </button>
        <button
          type="button"
          onClick={() => {
            onOpenBatchDispatch();
            onCloseMobile();
          }}
          className="flex items-center justify-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] active:scale-[0.98]"
        >
          <Layers className="h-3.5 w-3.5 text-indigo-400" />
          Batch
        </button>
      </div>

      {/* Repos Filter Bar */}
      <div className="border-b border-[var(--border-subtle)] px-3 py-2.5">
        <div className="mb-1.5 flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
            Repositories ({repos.length})
          </span>
          <button
            type="button"
            onClick={() => {
              onOpenNewRepo();
              onCloseMobile();
            }}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-indigo-400 transition hover:bg-indigo-500/10"
          >
            <Plus className="h-3 w-3" />
            Add Repo
          </button>
        </div>

        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => onSelectRepoFilter(null)}
            className={`rounded-lg px-2 py-1 text-[11px] font-medium transition ${
              selectedRepoId === null
                ? 'bg-indigo-500/20 text-indigo-400'
                : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
            }`}
          >
            All
          </button>
          {repos.map((repo) => {
            const active = selectedRepoId === repo.id;
            return (
              <div key={repo.id} className="inline-flex items-center">
                <button
                  type="button"
                  onClick={() => onSelectRepoFilter(active ? null : repo.id)}
                  onDoubleClick={() => onOpenEditRepo(repo)}
                  title={`${repo.name} (${repo.defaultBranch}) — double-click to edit`}
                  className={`inline-flex max-w-[140px] items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium transition ${
                    active
                      ? 'bg-indigo-500/20 text-indigo-400'
                      : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <FolderGit2 className="h-3 w-3 shrink-0" />
                  <span className="truncate">{repo.name}</span>
                </button>
              </div>
            );
          })}
        </div>
      </div>

      {/* Sessions List */}
      <div className="flex-1 overflow-y-auto px-2 py-2">
        <div className="mb-1.5 px-2 text-[11px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
          Sessions ({filteredSessions.length})
        </div>

        {filteredSessions.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-4 text-center text-xs text-[var(--text-muted)]">
            {repos.length === 0
              ? 'Register a repository first to start coding.'
              : 'No sessions yet. Start a New Chat or Batch Dispatch.'}
          </div>
        ) : (
          <div className="space-y-1">
            {filteredSessions.map((session) => {
              const active = session.id === activeSessionId;
              const repo = repoMap.get(session.repoId);
              return (
                <div
                  key={session.id}
                  className={`group relative flex items-start gap-2.5 rounded-xl px-2.5 py-2 transition ${
                    active
                      ? 'bg-[var(--accent-soft)] text-[var(--text-primary)] ring-1 ring-indigo-500/30'
                      : 'text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      onSelectSession(session.id);
                      onCloseMobile();
                    }}
                    className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                  >
                    <span
                      className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${statusDotClass(session.status)}`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                        {session.title}
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                        {repo && <span className="truncate max-w-[90px]">{repo.name}</span>}
                        {session.mode === 'grill_me' && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1 py-0.2 text-amber-400">
                            <Sparkles className="h-2.5 w-2.5" />
                            grill
                          </span>
                        )}
                        {session.mode === 'autopilot' && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1 py-0.2 text-emerald-400">
                            <Rocket className="h-2.5 w-2.5" />
                            auto
                          </span>
                        )}
                        {session.branchName && (
                          <span className="inline-flex items-center gap-0.5 truncate max-w-[95px] font-mono">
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
                      onDeleteSession(session.id);
                    }}
                    className="rounded-md p-1 text-[var(--text-muted)] opacity-0 transition hover:bg-rose-500/15 hover:text-rose-400 group-hover:opacity-100"
                    title="Delete session"
                    aria-label={`Delete session ${session.title}`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer */}
      <div className="safe-bottom border-t border-[var(--border-subtle)] p-2.5">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => {
              onOpenRoutingConsole();
              onCloseMobile();
            }}
            className="flex flex-1 items-center gap-2 rounded-xl px-2.5 py-2 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
          >
            <SlidersHorizontal className="h-3.5 w-3.5 text-indigo-400" />
            <span>Routing &amp; Quotas</span>
          </button>
          {showSignOut && (
            <button
              type="button"
              onClick={onSignOut}
              title={`Sign out${userName ? ` (${userName})` : ''}`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-xl text-[var(--text-muted)] transition hover:bg-rose-500/15 hover:text-rose-400"
              aria-label="Sign out"
            >
              <LogOut className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop collapsible sidebar */}
      <aside
        className={`hidden shrink-0 border-r border-[var(--border-subtle)] transition-[width] duration-200 lg:block ${
          open ? 'w-72' : 'w-0 overflow-hidden border-r-0'
        }`}
      >
        <div className="h-full w-72">{content}</div>
      </aside>

      {/* Mobile slide-over drawer */}
      {open && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs"
            onClick={onCloseMobile}
          />
          <div className="relative z-10 h-full w-[82vw] max-w-xs shadow-2xl">
            {content}
          </div>
        </div>
      )}
    </>
  );
}
