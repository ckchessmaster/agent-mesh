import { useState } from 'react';
import { FolderGit2, Loader2, Trash2, X } from 'lucide-react';
import { apiClient } from '../api/client';
import type { RepoDto } from '../api/types';

export interface RepoModalProps {
  repo: RepoDto | null;
  onClose: () => void;
  onSaved: (repo: RepoDto) => void;
  onDeleted?: (repoId: string) => void;
}

export function RepoModal({ repo, onClose, onSaved, onDeleted }: RepoModalProps) {
  const isEdit = Boolean(repo);
  const [name, setName] = useState(repo?.name ?? '');
  const [cloneUrl, setCloneUrl] = useState(repo?.cloneUrl ?? '');
  const [defaultBranch, setDefaultBranch] = useState(repo?.defaultBranch ?? 'main');
  const [githubPat, setGithubPat] = useState('');
  const [defaultRoutingPreset, setDefaultRoutingPreset] = useState(
    repo?.defaultRoutingPreset ?? '',
  );
  const [namespacesInput, setNamespacesInput] = useState(
    (repo?.homelabNamespaces ?? []).join(', '),
  );
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);

    const homelabNamespaces = namespacesInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    try {
      const saved = isEdit && repo
        ? await apiClient.updateRepo(repo.id, {
            name: name.trim(),
            cloneUrl: cloneUrl.trim(),
            defaultBranch: defaultBranch.trim() || 'main',
            ...(githubPat.trim() ? { githubPat: githubPat.trim() } : {}),
            defaultRoutingPreset: defaultRoutingPreset.trim() || null,
            homelabNamespaces,
          })
        : await apiClient.createRepo({
            name: name.trim(),
            cloneUrl: cloneUrl.trim(),
            defaultBranch: defaultBranch.trim() || 'main',
            ...(githubPat.trim() ? { githubPat: githubPat.trim() } : {}),
            defaultRoutingPreset: defaultRoutingPreset.trim() || null,
            homelabNamespaces,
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
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FolderGit2 className="h-5 w-5 text-indigo-400" />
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
          <div className="mb-3 rounded-xl border border-rose-500/35 bg-rose-500/10 p-2.5 text-xs text-rose-400">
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
              autoFocus
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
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
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-[var(--text-primary)]"
            />
          </label>

          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Default Branch
              </span>
              <input
                type="text"
                value={defaultBranch}
                onChange={(e) => setDefaultBranch(e.target.value)}
                placeholder="main"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-[var(--text-primary)]"
              />
            </label>
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Default Routing Tier
              </span>
              <select
                value={defaultRoutingPreset}
                onChange={(e) => setDefaultRoutingPreset(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
              >
                <option value="">Auto (Phase Policy)</option>
                <option value="heavy">Heavy</option>
                <option value="workhorse">Workhorse</option>
                <option value="local-fast">Local Qwen</option>
                <option value="budget">Budget / DeepSeek</option>
              </select>
            </label>
          </div>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              GitHub PAT {repo?.hasGithubPat ? '(saved — leave blank to keep)' : '(optional, for PRs & Issues)'}
            </span>
            <input
              type="password"
              value={githubPat}
              onChange={(e) => setGithubPat(e.target.value)}
              placeholder="ghp_... or github_pat_..."
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-[var(--text-primary)]"
            />
          </label>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Homelab K8s Namespaces (comma-separated, optional)
            </span>
            <input
              type="text"
              value={namespacesInput}
              onChange={(e) => setNamespacesInput(e.target.value)}
              placeholder="e.g. agentmesh, media, observability"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 font-mono text-[var(--text-primary)]"
            />
          </label>

          <div className="flex items-center justify-between pt-3">
            {isEdit ? (
              <button
                type="button"
                disabled={deleting}
                onClick={() => void handleDelete()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs font-medium text-rose-400 hover:bg-rose-500/20 disabled:opacity-50"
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
