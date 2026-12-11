import { useState } from 'react';
import { normalizeRoutingTier } from '@agentmesh/shared';
import { FolderGit2, Loader2, Trash2, X } from 'lucide-react';
import { apiClient } from '../api/client';
import type { GitHubPatDto, GitHubPatMode, RepoDto } from '../api/types';

export interface RepoModalProps {
  repo: RepoDto | null;
  githubPats?: GitHubPatDto[];
  onManageGitHubPats?: () => void;
  onClose: () => void;
  onSaved: (repo: RepoDto) => void;
  onDeleted?: (repoId: string) => void;
}

function getInitialPatSelection(repo: RepoDto | null, githubPats: GitHubPatDto[]): string {
  if (!repo) return 'default';
  if (repo.githubPatMode === 'none') return 'none';
  if (
    repo.githubPatMode === 'specific' &&
    repo.githubPatId &&
    githubPats.some((p) => p.id === repo.githubPatId)
  ) {
    return `pat:${repo.githubPatId}`;
  }
  if (repo.githubPatMode === 'specific') {
    return 'none';
  }
  return 'default';
}

function parsePatSelection(selection: string): {
  githubPatMode: GitHubPatMode;
  githubPatId: string | null;
} {
  if (selection === 'none') {
    return { githubPatMode: 'none', githubPatId: null };
  }
  if (selection.startsWith('pat:')) {
    return { githubPatMode: 'specific', githubPatId: selection.slice(4) };
  }
  return { githubPatMode: 'default', githubPatId: null };
}

export function RepoModal({
  repo,
  githubPats = [],
  onManageGitHubPats,
  onClose,
  onSaved,
  onDeleted,
}: RepoModalProps) {
  const isEdit = Boolean(repo);
  const [name, setName] = useState(repo?.name ?? '');
  const [cloneUrl, setCloneUrl] = useState(repo?.cloneUrl ?? '');
  const [defaultBranch, setDefaultBranch] = useState(repo?.defaultBranch ?? 'main');
  const [patSelection, setPatSelection] = useState(() =>
    getInitialPatSelection(repo, githubPats),
  );
  const [defaultRoutingPreset, setDefaultRoutingPreset] = useState(
    () => normalizeRoutingTier(repo?.defaultRoutingPreset) ?? repo?.defaultRoutingPreset ?? '',
  );
  const [namespacesInput, setNamespacesInput] = useState(
    (repo?.homelabNamespaces ?? []).join(', '),
  );
  const [createGithubRelease, setCreateGithubRelease] = useState(
    Boolean(repo?.releaseConfig?.createGithubRelease),
  );
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const defaultPat = githubPats.find((p) => p.isDefault) ?? null;
  const hadMissingSpecificPat = Boolean(
    repo && repo.githubPatMode === 'specific' && !repo.githubPatId && !repo.hasGithubPat,
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);

    const homelabNamespaces = namespacesInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const { githubPatMode, githubPatId } = parsePatSelection(patSelection);
    const releaseConfig = {
      ...(repo?.releaseConfig ?? {}),
      createGithubRelease,
    };

    try {
      const saved = isEdit && repo
        ? await apiClient.updateRepo(repo.id, {
            name: name.trim(),
            cloneUrl: cloneUrl.trim(),
            defaultBranch: defaultBranch.trim() || 'main',
            githubPatMode,
            githubPatId,
            defaultRoutingPreset: defaultRoutingPreset.trim() || null,
            homelabNamespaces,
            releaseConfig,
          })
        : await apiClient.createRepo({
            name: name.trim(),
            cloneUrl: cloneUrl.trim(),
            defaultBranch: defaultBranch.trim() || 'main',
            githubPatMode,
            githubPatId,
            defaultRoutingPreset: defaultRoutingPreset.trim() || null,
            homelabNamespaces,
            releaseConfig,
          });
      onSaved(saved);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save repository');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!repo) return;
    if (!window.confirm(`Delete repository "${repo.name}" and its sessions?`)) return;
    setDeleting(true);
    setError(null);
    try {
      await apiClient.deleteRepo(repo.id);
      onDeleted?.(repo.id);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to delete repository');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 p-0 backdrop-blur-xs sm:items-center sm:p-4">
      <div className="safe-bottom max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl sm:rounded-2xl sm:p-5">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FolderGit2 className="h-5 w-5 text-indigo-700 dark:text-indigo-400" />
            <h3 className="text-base font-semibold text-[var(--text-primary)]">
              {isEdit ? `Edit Repository: ${repo?.name}` : 'Register Repository'}
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {error && (
          <div className="mb-3 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-700 dark:text-rose-400">
            {error}
          </div>
        )}

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 text-xs">
          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Repository Name *
            </span>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. agent-mesh"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
            />
          </label>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Git Clone URL *
            </span>
            <input
              type="text"
              required
              value={cloneUrl}
              onChange={(e) => setCloneUrl(e.target.value)}
              placeholder="https://github.com/owner/repo.git"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
            />
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Default Branch
              </span>
              <input
                type="text"
                value={defaultBranch}
                onChange={(e) => setDefaultBranch(e.target.value)}
                placeholder="main"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
              />
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Default Routing Tier
              </span>
              <select
                value={defaultRoutingPreset}
                onChange={(e) => setDefaultRoutingPreset(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
              >
                <option value="">Auto (Mode Default)</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
              </select>
            </label>
          </div>

          <div className="block">
            <div className="mb-1 flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-secondary)]">
                GitHub PAT (for PRs &amp; Issues)
              </span>
              {onManageGitHubPats && (
                <button
                  type="button"
                  onClick={onManageGitHubPats}
                  className="text-[11px] font-medium text-indigo-700 dark:text-indigo-400 hover:text-indigo-700 dark:hover:text-indigo-300"
                >
                  Manage global PATs →
                </button>
              )}
            </div>
            <select
              value={patSelection}
              onChange={(e) => setPatSelection(e.target.value)}
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
            >
              <option value="default">
                {defaultPat
                  ? `Use Global Default (${defaultPat.name})`
                  : 'Use Global Default (none configured)'}
              </option>
              {githubPats.map((pat) => (
                <option key={pat.id} value={`pat:${pat.id}`}>
                  {pat.name}
                  {pat.isDefault ? ' (Default)' : ''}
                </option>
              ))}
              <option value="none">None (no GitHub PAT)</option>
            </select>
            {hadMissingSpecificPat && (
              <p className="mt-1 text-[11px] text-amber-800 dark:text-amber-400">
                Previously selected PAT was deleted. Choose a PAT, Use Global Default, or None.
              </p>
            )}
          </div>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Homelab K8s Namespaces (comma-separated, optional)
            </span>
            <input
              type="text"
              value={namespacesInput}
              onChange={(e) => setNamespacesInput(e.target.value)}
              placeholder="e.g. agentmesh, media, observability"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-base text-[var(--text-primary)] sm:text-xs"
            />
          </label>

          <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3">
            <div className="mb-1.5 font-medium text-[var(--text-secondary)]">
              Release Settings
            </div>
            <label className="flex cursor-pointer items-start gap-2.5">
              <input
                type="checkbox"
                checked={createGithubRelease}
                onChange={(e) => setCreateGithubRelease(e.target.checked)}
                className="mt-0.5 accent-indigo-600"
              />
              <span>
                <span className="block font-medium text-[var(--text-primary)]">
                  Create GitHub Release from AgentMesh
                </span>
                <span className="mt-0.5 block text-[11px] text-[var(--text-muted)]">
                  Leave unchecked when your CI release workflow creates and publishes the GitHub Release (recommended). If enabled, AgentMesh creates the GitHub Release only after tag-triggered workflows finish.
                </span>
              </span>
            </label>
          </div>

          <div className="flex items-center justify-between pt-3">
            {isEdit ? (
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleDelete()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-600/40 dark:border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-700 dark:text-rose-400 hover:bg-rose-500/20 disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </button>
            ) : (
              <div />
            )}

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={onClose}
                className="rounded-xl border border-[var(--border-strong)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {isEdit ? 'Save Repo' : 'Register Repo'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
