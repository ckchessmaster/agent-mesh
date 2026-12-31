import { useEffect, useRef, useState } from 'react';
import {
  isAllowedEphemeralDbEnvVar,
  normalizeRoutingTier,
  type Attachment,
  type SessionMode,
} from '@agentmesh/shared';
import {
  Activity,
  Archive,
  ArchiveRestore,
  Bookmark,
  Brain,
  Check,
  Coins,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  FileText,
  FolderGit2,
  GitBranch,
  GitPullRequest,
  ImagePlus,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  MessageSquare,
  MessageSquarePlus,
  Pin,
  PinOff,
  Plus,
  Puzzle,
  Save,
  Send,
  Server,
  Shield,
  Sparkles,
  Trash2,
  Unlink,
  Upload,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  CreateSessionInput,
  ProjectArtifactDto,
  ProjectContextSelection,
  ProjectDetailResponse,
  ProjectLink,
  ProviderStatusItem,
  RepoDto,
  RoutingPolicyDto,
  RunnerDto,
  RunnerTokenDto,
  SecuritySummary,
  SessionDto,
  UpdateProjectInput,
} from '../api/types';
import {
  ATTACHMENT_FILE_ACCEPT,
  buildRoutingOptions,
  extractClipboardFiles,
  type PendingAttachment,
} from '../utils/composer';
import { formatRelativeTime, formatTokens, formatUsd } from '../utils/format';
import { MarkdownContent } from './MarkdownContent';
import { McpServersView } from './McpServersView';
import { MemoriesView } from './MemoriesView';
import { PROJECT_COLORS, PROJECT_ICONS, ProjectIcon } from './ProjectIcon';
import { ProjectSecurityTab } from './ProjectSecurityTab';
import { RunnerSettingsFields } from './RunnerSettingsFields';

export type ProjectDashboardTab =
  | 'overview'
  | 'files'
  | 'memory'
  | 'mcp'
  | 'security'
  | 'settings';

export interface ProjectDashboardProps {
  detail: ProjectDetailResponse;
  allRepos: RepoDto[];
  sessions: SessionDto[];
  providerStatuses: ProviderStatusItem[];
  policy?: RoutingPolicyDto | null;
  loading?: boolean;
  initialTab?: ProjectDashboardTab;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: (input: CreateSessionInput) => Promise<void>;
  onUpdateSession: (
    sessionId: string,
    patch: { pinned?: boolean; archivedAt?: string | null; projectId?: string | null },
  ) => Promise<void>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onOpenNewRepoAndLink: (projectId: string) => void;
  onOpenEditRepo: (repo: RepoDto) => void;
  onUpdateProject: (projectId: string, patch: UpdateProjectInput) => Promise<void>;
  onDeleteProject: (projectId: string, deleteSessions: boolean) => Promise<void>;
  onRefreshDetail: () => Promise<void>;
  availableRunnerLabels?: string[];
  runners?: RunnerDto[];
  runnerTokens?: RunnerTokenDto[];
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function ProjectDashboard({
  detail,
  allRepos,
  sessions,
  providerStatuses,
  policy = null,
  loading = false,
  initialTab = 'overview',
  onSelectSession,
  onCreateSession,
  onUpdateSession,
  onDeleteSession,
  onOpenNewRepoAndLink,
  onOpenEditRepo,
  onUpdateProject,
  onDeleteProject,
  onRefreshDetail,
  availableRunnerLabels = [],
  runners = [],
  runnerTokens = [],
}: ProjectDashboardProps) {
  const { project, repos, files, artifacts, envVars, usage, shipRuns } = detail;
  // Live per-file staging cap from system settings; fall back to 25 MiB for older servers.
  const maxStagingBytes = detail.maxAttachmentBytes ?? 26_214_400;

  const [activeTab, setActiveTab] = useState<ProjectDashboardTab>(initialTab);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab, project.id]);

  // Overview quick-start state
  const [quickPrompt, setQuickPrompt] = useState('');
  const [quickMode, setQuickMode] = useState<SessionMode>('grill_me');
  const [quickRepoId, setQuickRepoId] = useState<string>(() => {
    const primary = repos.find((r) => r.isPrimary) ?? repos[0];
    return repos.length === 1 && primary ? primary.id : primary?.id ?? '';
  });
  const [quickRouting, setQuickRouting] = useState<string>(
    () => normalizeRoutingTier(project.defaultRoutingPreset) ?? project.defaultRoutingPreset ?? '',
  );
  const [quickContextOpen, setQuickContextOpen] = useState(false);
  const [quickContextSelection, setQuickContextSelection] = useState<ProjectContextSelection>({
    fileIds: [],
    artifactIds: [],
    envKeys: [],
  });
  const [quickAttachments, setQuickAttachments] = useState<PendingAttachment[]>([]);
  const [launchingChat, setLaunchingChat] = useState(false);
  const quickFileInputRef = useRef<HTMLInputElement | null>(null);
  const quickAttachmentsRef = useRef<PendingAttachment[]>([]);
  quickAttachmentsRef.current = quickAttachments;

  useEffect(() => {
    return () => {
      for (const item of quickAttachmentsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  // Overview filters
  const [repoFilter, setRepoFilter] = useState<string>('all');
  const [showArchivedSessions, setShowArchivedSessions] = useState(false);

  // Link existing repo selector
  const [linkRepoPickerOpen, setLinkRepoPickerOpen] = useState(false);
  const [linkingRepoId, setLinkingRepoId] = useState('');
  const [linkingBusy, setLinkingBusy] = useState(false);

  // Files & Artifacts tab state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [selectedArtifactId, setSelectedArtifactId] = useState<string | null>(
    artifacts[0]?.id ?? null,
  );
  const [editingArtifactName, setEditingArtifactName] = useState<string | null>(null);
  const [artifactDraft, setArtifactDraft] = useState('');
  const [newArtifactName, setNewArtifactName] = useState('');
  const [creatingArtifact, setCreatingArtifact] = useState(false);
  const [savingArtifact, setSavingArtifact] = useState(false);

  // Settings & Context tab state
  const [instructionsDraft, setInstructionsDraft] = useState(project.instructions);
  const [savingInstructions, setSavingInstructions] = useState(false);

  const [linksDraft, setLinksDraft] = useState<ProjectLink[]>(project.links);
  const [newLinkTitle, setNewLinkTitle] = useState('');
  const [newLinkUrl, setNewLinkUrl] = useState('');
  const [savingLinks, setSavingLinks] = useState(false);

  const [envKey, setEnvKey] = useState('');
  const [envValue, setEnvValue] = useState('');
  const [envIsSecret, setEnvIsSecret] = useState(true);
  const [envDescription, setEnvDescription] = useState('');
  const [savingEnv, setSavingEnv] = useState(false);

  const [nameDraft, setNameDraft] = useState(project.name);
  const [descDraft, setDescDraft] = useState(project.description);
  const [iconDraft, setIconDraft] = useState(project.icon);
  const [colorDraft, setColorDraft] = useState(project.color);
  const [routingPresetDraft, setRoutingPresetDraft] = useState(
    () => normalizeRoutingTier(project.defaultRoutingPreset) ?? project.defaultRoutingPreset ?? '',
  );
  const [namespacesDraft, setNamespacesDraft] = useState(project.homelabNamespaces.join(', '));
  const [requiredLabelsDraft, setRequiredLabelsDraft] = useState<string[]>(
    project.requiredLabels ?? [],
  );
  const [preferredRunnerDraft, setPreferredRunnerDraft] = useState<string | null>(
    project.preferredRunner ?? null,
  );
  const [useWorktreesDraft, setUseWorktreesDraft] = useState<boolean>(
    project.useWorktrees ?? true,
  );
  const [securityScanEnabledDraft, setSecurityScanEnabledDraft] = useState<boolean>(
    project.securityScanEnabled ?? false,
  );
  const [ephemeralDbEnabledDraft, setEphemeralDbEnabledDraft] = useState<boolean>(
    project.ephemeralDbEnabled ?? false,
  );
  const [ephemeralDbEnvVarDraft, setEphemeralDbEnvVarDraft] = useState<string>(
    project.ephemeralDbEnvVar ?? 'TEST_DATABASE_URL',
  );
  const [securitySummary, setSecuritySummary] = useState<SecuritySummary | null>(null);
  const [savingIdentity, setSavingIdentity] = useState(false);

  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deleteSessionsChoice, setDeleteSessionsChoice] = useState(false);
  const [deletingProject, setDeletingProject] = useState(false);

  const [tabError, setTabError] = useState<string | null>(null);

  useEffect(() => {
    setInstructionsDraft(project.instructions);
    setLinksDraft(project.links);
    setNameDraft(project.name);
    setDescDraft(project.description);
    setIconDraft(project.icon);
    setColorDraft(project.color);
    const normalizedPreset =
      normalizeRoutingTier(project.defaultRoutingPreset) ?? project.defaultRoutingPreset ?? '';
    setRoutingPresetDraft(normalizedPreset);
    setNamespacesDraft(project.homelabNamespaces.join(', '));
    setRequiredLabelsDraft(project.requiredLabels ?? []);
    setPreferredRunnerDraft(project.preferredRunner ?? null);
    setUseWorktreesDraft(project.useWorktrees ?? true);
    setSecurityScanEnabledDraft(project.securityScanEnabled ?? false);
    setEphemeralDbEnabledDraft(project.ephemeralDbEnabled ?? false);
    setEphemeralDbEnvVarDraft(project.ephemeralDbEnvVar ?? 'TEST_DATABASE_URL');
    setQuickRouting(normalizedPreset);
    const primary = repos.find((r) => r.isPrimary) ?? repos[0];
    setQuickRepoId(primary?.id ?? '');
  }, [project, repos]);

  useEffect(() => {
    let cancelled = false;
    void apiClient
      .getProjectSecurity(project.id, { status: 'open' })
      .then((res) => {
        if (!cancelled) setSecuritySummary(res.openSummary);
      })
      .catch(() => {
        // Ignore if security endpoint unavailable in standalone component tests
      });
    return () => {
      cancelled = true;
    };
  }, [project.id]);

  useEffect(() => {
    if (!selectedArtifactId && artifacts[0]) {
      setSelectedArtifactId(artifacts[0].id);
    }
  }, [artifacts, selectedArtifactId]);

  const routingOptions = buildRoutingOptions(providerStatuses, policy);
  const unlinkedRepos = allRepos.filter((r) => !repos.some((linked) => linked.id === r.id));

  const projectSessions = sessions.filter((s) => s.projectId === project.id);
  const filteredSessions = projectSessions.filter((s) => {
    if (!showArchivedSessions && s.archivedAt) return false;
    if (repoFilter === 'none') return s.repoId === null;
    if (repoFilter !== 'all') return s.repoId === repoFilter;
    return true;
  });

  const activeSessionsCount = projectSessions.filter(
    (s) => s.status === 'running' || s.status === 'queued' || s.status === 'shipping',
  ).length;
  const openPrs = shipRuns.filter(
    (r) => r.prNumber !== null && !['completed', 'failed', 'cancelled'].includes(r.status),
  );
  const totalSelectedContextCount =
    quickContextSelection.fileIds.length +
    quickContextSelection.artifactIds.length +
    quickContextSelection.envKeys.length;

  const uploadQuickFiles = async (incoming: File[]) => {
    if (incoming.length === 0) return;

    const staged: PendingAttachment[] = incoming.map((file) => ({
      localId: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      filename: file.name || `screenshot-${Date.now()}.png`,
      previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
      uploading: true,
    }));

    setQuickAttachments((prev) => [...prev, ...staged]);

    await Promise.all(
      incoming.map(async (file, idx) => {
        const entry = staged[idx];
        if (!entry) return;
        try {
          const uploaded = await apiClient.uploadAttachment('general', file);
          setQuickAttachments((prev) =>
            prev.map((item) =>
              item.localId === entry.localId
                ? { ...item, uploading: false, attachment: uploaded }
                : item,
            ),
          );
        } catch (err) {
          setQuickAttachments((prev) =>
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

  const handleQuickPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const pastedFiles = extractClipboardFiles(e.clipboardData?.items);
    if (pastedFiles.length > 0) {
      e.preventDefault();
      void uploadQuickFiles(pastedFiles);
    }
  };

  const removeQuickAttachment = (localId: string) => {
    setQuickAttachments((prev) => {
      const target = prev.find((item) => item.localId === localId);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((item) => item.localId !== localId);
    });
  };

  const quickUploadingAny = quickAttachments.some((a) => a.uploading);
  const readyQuickAttachments = quickAttachments
    .map((a) => a.attachment)
    .filter((a): a is Attachment => Boolean(a));

  const handleQuickLaunch = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = quickPrompt.trim();
    if ((!trimmed && readyQuickAttachments.length === 0) || quickUploadingAny) return;
    setLaunchingChat(true);
    setTabError(null);
    try {
      const initialMessage = trimmed || '(Attached screenshot)';
      await onCreateSession({
        projectId: project.id,
        repoId: quickRepoId || null,
        mode: quickMode,
        phase: quickMode === 'autopilot' ? 'chat' : 'grill_me',
        routingOverride: quickRouting || null,
        projectContextSelection: quickContextSelection,
        initialMessage,
        attachments: readyQuickAttachments.length > 0 ? readyQuickAttachments : undefined,
      });
      setQuickPrompt('');
      setQuickAttachments((prev) => {
        for (const item of prev) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
        return [];
      });
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to start session');
    } finally {
      setLaunchingChat(false);
    }
  };

  const handleLinkExistingRepo = async () => {
    const targetId = linkingRepoId || unlinkedRepos[0]?.id;
    if (!targetId) return;
    setLinkingBusy(true);
    setTabError(null);
    try {
      await apiClient.linkRepoToProject(project.id, targetId, repos.length === 0);
      setLinkRepoPickerOpen(false);
      setLinkingRepoId('');
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to link repository');
    } finally {
      setLinkingBusy(false);
    }
  };

  const handleUnlinkRepo = async (repoId: string) => {
    setTabError(null);
    try {
      await apiClient.unlinkRepoFromProject(project.id, repoId);
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to unlink repository');
    }
  };

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploadingFile(true);
    setTabError(null);
    try {
      for (const file of Array.from(fileList)) {
        await apiClient.uploadProjectFile(project.id, file);
      }
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'File upload failed');
    } finally {
      setUploadingFile(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleDownloadFile = async (fileId: string, filename: string) => {
    try {
      const blob = await apiClient.fetchProjectFileBlob(project.id, fileId);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to download file');
    }
  };

  const handleDeleteFile = async (fileId: string) => {
    try {
      await apiClient.deleteProjectFile(project.id, fileId);
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to delete file');
    }
  };

  const selectedArtifact: ProjectArtifactDto | null =
    artifacts.find((a) => a.id === selectedArtifactId) ?? artifacts[0] ?? null;

  const handleSaveArtifact = async (name: string) => {
    setSavingArtifact(true);
    setTabError(null);
    try {
      const saved = await apiClient.putProjectArtifact(project.id, name, {
        content: artifactDraft,
      });
      setEditingArtifactName(null);
      setCreatingArtifact(false);
      setNewArtifactName('');
      setSelectedArtifactId(saved.id);
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to save artifact');
    } finally {
      setSavingArtifact(false);
    }
  };

  const handleDeleteArtifact = async (artifactId: string) => {
    try {
      await apiClient.deleteProjectArtifact(project.id, artifactId);
      if (selectedArtifactId === artifactId) setSelectedArtifactId(null);
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to delete artifact');
    }
  };

  const handleSaveInstructions = async () => {
    setSavingInstructions(true);
    setTabError(null);
    try {
      await onUpdateProject(project.id, { instructions: instructionsDraft });
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to save instructions');
    } finally {
      setSavingInstructions(false);
    }
  };

  const handleAddLink = async () => {
    if (!newLinkTitle.trim() || !newLinkUrl.trim()) return;
    const nextLinks: ProjectLink[] = [
      ...linksDraft,
      {
        id: `lnk-${Date.now()}`,
        title: newLinkTitle.trim(),
        url: newLinkUrl.trim(),
      },
    ];
    setSavingLinks(true);
    setTabError(null);
    try {
      await onUpdateProject(project.id, { links: nextLinks });
      setLinksDraft(nextLinks);
      setNewLinkTitle('');
      setNewLinkUrl('');
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to add bookmark');
    } finally {
      setSavingLinks(false);
    }
  };

  const handleRemoveLink = async (linkId: string) => {
    const nextLinks = linksDraft.filter((l) => l.id !== linkId);
    setSavingLinks(true);
    setTabError(null);
    try {
      await onUpdateProject(project.id, { links: nextLinks });
      setLinksDraft(nextLinks);
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to remove bookmark');
    } finally {
      setSavingLinks(false);
    }
  };

  const handleSaveEnvVar = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!envKey.trim() || !envValue) return;
    setSavingEnv(true);
    setTabError(null);
    try {
      await apiClient.upsertProjectEnvVar(project.id, {
        key: envKey.trim(),
        value: envValue,
        isSecret: envIsSecret,
        description: envDescription.trim() || null,
      });
      setEnvKey('');
      setEnvValue('');
      setEnvDescription('');
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to save environment variable');
    } finally {
      setSavingEnv(false);
    }
  };

  const handleDeleteEnvVar = async (key: string) => {
    try {
      await apiClient.deleteProjectEnvVar(project.id, key);
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to delete environment variable');
    }
  };

  const handleSaveIdentity = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nameDraft.trim()) return;
    const trimmedEnvVar = ephemeralDbEnvVarDraft.trim() || 'TEST_DATABASE_URL';
    if (ephemeralDbEnabledDraft && !isAllowedEphemeralDbEnvVar(trimmedEnvVar)) {
      setTabError(
        'Env variable name must be uppercase letters, digits, or underscores and cannot be DATABASE_URL or a sensitive/runtime variable (e.g. PATH, LD_PRELOAD, NODE_OPTIONS, RUNNER_*, AGENTMESH_*).',
      );
      return;
    }
    setSavingIdentity(true);
    setTabError(null);
    try {
      const namespaces = namespacesDraft
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await onUpdateProject(project.id, {
        name: nameDraft.trim(),
        description: descDraft.trim(),
        icon: iconDraft,
        color: colorDraft,
        defaultRoutingPreset: routingPresetDraft || null,
        homelabNamespaces: namespaces,
        requiredLabels: requiredLabelsDraft,
        preferredRunner: preferredRunnerDraft,
        useWorktrees: useWorktreesDraft,
        securityScanEnabled: securityScanEnabledDraft,
        ephemeralDbEnabled: ephemeralDbEnabledDraft,
        ephemeralDbEnvVar: trimmedEnvVar,
      });
      await onRefreshDetail();
    } catch (err) {
      setTabError(err instanceof Error ? err.message : 'Failed to update project settings');
    } finally {
      setSavingIdentity(false);
    }
  };

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain overflow-x-hidden p-3 sm:p-6">
      <div className="mx-auto max-w-6xl min-w-0 space-y-5">
        {/* Project Header */}
        <div className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:p-5">
          <div className="flex min-w-0 items-start gap-3.5">
            <div
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border"
              style={{
                borderColor: `${project.color}55`,
                backgroundColor: `${project.color}1c`,
              }}
            >
              <ProjectIcon icon={project.icon} color={project.color} className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-lg font-semibold text-[var(--text-primary)]">
                  {project.name}
                </h2>
                {project.pinned && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-400">
                    <Pin className="h-2.5 w-2.5" />
                    Pinned
                  </span>
                )}
                {loading && <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-700 dark:text-indigo-400" />}
              </div>
              <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
                {project.description || 'Project workspace for sessions, repositories, files, and instructions.'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void onUpdateProject(project.id, { pinned: !project.pinned })}
              className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {project.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
              {project.pinned ? 'Unpin' : 'Pin'}
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="no-scrollbar flex max-w-full items-center gap-1 overflow-x-auto rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-1 sm:w-fit">
          {[
            { id: 'overview' as const, label: 'Overview', icon: Activity },
            {
              id: 'files' as const,
              label: `Files & Artifacts (${files.length + artifacts.length})`,
              icon: FileText,
            },
            { id: 'memory' as const, label: 'Memory', icon: Brain },
            { id: 'mcp' as const, label: 'MCP', icon: Puzzle },
            {
              id: 'security' as const,
              label: 'Security',
              icon: Shield,
              badge:
                securitySummary && securitySummary.critical + securitySummary.high > 0
                  ? securitySummary.critical + securitySummary.high
                  : 0,
            },
            { id: 'settings' as const, label: 'Context & Settings', icon: KeyRound },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            const badge = 'badge' in tab ? (tab.badge ?? 0) : 0;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                  active
                    ? 'bg-indigo-600 text-white shadow-xs'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{tab.label}</span>
                {badge > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${
                      active
                        ? 'bg-white/20 text-white'
                        : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                    }`}
                  >
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {tabError && (
          <div className="flex items-center justify-between rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
            <span>{tabError}</span>
            <button type="button" onClick={() => setTabError(null)}>
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* ================= OVERVIEW TAB ================= */}
        {activeTab === 'overview' && (
          <div className="space-y-5">
            {/* Quick-Start Chat Bar */}
            <form
              onSubmit={(e) => void handleQuickLaunch(e)}
              className="rounded-2xl border border-indigo-600/35 dark:border-indigo-500/30 bg-[var(--bg-surface)] p-4 shadow-sm"
            >
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
                  <MessageSquarePlus className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                  <span>Start a session in {project.name}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  {(['grill_me', 'autopilot'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setQuickMode(m)}
                      className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 font-medium transition ${
                        quickMode === m
                          ? m === 'grill_me'
                            ? 'bg-amber-500/20 text-amber-800 dark:text-amber-400'
                            : 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-400'
                          : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                      }`}
                    >
                      {m === 'grill_me' && <Sparkles className="h-3 w-3" />}
                      {m === 'autopilot' && <MessageSquare className="h-3 w-3" />}
                      {m === 'grill_me' ? 'Plan' : 'Chat'}
                    </button>
                  ))}
                </div>
              </div>

              {quickAttachments.length > 0 && (
                <div className="mb-2.5 flex flex-wrap gap-2">
                  {quickAttachments.map((item) => (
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
                        onClick={() => removeQuickAttachment(item.localId)}
                        className="absolute right-1.5 top-1.5 rounded-md p-0.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                        aria-label={`Remove ${item.filename}`}
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <input
                ref={quickFileInputRef}
                type="file"
                accept={ATTACHMENT_FILE_ACCEPT}
                multiple
                className="hidden"
                onChange={(e) => {
                  const list = e.target.files ? Array.from(e.target.files) : [];
                  if (list.length > 0) void uploadQuickFiles(list);
                  e.target.value = '';
                }}
              />

              <div className="flex flex-col gap-2.5 sm:flex-row">
                <textarea
                  rows={2}
                  value={quickPrompt}
                  onChange={(e) => setQuickPrompt(e.target.value)}
                  onPaste={handleQuickPaste}
                  placeholder="Ask a question, plan a feature, paste screenshots, or kick off a task…"
                  className="flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-2.5 text-base text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-indigo-500 focus:outline-none sm:text-xs"
                />
                <button
                  type="submit"
                  disabled={
                    launchingChat ||
                    quickUploadingAny ||
                    (!quickPrompt.trim() && readyQuickAttachments.length === 0)
                  }
                  className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-45 sm:w-32"
                >
                  {launchingChat || quickUploadingAny ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  {quickUploadingAny ? 'Uploading…' : 'Start'}
                </button>
              </div>

              <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => quickFileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 font-medium text-[var(--text-secondary)] transition hover:border-indigo-500/50 hover:text-[var(--text-primary)]"
                  title="Attach screenshot or file (or paste directly)"
                >
                  <ImagePlus className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />
                  <span>Attach File</span>
                </button>
                <select
                  value={quickRepoId}
                  onChange={(e) => setQuickRepoId(e.target.value)}
                  aria-label="Target repository"
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[var(--text-primary)]"
                >
                  <option value="">No repo (scratch workspace)</option>
                  {repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>

                <select
                  value={quickRouting}
                  onChange={(e) => setQuickRouting(e.target.value)}
                  aria-label="Routing override"
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[var(--text-primary)]"
                >
                  {routingOptions.map((opt) => (
                    <option key={opt.value ?? 'auto'} value={opt.value ?? ''}>
                      {opt.label}
                    </option>
                  ))}
                </select>

                {(files.length > 0 || artifacts.length > 0 || envVars.length > 0) && (
                  <button
                    type="button"
                    onClick={() => setQuickContextOpen((p) => !p)}
                    className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 font-medium transition ${
                      totalSelectedContextCount > 0
                        ? 'border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                        : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                    }`}
                  >
                    <FileText className="h-3 w-3" />
                    Context Opt-In ({totalSelectedContextCount})
                  </button>
                )}

                {project.instructions.trim() && (
                  <span className="ml-auto text-[10px] text-emerald-700 dark:text-emerald-400">
                    ✓ Project instructions auto-applied
                  </span>
                )}
              </div>

              {quickContextOpen && (
                <div className="mt-3 grid gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3 text-[11px] sm:grid-cols-3">
                  <div>
                    <div className="mb-1 flex items-center justify-between font-semibold text-[var(--text-secondary)]">
                      <span>Files ({files.length})</span>
                      {files.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setQuickContextSelection((prev) => ({
                              ...prev,
                              fileIds:
                                prev.fileIds.length === files.length ? [] : files.map((f) => f.id),
                            }))
                          }
                          className="text-[10px] text-indigo-700 dark:text-indigo-400 hover:underline"
                        >
                          {quickContextSelection.fileIds.length === files.length
                            ? 'Clear'
                            : 'Select all'}
                        </button>
                      )}
                    </div>
                    <div className="max-h-28 space-y-1 overflow-y-auto">
                      {files.map((f) => (
                        <label key={f.id} className="flex cursor-pointer items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={quickContextSelection.fileIds.includes(f.id)}
                            onChange={() =>
                              setQuickContextSelection((prev) => ({
                                ...prev,
                                fileIds: prev.fileIds.includes(f.id)
                                  ? prev.fileIds.filter((id) => id !== f.id)
                                  : [...prev.fileIds, f.id],
                              }))
                            }
                            className="accent-indigo-600"
                          />
                          <span className="truncate">{f.filename}</span>
                          <span className="ml-auto shrink-0 text-[10px] text-[var(--text-muted)]">
                            {formatBytes(f.sizeBytes)}
                          </span>
                          {f.sizeBytes > maxStagingBytes && (
                            <span className="shrink-0 rounded bg-rose-500/15 px-1 py-0.5 text-[9px] font-medium text-rose-700 dark:text-rose-400">
                              Over limit
                            </span>
                          )}
                        </label>
                      ))}
                    </div>
                    <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                      Checked files stage into <code className="font-mono">.agentmesh/project-files/</code> on turn start.
                    </p>
                  </div>

                  <div>
                    <div className="mb-1 flex items-center justify-between font-semibold text-[var(--text-secondary)]">
                      <span>Artifacts ({artifacts.length})</span>
                      {artifacts.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setQuickContextSelection((prev) => ({
                              ...prev,
                              artifactIds:
                                prev.artifactIds.length === artifacts.length
                                  ? []
                                  : artifacts.map((a) => a.id),
                            }))
                          }
                          className="text-[10px] text-indigo-700 dark:text-indigo-400 hover:underline"
                        >
                          {quickContextSelection.artifactIds.length === artifacts.length
                            ? 'Clear'
                            : 'Select all'}
                        </button>
                      )}
                    </div>
                    <div className="max-h-28 space-y-1 overflow-y-auto">
                      {artifacts.map((a) => (
                        <label key={a.id} className="flex cursor-pointer items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={quickContextSelection.artifactIds.includes(a.id)}
                            onChange={() =>
                              setQuickContextSelection((prev) => ({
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

                  <div>
                    <div className="mb-1 flex items-center justify-between font-semibold text-[var(--text-secondary)]">
                      <span>Env / Secrets ({envVars.length})</span>
                      {envVars.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setQuickContextSelection((prev) => ({
                              ...prev,
                              envKeys:
                                prev.envKeys.length === envVars.length
                                  ? []
                                  : envVars.map((v) => v.key),
                            }))
                          }
                          className="text-[10px] text-indigo-700 dark:text-indigo-400 hover:underline"
                        >
                          {quickContextSelection.envKeys.length === envVars.length
                            ? 'Clear'
                            : 'Select all'}
                        </button>
                      )}
                    </div>
                    <div className="max-h-28 space-y-1 overflow-y-auto">
                      {envVars.map((v) => (
                        <label key={v.id} className="flex cursor-pointer items-center gap-1.5">
                          <input
                            type="checkbox"
                            checked={quickContextSelection.envKeys.includes(v.key)}
                            onChange={() =>
                              setQuickContextSelection((prev) => ({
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
                </div>
              )}
            </form>

            {/* Summary Stat Cards */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                <div className="text-[11px] font-medium text-[var(--text-muted)]">Sessions</div>
                <div className="mt-1 flex items-baseline gap-2">
                  <span className="text-xl font-semibold text-[var(--text-primary)]">
                    {projectSessions.length}
                  </span>
                  {activeSessionsCount > 0 && (
                    <span className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      {activeSessionsCount} active
                    </span>
                  )}
                </div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                <div className="text-[11px] font-medium text-[var(--text-muted)]">Open PRs</div>
                <div className="mt-1 flex items-baseline gap-2">
                  <span className="text-xl font-semibold text-[var(--text-primary)]">
                    {openPrs.length}
                  </span>
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {repos.length} repo{repos.length === 1 ? '' : 's'}
                  </span>
                </div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                <div className="text-[11px] font-medium text-[var(--text-muted)]">Tokens Used</div>
                <div className="mt-1 text-xl font-semibold text-[var(--text-primary)]">
                  {formatTokens(usage.totals.inputTokens + usage.totals.outputTokens)}
                </div>
                <div className="text-[10px] text-[var(--text-muted)]">
                  {usage.totals.turns} turns
                </div>
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3.5">
                <div className="flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)]">
                  <Coins className="h-3 w-3 text-amber-800 dark:text-amber-400" />
                  Estimated Spend
                </div>
                <div className="mt-1 text-xl font-semibold text-[var(--text-primary)]">
                  {formatUsd(usage.totals.costUsd)}
                </div>
              </div>
            </div>

            <div className="grid gap-5 lg:grid-cols-3">
              {/* Sessions Panel (2 cols) */}
              <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 lg:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Sessions ({filteredSessions.length})
                  </h3>
                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                    <select
                      value={repoFilter}
                      onChange={(e) => setRepoFilter(e.target.value)}
                      className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-[var(--text-secondary)]"
                    >
                      <option value="all">All Repos</option>
                      <option value="none">Scratch (No Repo)</option>
                      {repos.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name}
                        </option>
                      ))}
                    </select>
                    <label className="inline-flex cursor-pointer items-center gap-1 text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={showArchivedSessions}
                        onChange={(e) => setShowArchivedSessions(e.target.checked)}
                        className="accent-indigo-600"
                      />
                      Archived
                    </label>
                  </div>
                </div>

                {filteredSessions.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
                    No sessions match the current filter. Start one above!
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {filteredSessions.map((sess) => {
                      const repo = sess.repoId
                        ? allRepos.find((r) => r.id === sess.repoId)
                        : null;
                      return (
                        <div
                          key={sess.id}
                          className="group flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 transition hover:border-indigo-600/40 dark:hover:border-indigo-500/40"
                        >
                          <button
                            type="button"
                            onClick={() => onSelectSession(sess.id)}
                            className="min-w-0 flex-1 text-left"
                          >
                            <div className="flex items-center gap-1.5">
                              {sess.pinned && <Pin className="h-3 w-3 shrink-0 text-amber-800 dark:text-amber-400" />}
                              <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                                {sess.title}
                              </span>
                              <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                {sess.status}
                              </span>
                            </div>
                            <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[10px] text-[var(--text-muted)]">
                              <span>{repo ? repo.name : 'Scratch workspace'}</span>
                              {sess.branchName && (
                                <span className="inline-flex items-center gap-0.5 font-mono">
                                  <GitBranch className="h-2.5 w-2.5" />
                                  {sess.branchName}
                                </span>
                              )}
                              <span>{formatRelativeTime(sess.updatedAt)}</span>
                            </div>
                          </button>

                          <div className="flex shrink-0 items-center gap-1 opacity-100 sm:opacity-75 sm:group-hover:opacity-100">
                            <button
                              type="button"
                              onClick={() =>
                                void onUpdateSession(sess.id, { pinned: !sess.pinned })
                              }
                              title={sess.pinned ? 'Unpin' : 'Pin'}
                              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-amber-800 dark:hover:text-amber-400 sm:p-1"
                            >
                              {sess.pinned ? <PinOff className="h-3.5 w-3.5" /> : <Pin className="h-3.5 w-3.5" />}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                void onUpdateSession(sess.id, {
                                  archivedAt: sess.archivedAt ? null : new Date().toISOString(),
                                })
                              }
                              title={sess.archivedAt ? 'Unarchive' : 'Archive'}
                              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] sm:p-1"
                            >
                              {sess.archivedAt ? (
                                <ArchiveRestore className="h-3.5 w-3.5" />
                              ) : (
                                <Archive className="h-3.5 w-3.5" />
                              )}
                            </button>
                            <button
                              type="button"
                              onClick={() => void onDeleteSession(sess.id)}
                              title="Delete session"
                              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400 sm:p-1"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Right Column: Linked Repos + Ship + Bookmarks */}
              <div className="space-y-4">
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Linked Repos ({repos.length})
                    </h3>
                    <div className="flex items-center gap-1">
                      {unlinkedRepos.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setLinkRepoPickerOpen((p) => !p)}
                          className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-indigo-700 dark:text-indigo-400 hover:bg-indigo-500/15"
                        >
                          <Link2 className="h-3 w-3" />
                          Link Existing
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => onOpenNewRepoAndLink(project.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      >
                        <Plus className="h-3 w-3" />
                        Register
                      </button>
                    </div>
                  </div>

                  {linkRepoPickerOpen && unlinkedRepos.length > 0 && (
                    <div className="mb-2.5 flex items-center gap-1.5 rounded-xl border border-indigo-600/35 dark:border-indigo-500/30 bg-indigo-500/10 p-2 text-xs">
                      <select
                        value={linkingRepoId || unlinkedRepos[0]?.id || ''}
                        onChange={(e) => setLinkingRepoId(e.target.value)}
                        className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-xs"
                      >
                        {unlinkedRepos.map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={linkingBusy}
                        onClick={() => void handleLinkExistingRepo()}
                        className="rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500"
                      >
                        {linkingBusy ? '…' : 'Link'}
                      </button>
                    </div>
                  )}

                  {repos.length === 0 ? (
                    <p className="text-xs text-[var(--text-muted)]">
                      No repositories linked yet. Sessions in this project will use isolated scratch workspaces.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {repos.map((r) => (
                        <div
                          key={r.id}
                          className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-2.5 py-2 text-xs"
                        >
                          <button
                            type="button"
                            onClick={() => onOpenEditRepo(r)}
                            className="flex min-w-0 flex-1 items-center gap-2 text-left"
                          >
                            <FolderGit2 className="h-3.5 w-3.5 shrink-0 text-indigo-700 dark:text-indigo-400" />
                            <div className="min-w-0">
                              <div className="truncate font-medium text-[var(--text-primary)]">
                                {r.name}
                              </div>
                              <div className="font-mono text-[10px] text-[var(--text-muted)]">
                                {r.defaultBranch}
                              </div>
                            </div>
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleUnlinkRepo(r.id)}
                            title="Unlink repository from project"
                            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400"
                          >
                            <Unlink className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {shipRuns.length > 0 && (
                    <div className="mt-3 border-t border-[var(--border-subtle)] pt-2.5">
                      <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                        Recent PRs &amp; Ship Runs
                      </div>
                      <div className="space-y-1">
                        {shipRuns.slice(0, 4).map((run) => (
                          <div
                            key={run.id}
                            className="flex items-center justify-between gap-2 text-[11px]"
                          >
                            <span className="inline-flex items-center gap-1 truncate text-[var(--text-secondary)]">
                              <GitPullRequest className="h-3 w-3 shrink-0 text-indigo-700 dark:text-indigo-400" />
                              {run.prUrl ? (
                                <a
                                  href={run.prUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-indigo-700 dark:text-indigo-400 hover:underline"
                                >
                                  PR #{run.prNumber}
                                </a>
                              ) : (
                                <span className="font-mono">{run.branchName}</span>
                              )}
                            </span>
                            <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                              {run.status.replace(/_/g, ' ')}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                {/* Bookmarks Card */}
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Bookmarks ({project.links.length})
                    </h3>
                    <button
                      type="button"
                      onClick={() => setActiveTab('settings')}
                      className="text-[11px] text-indigo-700 dark:text-indigo-400 hover:underline"
                    >
                      Manage
                    </button>
                  </div>
                  {project.links.length === 0 ? (
                    <p className="text-xs text-[var(--text-muted)]">
                      No bookmarks added yet.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {project.links.map((lnk) => (
                        <a
                          key={lnk.id}
                          href={lnk.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:border-indigo-600/40 dark:hover:border-indigo-500/40"
                        >
                          <span className="flex min-w-0 items-center gap-1.5 truncate">
                            <Bookmark className="h-3 w-3 shrink-0 text-indigo-700 dark:text-indigo-400" />
                            <span className="truncate">{lnk.title}</span>
                          </span>
                          <ExternalLink className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
                        </a>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ================= FILES & ARTIFACTS TAB ================= */}
        {activeTab === 'files' && (
          <div className="grid gap-5 lg:grid-cols-2">
            {/* Uploaded Knowledge Files */}
            <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Project Files ({files.length})
                  </h3>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Stored in S3/object storage; up to {formatBytes(maxStagingBytes)} per file; opt-in
                    per session to stage into <code className="font-mono">.agentmesh/project-files/</code>.
                  </p>
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => void handleUploadFiles(e.target.files)}
                />
                <button
                  type="button"
                  disabled={uploadingFile}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {uploadingFile ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Upload className="h-3.5 w-3.5" />
                  )}
                  Upload File
                </button>
              </div>

              {files.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
                  No project files uploaded yet.
                </div>
              ) : (
                <div className="space-y-1.5">
                  {files.map((f) => (
                    <div
                      key={f.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-[var(--text-primary)]">
                          {f.filename}
                        </div>
                        <div className="text-[10px] text-[var(--text-muted)]">
                          {formatBytes(f.sizeBytes)} · {f.mimeType} · {formatRelativeTime(f.createdAt)}
                        </div>
                        {f.sizeBytes > maxStagingBytes && (
                          <div className="mt-1 inline-flex items-center gap-1 rounded-md bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-400">
                            Exceeds {formatBytes(maxStagingBytes)} staging limit — will be skipped
                          </div>
                        )}
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleDownloadFile(f.id, f.filename)}
                          title="Download file"
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)]"
                        >
                          <Download className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteFile(f.id)}
                          title="Delete file"
                          className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Shared Project Artifacts */}
            <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Shared Artifacts ({artifacts.length})
                  </h3>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Markdown docs authored here or promoted from session specs/plans.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setCreatingArtifact(true);
                    setEditingArtifactName(null);
                    setArtifactDraft('# New Project Doc\n\n');
                  }}
                  className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  New Doc
                </button>
              </div>

              {creatingArtifact && (
                <div className="space-y-2 rounded-xl border border-indigo-600/35 dark:border-indigo-500/35 bg-[var(--bg-elevated)]/60 p-3 text-xs">
                  <input
                    type="text"
                    value={newArtifactName}
                    onChange={(e) => setNewArtifactName(e.target.value)}
                    placeholder="e.g. architecture.md"
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono"
                  />
                  <textarea
                    rows={8}
                    value={artifactDraft}
                    onChange={(e) => setArtifactDraft(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5 font-mono text-xs"
                  />
                  <div className="flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setCreatingArtifact(false)}
                      className="rounded-lg px-2.5 py-1 text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={savingArtifact || !newArtifactName.trim()}
                      onClick={() => void handleSaveArtifact(newArtifactName.trim())}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                    >
                      <Save className="h-3 w-3" />
                      Save
                    </button>
                  </div>
                </div>
              )}

              {artifacts.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {artifacts.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() => {
                        setSelectedArtifactId(a.id);
                        setEditingArtifactName(null);
                      }}
                      className={`rounded-lg px-2.5 py-1 font-mono text-[11px] transition ${
                        selectedArtifact?.id === a.id
                          ? 'bg-indigo-500/20 font-semibold text-indigo-700 dark:text-indigo-400'
                          : 'bg-[var(--bg-elevated)] text-[var(--text-secondary)]'
                      }`}
                    >
                      {a.name}
                    </button>
                  ))}
                </div>
              )}

              {selectedArtifact ? (
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                    <div className="flex items-center gap-2">
                      <span className="inline-flex items-center gap-1">
                        <Eye className="h-3 w-3" />
                        v{selectedArtifact.version}
                      </span>
                      {selectedArtifact.sourceSessionId && (
                        <button
                          type="button"
                          onClick={() => onSelectSession(selectedArtifact.sourceSessionId!)}
                          className="text-indigo-700 dark:text-indigo-400 hover:underline"
                        >
                          From session
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {editingArtifactName === selectedArtifact.name ? (
                        <>
                          <button
                            type="button"
                            onClick={() => setEditingArtifactName(null)}
                            className="rounded px-2 py-0.5 hover:bg-[var(--bg-elevated)]"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={savingArtifact}
                            onClick={() => void handleSaveArtifact(selectedArtifact.name)}
                            className="inline-flex items-center gap-1 rounded bg-indigo-600 px-2 py-0.5 font-medium text-white"
                          >
                            <Save className="h-3 w-3" />
                            Save
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setEditingArtifactName(selectedArtifact.name);
                              setArtifactDraft(selectedArtifact.content);
                            }}
                            className="inline-flex items-center gap-1 rounded bg-[var(--bg-elevated)] px-2 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            <Edit3 className="h-3 w-3" />
                            Edit
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDeleteArtifact(selectedArtifact.id)}
                            className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {editingArtifactName === selectedArtifact.name ? (
                    <textarea
                      rows={12}
                      value={artifactDraft}
                      onChange={(e) => setArtifactDraft(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5 font-mono text-xs"
                    />
                  ) : (
                    <MarkdownContent content={selectedArtifact.content} />
                  )}
                </div>
              ) : (
                !creatingArtifact && (
                  <div className="rounded-xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
                    No shared artifacts yet. Create one here or promote a spec from any session.
                  </div>
                )
              )}
            </div>
          </div>
        )}

        {/* ================= MEMORY TAB ================= */}
        {activeTab === 'memory' && (
          <MemoriesView
            projects={[project]}
            projectId={project.id}
            hideScopeFilter
            defaultScope="project"
            embedded
          />
        )}

        {/* ================= MCP TAB ================= */}
        {activeTab === 'mcp' && (
          <McpServersView projects={[project]} projectId={project.id} embedded />
        )}

        {/* ================= SECURITY TAB ================= */}
        {activeTab === 'security' && (
          <ProjectSecurityTab
            projectId={project.id}
            repos={repos}
            securityScanEnabled={project.securityScanEnabled ?? false}
            onSelectSession={onSelectSession}
            onSummaryChange={setSecuritySummary}
          />
        )}

        {/* ================= CONTEXT & SETTINGS TAB ================= */}
        {activeTab === 'settings' && (
          <div className="grid gap-5 lg:grid-cols-2">
            {/* Custom Instructions */}
            <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Custom Instructions
                  </h3>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Automatically injected into every session turn in this project.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={savingInstructions}
                  onClick={() => void handleSaveInstructions()}
                  className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {savingInstructions ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                  Save
                </button>
              </div>
              <textarea
                rows={8}
                value={instructionsDraft}
                onChange={(e) => setInstructionsDraft(e.target.value)}
                placeholder="Write project conventions, architecture notes, K8s guidelines, or agent rules in Markdown…"
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-3 font-mono text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
              />
            </div>

            {/* Bookmarks CRUD */}
            <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div>
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  Links &amp; Bookmarks
                </h3>
                <p className="text-[11px] text-[var(--text-muted)]">
                  Quick-reference dashboards, docs, issue boards, or deployment URLs.
                </p>
              </div>
              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  type="text"
                  value={newLinkTitle}
                  onChange={(e) => setNewLinkTitle(e.target.value)}
                  placeholder="Label (e.g. Grafana)"
                  className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs sm:w-36"
                />
                <input
                  type="url"
                  value={newLinkUrl}
                  onChange={(e) => setNewLinkUrl(e.target.value)}
                  placeholder="https://..."
                  className="flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs"
                />
                <button
                  type="button"
                  disabled={savingLinks || !newLinkTitle.trim() || !newLinkUrl.trim()}
                  onClick={() => void handleAddLink()}
                  className="inline-flex items-center justify-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-45"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add
                </button>
              </div>

              <div className="space-y-1.5">
                {linksDraft.map((lnk) => (
                  <div
                    key={lnk.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--text-primary)]">{lnk.title}</div>
                      <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {lnk.url}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRemoveLink(lnk.id)}
                      className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {/* Encrypted Env Vars & Secrets */}
            <div className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4">
              <div>
                <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                  <Lock className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                  Environment Variables &amp; Secrets
                </h3>
                <p className="text-[11px] text-[var(--text-muted)]">
                  Encrypted at rest (AES-256-GCM). Only opted-in keys are passed to the runner process env.
                </p>
              </div>

              <form onSubmit={(e) => void handleSaveEnvVar(e)} className="space-y-2 text-xs">
                <div className="grid gap-2 sm:grid-cols-2">
                  <input
                    type="text"
                    value={envKey}
                    onChange={(e) => setEnvKey(e.target.value)}
                    placeholder="KEY_NAME"
                    className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 font-mono"
                  />
                  <input
                    type={envIsSecret ? 'password' : 'text'}
                    value={envValue}
                    onChange={(e) => setEnvValue(e.target.value)}
                    placeholder="Value"
                    className="rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5 font-mono"
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={envIsSecret}
                      onChange={(e) => setEnvIsSecret(e.target.checked)}
                      className="accent-indigo-600"
                    />
                    Mask as secret
                  </label>
                  <button
                    type="submit"
                    disabled={savingEnv || !envKey.trim() || !envValue}
                    className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-500 disabled:opacity-45"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Save Variable
                  </button>
                </div>
              </form>

              <div className="space-y-1.5">
                {envVars.map((v) => (
                  <div
                    key={v.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-[var(--text-primary)]">
                          {v.key}
                        </span>
                        {v.isSecret ? (
                          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-400">
                            secret ••••••
                          </span>
                        ) : (
                          <span className="truncate font-mono text-[11px] text-[var(--text-secondary)]">
                            {v.valuePreview ?? ''}
                          </span>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDeleteEnvVar(v.key)}
                      className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {/* Identity, Defaults & Danger Zone */}
            <div className="space-y-4">
              <form
                onSubmit={(e) => void handleSaveIdentity(e)}
                className="space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-xs"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Identity &amp; Defaults
                  </h3>
                  <button
                    type="submit"
                    disabled={savingIdentity}
                    className="inline-flex items-center gap-1 rounded-xl bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
                  >
                    {savingIdentity ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                    Save Settings
                  </button>
                </div>

                <label className="block">
                  <span className="mb-1 block font-medium text-[var(--text-secondary)]">Name</span>
                  <input
                    type="text"
                    value={nameDraft}
                    onChange={(e) => setNameDraft(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5"
                  />
                </label>

                <label className="block">
                  <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                    Description
                  </span>
                  <input
                    type="text"
                    value={descDraft}
                    onChange={(e) => setDescDraft(e.target.value)}
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-3 py-1.5"
                  />
                </label>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <span className="mb-1 block font-medium text-[var(--text-secondary)]">Icon</span>
                    <div className="grid grid-cols-6 gap-1">
                      {PROJECT_ICONS.map(({ id, Icon }) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setIconDraft(id)}
                          className={`flex h-7 items-center justify-center rounded-lg border ${
                            iconDraft === id
                              ? 'border-indigo-500 bg-indigo-500/15'
                              : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-muted)]'
                          }`}
                        >
                          <Icon className="h-3.5 w-3.5" style={iconDraft === id ? { color: colorDraft } : undefined} />
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <span className="mb-1 block font-medium text-[var(--text-secondary)]">Color</span>
                    <div className="flex flex-wrap gap-1.5">
                      {PROJECT_COLORS.map((swatch) => (
                        <button
                          key={swatch}
                          type="button"
                          onClick={() => setColorDraft(swatch)}
                          className={`flex h-6 w-6 items-center justify-center rounded-full border-2 ${
                            colorDraft === swatch ? 'border-white' : 'border-transparent opacity-80'
                          }`}
                          style={{ backgroundColor: swatch }}
                        >
                          {colorDraft === swatch && <Check className="h-3 w-3 text-white" />}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block">
                    <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                      Default Routing Preset
                    </span>
                    <select
                      value={routingPresetDraft}
                      onChange={(e) => setRoutingPresetDraft(e.target.value)}
                      className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5"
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
                      <Server className="mr-1 inline h-3 w-3 text-emerald-700 dark:text-emerald-400" />
                      Homelab K8s Namespaces
                    </span>
                    <input
                      type="text"
                      value={namespacesDraft}
                      onChange={(e) => setNamespacesDraft(e.target.value)}
                      placeholder="kube-system, monitoring"
                      className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono"
                    />
                  </label>
                </div>

                <RunnerSettingsFields
                  requiredLabels={requiredLabelsDraft}
                  onChangeRequiredLabels={setRequiredLabelsDraft}
                  useWorktrees={useWorktreesDraft}
                  onChangeUseWorktrees={setUseWorktreesDraft}
                  availableRunnerLabels={availableRunnerLabels}
                  preferredRunner={preferredRunnerDraft}
                  onChangePreferredRunner={setPreferredRunnerDraft}
                  runners={runners}
                  runnerTokens={runnerTokens}
                />

                <label className="flex items-start gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 text-xs">
                  <input
                    type="checkbox"
                    checked={securityScanEnabledDraft}
                    onChange={(e) => setSecurityScanEnabledDraft(e.target.checked)}
                    className="mt-0.5 h-4 w-4 rounded border-[var(--border-subtle)]"
                  />
                  <span>
                    <span className="block font-medium text-[var(--text-primary)]">
                      Daily Security & Dependency Scans (Trivy)
                    </span>
                    <span className="block text-[11px] text-[var(--text-muted)]">
                      Automatically scan all linked repositories once a day at 03:00 UTC on a Trivy-capable runner.
                    </span>
                  </span>
                </label>

                <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3 text-xs">
                  <label className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      checked={ephemeralDbEnabledDraft}
                      onChange={(e) => setEphemeralDbEnabledDraft(e.target.checked)}
                      className="mt-0.5 h-4 w-4 rounded border-[var(--border-subtle)]"
                    />
                    <span>
                      <span className="block font-medium text-[var(--text-primary)]">
                        Enable Ephemeral Test Postgres DB
                      </span>
                      <span className="block text-[11px] text-[var(--text-muted)]">
                        Auto-provision an isolated non-prod Postgres database on non-plan turns and inject its connection string (never overwrites DATABASE_URL).
                      </span>
                    </span>
                  </label>
                  {ephemeralDbEnabledDraft && (
                    <label className="block pl-6 text-[11px]">
                      <span className="mb-1 block font-medium text-[var(--text-secondary)]">
                        Env Variable Name
                      </span>
                      <input
                        type="text"
                        value={ephemeralDbEnvVarDraft}
                        onChange={(e) => setEphemeralDbEnvVarDraft(e.target.value)}
                        placeholder="TEST_DATABASE_URL"
                        className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                      />
                    </label>
                  )}
                </div>
              </form>

              {/* Danger Zone */}
              <div className="rounded-2xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 dark:bg-rose-500/5 p-4 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="font-semibold text-rose-700 dark:text-rose-400">Delete Project</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      Linked repositories are never deleted. Choose what happens to project sessions.
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setDeleteSessionsChoice(false);
                      setDeleteDialogOpen(true);
                    }}
                    className="rounded-xl border border-rose-600/40 dark:border-rose-500/40 bg-rose-500/15 px-3 py-1.5 font-semibold text-rose-700 dark:text-rose-400 hover:bg-rose-500/25"
                  >
                    Delete Project
                  </button>
                </div>

                {deleteDialogOpen && (
                  <div className="mt-3 space-y-2.5 rounded-xl border border-rose-600/35 dark:border-rose-500/30 bg-[var(--bg-surface)] p-3">
                    <div className="font-medium text-[var(--text-primary)]">
                      What should happen to the {projectSessions.length} session
                      {projectSessions.length === 1 ? '' : 's'} in this project?
                    </div>
                    <label className="flex cursor-pointer items-center gap-2">
                      <input
                        type="radio"
                        name="delete-project-sessions"
                        checked={!deleteSessionsChoice}
                        onChange={() => setDeleteSessionsChoice(false)}
                        className="accent-indigo-600"
                      />
                      <span>Move sessions to ungrouped &quot;Chats&quot; (Recommended)</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-rose-700 dark:text-rose-400">
                      <input
                        type="radio"
                        name="delete-project-sessions"
                        checked={deleteSessionsChoice}
                        onChange={() => setDeleteSessionsChoice(true)}
                        className="accent-rose-600"
                      />
                      <span>Also permanently delete all sessions in this project</span>
                    </label>
                    <div className="flex justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setDeleteDialogOpen(false)}
                        className="rounded-lg border border-[var(--border-subtle)] px-3 py-1"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={deletingProject}
                        onClick={async () => {
                          setDeletingProject(true);
                          try {
                            await onDeleteProject(project.id, deleteSessionsChoice);
                          } finally {
                            setDeletingProject(false);
                          }
                        }}
                        className="rounded-lg bg-rose-600 px-3 py-1 font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                      >
                        {deletingProject ? 'Deleting…' : 'Confirm Delete'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
