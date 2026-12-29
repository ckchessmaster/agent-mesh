import { useEffect, useRef, useState } from 'react';
import type { Attachment, SessionMode, ShipPolicyMode } from '@agentmesh/shared';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  ImagePlus,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  Monitor,
  Plus,
  Server,
  Sparkles,
  Tag,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  ProjectContextSelection,
  ProjectDetailResponse,
  ProjectDto,
  ProjectFileDto,
  ProviderStatusItem,
  RepoDto,
  RoutingPolicyDto,
  RunnerDto,
  RunnerTokenDto,
  SessionDto,
} from '../api/types';
import {
  ATTACHMENT_FILE_ACCEPT,
  buildRoutingOptions,
  extractClipboardFiles,
  type PendingAttachment,
} from '../utils/composer';
import {
  buildRunnerTargetOptions,
  getRunnerTargetLabel,
  getRunnerTargetWarnings,
  runnerTargetWarningToneClasses,
} from '../utils/runner-target';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export interface ProjectContextFilePickerProps {
  files: ProjectFileDto[];
  /** Live per-file staging cap in bytes; files above it will be skipped on turn. */
  maxStagingBytes: number;
  selectedFileIds: string[];
  onToggleFile: (fileId: string) => void;
  onSelectAll: () => void;
  onClearAll: () => void;
}

/**
 * Presentational project-file opt-in picker for the New Session modal. Extracted so
 * the per-file size + over-limit warning UI is unit-testable via SSR (the modal itself
 * fetches project detail in an effect, which static rendering does not run).
 */
export function ProjectContextFilePicker({
  files,
  maxStagingBytes,
  selectedFileIds,
  onToggleFile,
  onSelectAll,
  onClearAll,
}: ProjectContextFilePickerProps) {
  if (files.length === 0) {
    return null;
  }
  const allSelected = selectedFileIds.length === files.length;
  return (
    <div>
      <div className="mb-1 flex items-center justify-between font-semibold text-[var(--text-secondary)]">
        <span>Files</span>
        <button
          type="button"
          onClick={allSelected ? onClearAll : onSelectAll}
          className="text-[10px] text-indigo-700 dark:text-indigo-400 hover:underline"
        >
          {allSelected ? 'Clear' : 'Select all'}
        </button>
      </div>
      <div className="max-h-24 space-y-1 overflow-y-auto">
        {files.map((f) => (
          <label key={f.id} className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={selectedFileIds.includes(f.id)}
              onChange={() => onToggleFile(f.id)}
              className="accent-indigo-600"
            />
            <span className="truncate">{f.filename}</span>
            <span className="ml-auto shrink-0 text-[10px] text-[var(--text-muted)]">
              {formatBytes(f.sizeBytes)}
            </span>
            {f.sizeBytes > maxStagingBytes && (
              <span className="shrink-0 rounded bg-rose-500/15 px-1 py-0.5 text-[9px] font-medium text-rose-700 dark:text-rose-400">
                Over {formatBytes(maxStagingBytes)} limit
              </span>
            )}
          </label>
        ))}
      </div>
      <p className="mt-1 text-[10px] text-[var(--text-muted)]">
        Files are opt-in and only checked items stage into{' '}
        <code className="font-mono">.agentmesh/project-files/</code>.
      </p>
    </div>
  );
}

export interface NewSessionModalProps {
  projects: ProjectDto[];
  defaultProjectId: string | null;
  repos: RepoDto[];
  defaultRepoId: string | null;
  providerStatuses: ProviderStatusItem[];
  policy?: RoutingPolicyDto | null;
  availableRunnerLabels?: string[];
  runners?: RunnerDto[];
  runnerTokens?: RunnerTokenDto[];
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
  policy = null,
  availableRunnerLabels = [],
  runners = [],
  runnerTokens = [],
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
  const [computerUse, setComputerUse] = useState(false);
  const [sessionLabels, setSessionLabels] = useState<string[]>([]);
  const [labelInput, setLabelInput] = useState('');
  // `null` means Auto, not "inherit": an untouched dropdown re-inherits the
  // project default whenever the project changes (see handleProjectChange).
  const [preferredRunner, setPreferredRunner] = useState<string | null>(() =>
    projects.find((p) => p.id === defaultProjectId)?.preferredRunner ?? null,
  );
  const [runnerTouched, setRunnerTouched] = useState(false);
  const [initialMessage, setInitialMessage] = useState('');
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const [projectDetail, setProjectDetail] = useState<ProjectDetailResponse | null>(null);
  const [contextSelection, setContextSelection] = useState<ProjectContextSelection>({
    fileIds: [],
    artifactIds: [],
    envKeys: [],
  });
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingAttachmentsRef = useRef<PendingAttachment[]>([]);
  pendingAttachmentsRef.current = pendingAttachments;

  useEffect(() => {
    return () => {
      for (const item of pendingAttachmentsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const selectedProject = projects.find((p) => p.id === projectId) ?? null;
  const projectLabels = selectedProject?.requiredLabels ?? [];
  const projectDefaultRunner = selectedProject?.preferredRunner ?? null;

  // Switching projects re-inherits the runner default — unless the user has
  // deliberately picked one, which must never be clobbered.
  const handleProjectChange = (nextProjectId: string) => {
    setProjectId(nextProjectId);
    if (!runnerTouched) {
      setPreferredRunner(projects.find((p) => p.id === nextProjectId)?.preferredRunner ?? null);
    }
  };

  const runnerOptions = buildRunnerTargetOptions({
    runners,
    runnerTokens,
    currentTarget: preferredRunner,
  });
  const runnerWarnings = getRunnerTargetWarnings({
    target: preferredRunner,
    runners,
    effectiveRequiredLabels: [...projectLabels, ...sessionLabels],
    computerUse,
  });
  const showInheritedRunnerHint =
    Boolean(selectedProject) && preferredRunner === projectDefaultRunner;

  const addSessionLabels = (raw: string) => {
    const parts = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setSessionLabels((prev) => {
      const next = [...prev];
      for (const part of parts) {
        if (!next.includes(part) && !projectLabels.includes(part)) next.push(part);
      }
      return next;
    });
    setLabelInput('');
  };

  const removeSessionLabel = (label: string) => {
    setSessionLabels((prev) => prev.filter((item) => item !== label));
  };

  const suggestedLabels = availableRunnerLabels.filter(
    (l) => !sessionLabels.includes(l) && !projectLabels.includes(l),
  );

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

  const routingOptions = buildRoutingOptions(providerStatuses, policy);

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

  // Live per-file staging cap from system settings; fall back to 25 MiB for older servers.
  const maxStagingBytes = projectDetail?.maxAttachmentBytes ?? 26_214_400;

  const uploadFiles = async (files: File[]) => {
    if (files.length === 0) return;

    const staged: PendingAttachment[] = files.map((file) => ({
      localId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      filename: file.name || `screenshot-${Date.now()}.png`,
      previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
      uploading: true,
    }));

    setPendingAttachments((prev) => [...prev, ...staged]);

    await Promise.all(
      files.map(async (file, idx) => {
        const entry = staged[idx];
        if (!entry) return;
        try {
          const uploaded = await apiClient.uploadAttachment('general', file);
          setPendingAttachments((prev) =>
            prev.map((item) =>
              item.localId === entry.localId
                ? { ...item, uploading: false, attachment: uploaded }
                : item,
            ),
          );
        } catch (err) {
          setPendingAttachments((prev) =>
            prev.map((item) =>
              item.localId === entry.localId
                ? {
                    ...item,
                    uploading: false,
                    error: err instanceof Error ? err.message : 'Upload failed',
                  }
                : item,
            ),
          );
        }
      }),
    );
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = extractClipboardFiles(e.clipboardData?.items);
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void uploadFiles(pastedFiles);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDraggingOver(false);
    const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    if (dropped.length > 0) {
      void uploadFiles(dropped);
    }
  };

  const removeAttachment = (localId: string) => {
    setPendingAttachments((prev) => {
      const target = prev.find((item) => item.localId === localId);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((item) => item.localId !== localId);
    });
  };

  const uploadingAny = pendingAttachments.some((a) => a.uploading);
  const readyAttachments = pendingAttachments
    .map((a) => a.attachment)
    .filter((a): a is Attachment => Boolean(a));

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (uploadingAny) return;
    setCreating(true);
    setError(null);

    try {
      const trimmedInitial = initialMessage.trim();
      const rawPrompt =
        trimmedInitial || (readyAttachments.length > 0 ? '(Attached screenshot)' : '');

      const res = await apiClient.createSession({
        projectId: projectId || null,
        repoId: repoId || null,
        title: title.trim() || undefined,
        mode,
        phase: mode === 'autopilot' ? 'chat' : 'grill_me',
        routingOverride: routingOverride || null,
        homelabContextEnabled: homelabEnabled,
        computerUse,
        requiredLabels: sessionLabels.length > 0 ? sessionLabels : undefined,
        // Explicit `null` = Auto (overrides the project default); never `undefined` here.
        preferredRunner,
        shipPolicy: repoId ? { mode: shipMode } : null,
        projectContextSelection: projectId ? contextSelection : undefined,
        initialMessage: rawPrompt || undefined,
        attachments: readyAttachments.length > 0 ? readyAttachments : undefined,
      });
      onCreated(res.session);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create session');
    } finally {
      setCreating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 sm:items-center sm:p-4">
      <div className="safe-bottom max-h-[92dvh] w-full max-w-lg overflow-y-auto rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-4 shadow-2xl sm:rounded-2xl sm:p-5">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <MessageSquarePlus className="h-5 w-5 text-indigo-700 dark:text-indigo-400" />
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
            <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 p-2.5 text-rose-700 dark:text-rose-400">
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
                onChange={(e) => handleProjectChange(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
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
                  className="text-[10px] text-indigo-700 dark:text-indigo-400 hover:underline"
                >
                  + Add Repo
                </button>
              </div>
              <select
                value={repoId}
                onChange={(e) => setRepoId(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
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
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
            />
          </label>

          <div>
            <span className="mb-1.5 block font-medium text-[var(--text-secondary)]">Mode</span>
            <div className="grid grid-cols-2 gap-2">
              {[
                {
                  value: 'grill_me' as const,
                  label: 'Plan',
                  subtitle: 'Read-only grill-me interview',
                  icon: Sparkles,
                },
                {
                  value: 'autopilot' as const,
                  label: 'Chat',
                  subtitle: 'Quick tasks (edits & tools enabled)',
                  icon: MessageSquare,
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
                          ? 'border-amber-500/60 bg-amber-500/15 text-amber-800 dark:text-amber-400'
                          : 'border-emerald-500/60 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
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

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                Routing Tier / Model
              </span>
              <select
                value={routingOverride}
                onChange={(e) => setRoutingOverride(e.target.value)}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] sm:text-xs"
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
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-2 text-base text-[var(--text-primary)] disabled:opacity-45 sm:text-xs"
              >
                <option value="pr_only">PR Only</option>
                <option value="auto_merge">Auto-Merge on Green</option>
                <option value="merge_and_release">Merge + Release</option>
              </select>
            </label>
          </div>

          <div>
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              <Server className="mr-1 inline h-3 w-3 text-indigo-700 dark:text-indigo-400" />
              Runner (optional)
            </span>
            <select
              value={preferredRunner ?? ''}
              onChange={(e) => {
                setRunnerTouched(true);
                setPreferredRunner(e.target.value || null);
              }}
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
            >
              {runnerOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.hint ? `${opt.label} — ${opt.hint}` : opt.label}
                </option>
              ))}
            </select>
            {showInheritedRunnerHint && (
              <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                Inherited from project:{' '}
                <span className="font-medium text-[var(--text-secondary)]">
                  {getRunnerTargetLabel(preferredRunner, runners)}
                </span>
              </p>
            )}
            {runnerWarnings.length > 0 && (
              <div className="mt-1.5 space-y-1.5">
                {runnerWarnings.map((warning) => (
                  <div
                    key={warning.kind}
                    className={`rounded-xl border px-2.5 py-1.5 text-[11px] ${runnerTargetWarningToneClasses(warning.tone)}`}
                  >
                    {warning.message}
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              <Tag className="mr-1 inline h-3 w-3 text-indigo-700 dark:text-indigo-400" />
              Runner Labels (optional)
            </span>
            {projectLabels.length > 0 && (
              <div className="mb-1.5">
                <span className="text-[10px] text-[var(--text-muted)]">
                  Inherited from project:
                </span>
                <div className="mt-0.5 flex flex-wrap gap-1">
                  {projectLabels.map((label) => (
                    <span
                      key={label}
                      className="rounded-md border border-emerald-600/35 dark:border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300"
                      title="Project-level label — always applied to this session's dispatches"
                    >
                      {label}
                    </span>
                  ))}
                </div>
              </div>
            )}
            <div className="flex gap-1.5">
              <input
                type="text"
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ',') {
                    e.preventDefault();
                    addSessionLabels(labelInput);
                  }
                }}
                placeholder="e.g. godot, windows"
                className="min-w-0 flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => addSessionLabels(labelInput)}
                disabled={!labelInput.trim()}
                className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface)] disabled:opacity-45"
              >
                <Plus className="h-3 w-3" />
                Add
              </button>
            </div>
            {sessionLabels.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {sessionLabels.map((label) => (
                  <span
                    key={label}
                    className="inline-flex items-center gap-1 rounded-lg border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 font-mono text-[11px] text-indigo-700 dark:text-indigo-300"
                  >
                    {label}
                    <button
                      type="button"
                      onClick={() => removeSessionLabel(label)}
                      aria-label={`Remove label ${label}`}
                      className="rounded p-0.5 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/25 hover:text-white"
                    >
                      <X className="h-2.5 w-2.5" />
                    </button>
                  </span>
                ))}
              </div>
            )}
            {suggestedLabels.length > 0 && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1 text-[10px] text-[var(--text-muted)]">
                <span>Advertised:</span>
                {suggestedLabels.map((label) => (
                  <button
                    key={label}
                    type="button"
                    onClick={() => addSessionLabels(label)}
                    className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:border-indigo-600/40 dark:hover:border-indigo-500/40 hover:text-[var(--text-primary)]"
                  >
                    + {label}
                  </button>
                ))}
              </div>
            )}
            <p className="mt-1 text-[10px] text-[var(--text-muted)]">
              Only runners with all required labels receive this session's turns (union with project labels).
            </p>
          </div>

          {hasContextItems && projectDetail && (
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50">
              <button
                type="button"
                onClick={() => setContextOpen((p) => !p)}
                className="flex w-full items-center justify-between px-3 py-2 text-left font-medium text-[var(--text-primary)]"
              >
                <span className="flex items-center gap-1.5">
                  <FileText className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />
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
                  <ProjectContextFilePicker
                    files={projectDetail.files}
                    maxStagingBytes={maxStagingBytes}
                    selectedFileIds={contextSelection.fileIds}
                    onToggleFile={(fileId) =>
                      setContextSelection((prev) => ({
                        ...prev,
                        fileIds: prev.fileIds.includes(fileId)
                          ? prev.fileIds.filter((id) => id !== fileId)
                          : [...prev.fileIds, fileId],
                      }))
                    }
                    onSelectAll={() =>
                      setContextSelection((prev) => ({
                        ...prev,
                        fileIds: projectDetail.files.map((f) => f.id),
                      }))
                    }
                    onClearAll={() =>
                      setContextSelection((prev) => ({
                        ...prev,
                        fileIds: [],
                      }))
                    }
                  />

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
                          className="text-[10px] text-indigo-700 dark:text-indigo-400 hover:underline"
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
                          className="text-[10px] text-indigo-700 dark:text-indigo-400 hover:underline"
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
            <Server className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
            <span>Enable Homelab K8s (RO) context</span>
          </label>

          <label className="flex items-start gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-3 py-2 text-[var(--text-primary)]">
            <input
              type="checkbox"
              checked={computerUse}
              onChange={(e) => setComputerUse(e.target.checked)}
              className="mt-0.5 accent-amber-500"
            />
            <Monitor className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-800 dark:text-amber-400" />
            <span className="min-w-0">
              <span className="block font-medium">Enable Computer Use (Desktop &amp; Browser)</span>
              <span className="block text-[11px] text-[var(--text-muted)]">
                Allows screen capture, native Windows UI Automation, and an isolated browser window on an un-paused <code className="font-mono">computer-use</code> runner.
              </span>
            </span>
          </label>

          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label
                htmlFor="new-session-initial-prompt"
                className="font-medium text-[var(--text-secondary)]"
              >
                Initial Prompt (optional)
              </label>
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-indigo-500/50 hover:text-[var(--text-primary)]"
                title="Attach screenshot or file (or paste/drop directly)"
              >
                <ImagePlus className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />
                <span>Attach File</span>
              </button>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              accept={ATTACHMENT_FILE_ACCEPT}
              multiple
              className="hidden"
              onChange={(e) => {
                const list = e.target.files ? Array.from(e.target.files) : [];
                if (list.length > 0) void uploadFiles(list);
                e.target.value = '';
              }}
            />

            {pendingAttachments.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-2">
                {pendingAttachments.map((item) => (
                  <div
                    key={item.localId}
                    className={`relative flex items-center gap-2 rounded-xl border p-1.5 pr-7 text-xs ${
                      item.error
                        ? 'border-rose-600/40 dark:border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-400'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-primary)]'
                    }`}
                  >
                    {item.previewUrl ? (
                      <img
                        src={item.previewUrl}
                        alt={item.filename}
                        className="h-10 w-10 rounded-lg object-cover"
                      />
                    ) : (
                      <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[var(--bg-subtle)]">
                        <FileText className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                      </div>
                    )}
                    <div className="max-w-[140px]">
                      <div className="truncate text-[11px] font-medium">{item.filename}</div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        {item.uploading ? 'Uploading…' : item.error ? item.error : 'Ready'}
                      </div>
                    </div>
                    {item.uploading && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-700 dark:text-indigo-400" />
                    )}
                    <button
                      type="button"
                      onClick={() => removeAttachment(item.localId)}
                      className="absolute right-1.5 top-1.5 rounded-md p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                      aria-label={`Remove ${item.filename}`}
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDraggingOver(true);
              }}
              onDragLeave={() => setIsDraggingOver(false)}
              onDrop={handleDrop}
              className={`rounded-xl border transition ${
                isDraggingOver
                  ? 'border-indigo-500 bg-indigo-500/10'
                  : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] focus-within:border-indigo-500'
              }`}
            >
              <textarea
                id="new-session-initial-prompt"
                rows={3}
                value={initialMessage}
                onChange={(e) => setInitialMessage(e.target.value)}
                onPaste={handlePaste}
                placeholder="Start working right away, paste screenshots, or leave blank to plan first…"
                className="w-full rounded-xl bg-transparent p-3 text-base text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none sm:text-xs"
              />
            </div>
          </div>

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
              disabled={creating || uploadingAny}
              className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {(creating || uploadingAny) && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {uploadingAny ? 'Uploading…' : 'Create Session'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
