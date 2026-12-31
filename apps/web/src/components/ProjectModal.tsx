import { useState } from 'react';
import { Check, FolderPlus, Loader2, X } from 'lucide-react';
import { isAllowedEphemeralDbEnvVar } from '@agentmesh/shared';
import { apiClient } from '../api/client';
import type { ProjectDto, RepoDto, RunnerDto, RunnerTokenDto } from '../api/types';
import { PROJECT_COLORS, PROJECT_ICONS, ProjectIcon } from './ProjectIcon';
import { RunnerSettingsFields } from './RunnerSettingsFields';

export interface ProjectModalProps {
  repos: RepoDto[];
  availableRunnerLabels?: string[];
  runners?: RunnerDto[];
  runnerTokens?: RunnerTokenDto[];
  onClose: () => void;
  onCreated: (project: ProjectDto) => void;
}

export function ProjectModal({
  repos,
  availableRunnerLabels = [],
  runners = [],
  runnerTokens = [],
  onClose,
  onCreated,
}: ProjectModalProps) {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [icon, setIcon] = useState('folder');
  const [color, setColor] = useState<string>(PROJECT_COLORS[0]);
  const [selectedRepoIds, setSelectedRepoIds] = useState<string[]>([]);
  const [requiredLabels, setRequiredLabels] = useState<string[]>([]);
  const [preferredRunner, setPreferredRunner] = useState<string | null>(null);
  const [useWorktrees, setUseWorktrees] = useState(true);
  const [ephemeralDbEnabled, setEphemeralDbEnabled] = useState(false);
  const [ephemeralDbEnvVar, setEphemeralDbEnvVar] = useState('TEST_DATABASE_URL');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const toggleRepo = (repoId: string) => {
    setSelectedRepoIds((prev) =>
      prev.includes(repoId) ? prev.filter((id) => id !== repoId) : [...prev, repoId],
    );
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      setError('Project name is required.');
      return;
    }
    const trimmedEnvVar = ephemeralDbEnvVar.trim() || 'TEST_DATABASE_URL';
    if (ephemeralDbEnabled && !isAllowedEphemeralDbEnvVar(trimmedEnvVar)) {
      setError(
        'Env variable name must be uppercase letters, digits, or underscores and cannot be DATABASE_URL or a sensitive/runtime variable (e.g. PATH, LD_PRELOAD, NODE_OPTIONS, RUNNER_*, AGENTMESH_*).',
      );
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const created = await apiClient.createProject({
        name: name.trim(),
        description: description.trim() || undefined,
        icon,
        color,
        requiredLabels,
        preferredRunner,
        useWorktrees,
        ephemeralDbEnabled,
        ...(ephemeralDbEnabled ? { ephemeralDbEnvVar: trimmedEnvVar } : {}),
        repoIds: selectedRepoIds,
      });
      onCreated(created);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 sm:items-center sm:p-4">
      <div className="safe-bottom max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl sm:rounded-2xl sm:p-5">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div
              className="flex h-8 w-8 items-center justify-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]"
              style={{ borderColor: `${color}55`, backgroundColor: `${color}18` }}
            >
              <ProjectIcon icon={icon} color={color} className="h-4 w-4" />
            </div>
            <h3 className="text-base font-semibold text-[var(--text-primary)]">New Project</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
            aria-label="Close modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 text-xs">
          {error && (
            <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-rose-700 dark:text-rose-400">
              {error}
            </div>
          )}

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Project Name *
            </span>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Home Server, Personal, Work, Recipes"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
            />
          </label>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Description (optional)
            </span>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short summary of what this project covers…"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
            />
          </label>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <span className="mb-1.5 block font-medium text-[var(--text-secondary)]">Icon</span>
              <div className="grid grid-cols-6 gap-1.5">
                {PROJECT_ICONS.map(({ id, label, Icon }) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setIcon(id)}
                    title={label}
                    className={`flex h-8 items-center justify-center rounded-lg border transition ${
                      icon === id
                        ? 'border-indigo-500 bg-indigo-500/15 text-[var(--text-primary)]'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" style={icon === id ? { color } : undefined} />
                  </button>
                ))}
              </div>
            </div>

            <div>
              <span className="mb-1.5 block font-medium text-[var(--text-secondary)]">Color</span>
              <div className="flex flex-wrap gap-2">
                {PROJECT_COLORS.map((swatch) => (
                  <button
                    key={swatch}
                    type="button"
                    onClick={() => setColor(swatch)}
                    className={`flex h-7 w-7 items-center justify-center rounded-full border-2 transition ${
                      color === swatch ? 'border-slate-900 dark:border-white scale-110' : 'border-transparent opacity-80 hover:opacity-100'
                    }`}
                    style={{ backgroundColor: swatch }}
                    aria-label={`Select color ${swatch}`}
                  >
                    {color === swatch && <Check className="h-3.5 w-3.5 text-white" />}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {repos.length > 0 && (
            <div>
              <span className="mb-1.5 block font-medium text-[var(--text-secondary)]">
                Link Repositories (optional)
              </span>
              <div className="max-h-36 space-y-1 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-2">
                {repos.map((repo) => {
                  const checked = selectedRepoIds.includes(repo.id);
                  return (
                    <label
                      key={repo.id}
                      className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 hover:bg-[var(--bg-elevated)]"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleRepo(repo.id)}
                        className="accent-indigo-600"
                      />
                      <span className="font-medium text-[var(--text-primary)]">{repo.name}</span>
                      <span className="ml-auto font-mono text-[10px] text-[var(--text-muted)]">
                        {repo.defaultBranch}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          <RunnerSettingsFields
            requiredLabels={requiredLabels}
            onChangeRequiredLabels={setRequiredLabels}
            useWorktrees={useWorktrees}
            onChangeUseWorktrees={setUseWorktrees}
            availableRunnerLabels={availableRunnerLabels}
            preferredRunner={preferredRunner}
            onChangePreferredRunner={setPreferredRunner}
            runners={runners}
            runnerTokens={runnerTokens}
          />

          <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3">
            <label className="flex items-start gap-2.5 text-xs">
              <input
                type="checkbox"
                checked={ephemeralDbEnabled}
                onChange={(e) => setEphemeralDbEnabled(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-[var(--border-subtle)]"
              />
              <span>
                <span className="block font-medium text-[var(--text-primary)]">
                  Enable Ephemeral Test Postgres DB
                </span>
                <span className="block text-[11px] text-[var(--text-muted)]">
                  Auto-provision an isolated non-prod Postgres database on non-plan turns and inject its connection string.
                </span>
              </span>
            </label>
            {ephemeralDbEnabled && (
              <label className="block pl-6 text-[11px]">
                <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                  Env Variable Name
                </span>
                <input
                  type="text"
                  value={ephemeralDbEnvVar}
                  onChange={(e) => setEphemeralDbEnvVar(e.target.value)}
                  placeholder="TEST_DATABASE_URL"
                  className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                />
              </label>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[var(--border-strong)] px-3.5 py-2 font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderPlus className="h-3.5 w-3.5" />}
              Create Project
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
