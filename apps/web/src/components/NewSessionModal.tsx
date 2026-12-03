import { useEffect, useState } from 'react';
import type { SessionMode, ShipPolicyMode } from '@agentmesh/shared';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  Loader2,
  MessageSquarePlus,
  Rocket,
  Server,
  Sparkles,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  ProjectContextSelection,
  ProjectDetailResponse,
  ProjectDto,
  ProviderStatusItem,
  RepoDto,
  SessionDto,
} from '../api/types';
import { buildRoutingOptions } from '../utils/composer';

export interface NewSessionModalProps {
  projects: ProjectDto[];
  defaultProjectId: string | null;
  repos: RepoDto[];
  defaultRepoId: string | null;
  providerStatuses: ProviderStatusItem[];
  onClose: () => void;
  onCreated: (session: SessionDto) => void;
  onRequestAddRepo: () => void;
}

export function NewSessionModal({
  projects,
  defaultProjectId,
  repos,
  defaultRepoId,
  providerStatuses,
  onClose,
  onCreated,
  onRequestAddRepo,
}: NewSessionModalProps) {
  const [projectId, setProjectId] = useState<string>(defaultProjectId ?? '');
  const [repoId, setRepoId] = useState<string>(defaultRepoId ?? '');
  const [title, setTitle] = useState('');
  const [mode, setMode] = useState<SessionMode>('grill_me');
  const [routingOverride, setRoutingOverride] = useState<string>('');
  const [shipMode, setShipMode] = useState<ShipPolicyMode>('pr_only');
  const [homelabEnabled, setHomelabEnabled] = useState(false);
  const [initialMessage, setInitialMessage] = useState('');
  const [contextOpen, setContextOpen] = useState(false);
  const [projectDetail, setProjectDetail] = useState<ProjectDetailResponse | null>(null);
  const [contextSelection, setContextSelection] = useState<ProjectContextSelection>({
    fileIds: [],
    artifactIds: [],
    envKeys: [],
  });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedProject = projects.find((p) => p.id === projectId) ?? null;

  useEffect(() => {
    if (!projectId) {
      setProjectDetail(null);
      setContextSelection({ fileIds: [], artifactIds: [], envKeys: [] });
      return;
    }
    let cancelled = false;
    apiClient
      .getProject(projectId)
      .then((detail) => {
        if (cancelled) return;
        setProjectDetail(detail);
        if (detail.project.defaultRoutingPreset && !routingOverride) {
          setRoutingOverride(detail.project.defaultRoutingPreset);
        }
        // Auto-select repo if the project has exactly 1 linked repo
        if (detail.repos.length === 1 && detail.repos[0]) {
          setRepoId(detail.repos[0].id);
        } else if (
          defaultRepoId &&
          detail.repos.some((r) => r.id === defaultRepoId)
        ) {
          setRepoId(defaultRepoId);
        } else if (detail.repos.length === 0) {
          setRepoId('');
        }
      })
      .catch(() => {
        if (!cancelled) setProjectDetail(null);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const routingOptions = buildRoutingOptions(providerStatuses);

  const projectLinkedRepos = selectedProject
    ? repos.filter((r) => selectedProject.repoIds.includes(r.id))
    : [];
  const otherRepos = selectedProject
    ? repos.filter((r) => !selectedProject.repoIds.includes(r.id))
    : repos;

  const hasContextItems =
    Boolean(projectDetail) &&
    ((projectDetail?.files.length ?? 0) > 0 ||
      (projectDetail?.artifacts.length ?? 0) > 0 ||
      (projectDetail?.envVars.length ?? 0) > 0);

  const selectedContextCount =
    contextSelection.fileIds.length +
    contextSelection.artifactIds.length +
    contextSelection.envKeys.length;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);

    try {
      const trimmedInitial = initialMessage.trim();

      const res = await apiClient.createSession({
        projectId: projectId || null,
        repoId: repoId || null,
        title: title.trim() || undefined,
        mode,
        phase: mode === 'autopilot' ? 'implement' : 'grill_me',
        routingOverride: routingOverride || null,
        homelabContextEnabled: homelabEnabled,
        shipPolicy: repoId ? { mode: shipMode } : null,
        projectContextSelection: projectId ? contextSelection : undefined,
        initialMessage: trimmedInitial || undefined,
      });
      onCreated(res.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create session');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="max-h-[92vh] w-full max-w-lg overflow-y-auto rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-5 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <MessageSquarePlus className="h-5 w-5 text-indigo-400" />
            <h3 className="text-base font-semibold text-[var(--text-primary)]">New Session</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5 text-xs">
          {error && (
            <div className="rounded-xl border border-rose-500/35 bg-rose-500/10 p-2.5 text-rose-400">
              {error}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Project (optional)
              </span>
              <select
                value={projectId}
                onChange={(e) => setProjectId(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
              >
                <option value="">Chats (No Project)</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <div className="mb-1 flex items-center justify-between">
                <span className="font-medium text-[var(--text-secondary)]">
                  Repository (optional)
                </span>
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onRequestAddRepo();
                  }}
                  className="text-[10px] text-indigo-400 hover:underline"
                >
                  + Add Repo
                </button>
              </div>
              <select
                value={repoId}
                onChange={(e) => setRepoId(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
              >
                <option value="">No repo (scratch workspace)</option>
                {projectLinkedRepos.length > 0 && (
                  <optgroup label="Project Repositories">
                    {projectLinkedRepos.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </optgroup>
                )}
                {otherRepos.length > 0 && (
                  <optgroup label={projectLinkedRepos.length > 0 ? 'All Other Repositories' : 'Repositories'}>
                    {otherRepos.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
          </div>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Title (optional)
            </span>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="Auto-named from first message"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
            />
          </label>

          <div>
            <span className="mb-1.5 block font-medium text-[var(--text-secondary)]">Mode</span>
            <div className="grid grid-cols-2 gap-2">
              {[
                {
                  value: 'grill_me' as const,
                  label: 'Plan',
                  subtitle: 'Read-only planning & discussion',
                  icon: Sparkles,
                },
                {
                  value: 'autopilot' as const,
                  label: 'Autopilot',
                  subtitle: 'Edits, commands & builds',
                  icon: Rocket,
                },
              ].map((opt) => {
                const Icon = opt.icon;
                const active = mode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setMode(opt.value)}
                    className={`flex flex-col items-center justify-center gap-0.5 rounded-xl border px-3 py-2 font-medium transition ${
                      active
                        ? opt.value === 'grill_me'
                          ? 'border-amber-500/60 bg-amber-500/15 text-amber-400'
                          : 'border-emerald-500/60 bg-emerald-500/15 text-emerald-400'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Icon className="h-3.5 w-3.5" />
                      {opt.label}
                    </span>
                    <span className="text-[10px] font-normal opacity-80">{opt.subtitle}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Routing Tier / Model
              </span>
              <select
                value={routingOverride}
                onChange={(e) => setRoutingOverride(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)]"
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
                disabled={!repoId}
                onChange={(e) => setShipMode(e.target.value as ShipPolicyMode)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-[var(--text-primary)] disabled:opacity-45"
              >
                <option value="pr_only">PR Only</option>
                <option value="auto_merge">Auto-Merge on Green</option>
                <option value="merge_and_release">Merge + Release</option>
              </select>
            </label>
          </div>

          {hasContextItems && projectDetail && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50">
              <button
                type="button"
                onClick={() => setContextOpen((p) => !p)}
                className="flex w-full items-center justify-between px-3 py-2 text-left font-medium text-[var(--text-primary)]"
              >
                <span className="flex items-center gap-1.5">
                  <FileText className="h-3.5 w-3.5 text-indigo-400" />
                  Project Context Opt-In ({selectedContextCount} selected)
                </span>
                {contextOpen ? (
                  <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                )}
              </button>

              {contextOpen && (
                <div className="space-y-2.5 border-t border-[var(--border-subtle)] p-3 text-[11px]">
                  {projectDetail.files.length > 0 && (
                    <div>
                      <div className="mb-1 flex items-center justify-between font-semibold text-[var(--text-secondary)]">
                        <span>Files</span>
                        <button
                          type="button"
                          onClick={() =>
                            setContextSelection((prev) => ({
                              ...prev,
                              fileIds:
                                prev.fileIds.length === projectDetail.files.length
                                  ? []
                                  : projectDetail.files.map((f) => f.id),
                            }))
                          }
                          className="text-[10px] text-indigo-400 hover:underline"
                        >
                          {contextSelection.fileIds.length === projectDetail.files.length
                            ? 'Clear'
                            : 'Select all'}
                        </button>
                      </div>
                      <div className="max-h-24 space-y-1 overflow-y-auto">
                        {projectDetail.files.map((f) => (
                          <label key={f.id} className="flex cursor-pointer items-center gap-2">
                            <input
                              type="checkbox"
                              checked={contextSelection.fileIds.includes(f.id)}
                              onChange={() =>
                                setContextSelection((prev) => ({
                                  ...prev,
                                  fileIds: prev.fileIds.includes(f.id)
                                    ? prev.fileIds.filter((id) => id !== f.id)
                                    : [...prev.fileIds, f.id],
                                }))
                              }
                              className="accent-indigo-600"
                            />
                            <span className="truncate">{f.filename}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {projectDetail.artifacts.length > 0 && (
                    <div>
                      <div className="mb-1 flex items-center justify-between font-semibold text-[var(--text-secondary)]">
                        <span>Shared Artifacts</span>
                        <button
                          type="button"
                          onClick={() =>
                            setContextSelection((prev) => ({
                              ...prev,
                              artifactIds:
                                prev.artifactIds.length === projectDetail.artifacts.length
                                  ? []
                                  : projectDetail.artifacts.map((a) => a.id),
                            }))
                          }
                          className="text-[10px] text-indigo-400 hover:underline"
                        >
                          {contextSelection.artifactIds.length === projectDetail.artifacts.length
                            ? 'Clear'
                            : 'Select all'}
                        </button>
                      </div>
                      <div className="max-h-24 space-y-1 overflow-y-auto">
                        {projectDetail.artifacts.map((a) => (
                          <label key={a.id} className="flex cursor-pointer items-center gap-2">
                            <input
                              type="checkbox"
                              checked={contextSelection.artifactIds.includes(a.id)}
                              onChange={() =>
                                setContextSelection((prev) => ({
                                  ...prev,
                                  artifactIds: prev.artifactIds.includes(a.id)
                                    ? prev.artifactIds.filter((id) => id !== a.id)
                                    : [...prev.artifactIds, a.id],
                                }))
                              }
                              className="accent-indigo-600"
                            />
                            <span className="truncate font-mono">{a.name}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {projectDetail.envVars.length > 0 && (
                    <div>
                      <div className="mb-1 flex items-center justify-between font-semibold text-[var(--text-secondary)]">
                        <span>Env / Secrets</span>
                        <button
                          type="button"
                          onClick={() =>
                            setContextSelection((prev) => ({
                              ...prev,
                              envKeys:
                                prev.envKeys.length === projectDetail.envVars.length
                                  ? []
                                  : projectDetail.envVars.map((v) => v.key),
                            }))
                          }
                          className="text-[10px] text-indigo-400 hover:underline"
                        >
                          {contextSelection.envKeys.length === projectDetail.envVars.length
                            ? 'Clear'
                            : 'Select all'}
                        </button>
                      </div>
                      <div className="max-h-24 space-y-1 overflow-y-auto">
                        {projectDetail.envVars.map((v) => (
                          <label key={v.id} className="flex cursor-pointer items-center gap-2">
                            <input
                              type="checkbox"
                              checked={contextSelection.envKeys.includes(v.key)}
                              onChange={() =>
                                setContextSelection((prev) => ({
                                  ...prev,
                                  envKeys: prev.envKeys.includes(v.key)
                                    ? prev.envKeys.filter((k) => k !== v.key)
                                    : [...prev.envKeys, v.key],
                                }))
                              }
                              className="accent-indigo-600"
                            />
                            <span className="truncate font-mono">{v.key}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <label className="flex items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={homelabEnabled}
              onChange={(e) => setHomelabEnabled(e.target.checked)}
              className="accent-indigo-600"
            />
            <Server className="h-3.5 w-3.5 text-emerald-400" />
            <span>Enable Homelab K8s (RO) context</span>
          </label>

          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              Initial Prompt (optional)
            </span>
            <textarea
              rows={3}
              value={initialMessage}
              onChange={(e) => setInitialMessage(e.target.value)}
              placeholder="Start working right away or leave blank to plan first…"
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-3 text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
            />
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-[var(--border-strong)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={creating}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {creating && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Create Session
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
