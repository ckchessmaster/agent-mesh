import { Edit3, FolderGit2, GitBranch, KeyRound, Plus, Server } from 'lucide-react';
import type { ProjectDto, RepoDto } from '../api/types';
import { ProjectIcon } from './ProjectIcon';

export interface ReposViewProps {
  repos: RepoDto[];
  projects: ProjectDto[];
  onOpenNewRepo: () => void;
  onOpenEditRepo: (repo: RepoDto) => void;
  onOpenProject: (projectId: string) => void;
}

export function ReposView({
  repos,
  projects,
  onOpenNewRepo,
  onOpenEditRepo,
  onOpenProject,
}: ReposViewProps) {
  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain p-3 sm:p-6">
      <div className="mx-auto max-w-5xl min-w-0 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold text-[var(--text-primary)]">
              Shared Repository Registry
            </h2>
            <p className="text-xs text-[var(--text-secondary)]">
              Manage git repositories shared across your Projects and sessions.
            </p>
          </div>
          <button
            type="button"
            onClick={onOpenNewRepo}
            className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500"
          >
            <Plus className="h-3.5 w-3.5" />
            Add Repository
          </button>
        </div>

        {repos.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[var(--border-strong)] bg-[var(--bg-surface)] p-10 text-center">
            <FolderGit2 className="mx-auto h-9 w-9 text-indigo-700 dark:text-indigo-400" />
            <div className="mt-3 text-sm font-semibold text-[var(--text-primary)]">
              No repositories registered yet
            </div>
            <p className="mt-1 text-xs text-[var(--text-secondary)]">
              Register a repository to link it to one or more Projects, or use repo-less scratch chats anytime.
            </p>
            <button
              type="button"
              onClick={onOpenNewRepo}
              className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500"
            >
              <Plus className="h-3.5 w-3.5" />
              Register Repository
            </button>
          </div>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {repos.map((repo) => {
              const linkedProjects = projects.filter((p) => p.repoIds.includes(repo.id));
              return (
                <div
                  key={repo.id}
                  className="flex min-w-0 flex-col justify-between rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition hover:border-[var(--border-strong)]"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-700 dark:text-indigo-400">
                          <FolderGit2 className="h-4 w-4" />
                        </div>
                        <div className="min-w-0">
                          <div className="truncate text-sm font-semibold text-[var(--text-primary)]">
                            {repo.name}
                          </div>
                          <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                            {repo.cloneUrl}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onOpenEditRepo(repo)}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <Edit3 className="h-3 w-3" />
                        Edit
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-secondary)]">
                      <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-elevated)] px-2 py-0.5 font-mono">
                        <GitBranch className="h-3 w-3 text-indigo-700 dark:text-indigo-400" />
                        {repo.defaultBranch}
                      </span>
                      <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-elevated)] px-2 py-0.5">
                        <KeyRound className="h-3 w-3 text-emerald-700 dark:text-emerald-400" />
                        {repo.hasGithubPat ? 'PAT configured' : 'No PAT'}
                      </span>
                      {repo.homelabNamespaces.length > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-elevated)] px-2 py-0.5">
                          <Server className="h-3 w-3 text-sky-700 dark:text-sky-400" />
                          {repo.homelabNamespaces.join(', ')}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="mt-3 border-t border-[var(--border-subtle)] pt-2.5">
                    <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Linked Projects ({linkedProjects.length})
                    </div>
                    {linkedProjects.length === 0 ? (
                      <span className="text-[11px] text-[var(--text-muted)]">
                        Not linked to any project yet
                      </span>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {linkedProjects.map((proj) => (
                          <button
                            key={proj.id}
                            type="button"
                            onClick={() => onOpenProject(proj.id)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-indigo-500/50"
                          >
                            <ProjectIcon icon={proj.icon} color={proj.color} className="h-3 w-3" />
                            <span>{proj.name}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
