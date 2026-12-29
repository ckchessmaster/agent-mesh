import { useEffect, useState } from 'react';
import type {
  ReleaseBump,
  RoutingTier,
  SessionContextUsage,
  ShipPolicyMode,
} from '@agentmesh/shared';
import { parseRunnerTarget } from '@agentmesh/shared';
import {
  CheckCircle2,
  Clock,
  Edit3,
  ExternalLink,
  Eye,
  FileCode2,
  FileText,
  FolderKanban,
  Gauge,
  GitBranch,
  GitFork,
  GitMerge,
  GitPullRequest,
  Loader2,
  Lock,
  Monitor,
  PlayCircle,
  RefreshCw,
  Rocket,
  Save,
  Server,
  ShieldAlert,
  Tag,
  UploadCloud,
  X,
  XCircle,
} from 'lucide-react';
import type {
  DiffResultDto,
  ProjectContextSelection,
  ProjectDetailResponse,
  RetryShipInput,
  RunnerDto,
  RunnerTokenDto,
  SessionArtifactDto,
  SessionDto,
  ShipRunDto,
  ShipStatusResponse,
  StartShipInput,
} from '../api/types';
import {
  contextUsageFillRatio,
  contextUsageTone,
  formatContextTokens,
  hasContextUsage,
} from '../utils/context-usage';
import { parseUnifiedDiff } from '../utils/diff';
import { formatRelativeTime, formatUsd } from '../utils/format';
import {
  buildRunnerTargetOptions,
  getRunnerTargetWarnings,
  isRunnerTargetOnline,
  runnerDisplayName,
  runnerTargetWarningToneClasses,
} from '../utils/runner-target';
import { computeShipStepState, isActiveShipRunStatus, type ShipStepKey } from '../utils/ship';
import { ImageLightbox } from './AttachmentImage';
import {
  ContextBreakdownBar,
  ContextBreakdownList,
  getContextBreakdownDisplay,
} from './ContextBreakdown';
import { MarkdownContent } from './MarkdownContent';
import { ShipPipelineJobs } from './ShipPipelineJobs';

export function isScreenshotArtifact(artifact: Pick<SessionArtifactDto, 'kind' | 'content'>): boolean {
  return artifact.kind === 'screenshot' || artifact.content.startsWith('data:image/');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export type DrawerTab = 'spec' | 'changes' | 'ship' | 'context';

export interface SideDrawerProps {
  open: boolean;
  onClose: () => void;
  activeTab: DrawerTab;
  onChangeTab: (tab: DrawerTab) => void;
  session: SessionDto | null;
  projectDetail?: ProjectDetailResponse | null;
  onUpdateProjectContextSelection?: (selection: ProjectContextSelection) => Promise<void>;
  onToggleComputerUse?: (enabled: boolean) => Promise<void>;
  onCloseBrowser?: () => Promise<void>;
  runners?: RunnerDto[];
  runnerTokens?: RunnerTokenDto[];
  onChangePreferredRunner?: (target: string | null) => Promise<void>;
  contextUsage?: SessionContextUsage | null;
  onPromoteArtifactToProject?: (artifactName: string) => Promise<void>;
  artifacts: SessionArtifactDto[];
  onSaveArtifact: (name: string, kind: SessionArtifactDto['kind'], content: string) => Promise<void>;
  onExecuteAutopilot: (options: {
    tier?: RoutingTier;
    routingOverride?: string | null;
    shipMode: ShipPolicyMode;
  }) => Promise<void>;
  diff: DiffResultDto | null;
  diffLoading: boolean;
  diffError: string | null;
  onRefreshDiff: () => Promise<void>;
  shipStatus: ShipStatusResponse | null;
  shipLoading: boolean;
  shipError: string | null;
  onRefreshShip: () => Promise<void>;
  onStartShip: (input: StartShipInput) => Promise<void>;
  onCancelShip: () => Promise<void>;
  onRetryShip?: (input?: RetryShipInput) => Promise<void>;
  onSkipPrReview?: () => Promise<void>;
  onSelectSession?: (sessionId: string) => void;
  onStartFollowUpPatch?: () => Promise<void>;
  onForkSession?: () => Promise<void>;
}

const AUTOPILOT_TIERS: Array<{ value: string; label: string }> = [
  { value: 'auto', label: 'Auto (Mode)' },
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
];

function contextUsageToneClasses(tone: 'ok' | 'warn' | 'danger' | null): {
  text: string;
  track: string;
  fill: string;
} {
  switch (tone) {
    case 'ok':
      return { text: 'text-emerald-700 dark:text-emerald-400', track: 'bg-emerald-500/20', fill: 'bg-emerald-400' };
    case 'warn':
      return { text: 'text-amber-800 dark:text-amber-300', track: 'bg-amber-500/20', fill: 'bg-amber-400' };
    case 'danger':
      return { text: 'text-rose-700 dark:text-rose-300', track: 'bg-rose-500/20', fill: 'bg-rose-400' };
    default:
      return {
        text: 'text-indigo-700 dark:text-indigo-400',
        track: 'bg-[var(--bg-subtle)]',
        fill: 'bg-indigo-400',
      };
  }
}

export function SideDrawer({
  open,
  onClose,
  activeTab,
  onChangeTab,
  session,
  projectDetail = null,
  onUpdateProjectContextSelection,
  onToggleComputerUse,
  onCloseBrowser,
  runners = [],
  runnerTokens = [],
  onChangePreferredRunner,
  contextUsage = null,
  onPromoteArtifactToProject,
  artifacts,
  onSaveArtifact,
  onExecuteAutopilot,
  diff,
  diffLoading,
  diffError,
  onRefreshDiff,
  shipStatus,
  shipLoading,
  shipError,
  onRefreshShip,
  onStartShip,
  onCancelShip,
  onRetryShip,
  onSkipPrReview,
  onSelectSession,
  onStartFollowUpPatch,
  onForkSession,
}: SideDrawerProps) {
  // Live per-file staging cap from system settings; fall back to 25 MiB for older servers.
  const maxStagingBytes = projectDetail?.maxAttachmentBytes ?? 26_214_400;

  // Spec tab state
  const [selectedArtifactName, setSelectedArtifactName] = useState<string>('spec.md');
  const [editingArtifact, setEditingArtifact] = useState(false);
  const [draftContent, setDraftContent] = useState('');
  const [savingArtifact, setSavingArtifact] = useState(false);
  const [promotingArtifact, setPromotingArtifact] = useState(false);
  const [promotedNotice, setPromotedNotice] = useState<string | null>(null);
  const [autopilotTier, setAutopilotTier] = useState<string>('auto');
  const [autopilotShipMode, setAutopilotShipMode] = useState<ShipPolicyMode>('pr_only');
  const [launchingAutopilot, setLaunchingAutopilot] = useState(false);
  const [savingContextSelection, setSavingContextSelection] = useState(false);
  const [savingComputerUse, setSavingComputerUse] = useState(false);
  const [savingRunner, setSavingRunner] = useState(false);
  const [closingBrowser, setClosingBrowser] = useState(false);
  const [browserCloseNotice, setBrowserCloseNotice] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; filename: string } | null>(
    null,
  );

  // Changes tab state
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [wrapDiffLines, setWrapDiffLines] = useState(false);

  // Ship tab state
  const [shipMode, setShipMode] = useState<ShipPolicyMode>('pr_only');
  const [releaseBump, setReleaseBump] = useState<ReleaseBump>('patch');
  const [releaseTagStrategy, setReleaseTagStrategy] = useState<'reuse' | 'bump'>(() =>
    shipStatus?.shipRun?.pipelineDetails?.releaseTagStrategy === 'bump' ? 'bump' : 'reuse',
  );
  const [enablePrReviewOnStart, setEnablePrReviewOnStart] = useState<boolean>(true);
  const [prTitle, setPrTitle] = useState('');
  const [startingShip, setStartingShip] = useState(false);
  const [cancellingShip, setCancellingShip] = useState(false);
  const [retryingShip, setRetryingShip] = useState(false);
  const [skippingReview, setSkippingReview] = useState(false);
  const [startingPatch, setStartingPatch] = useState(false);
  const [forkingSession, setForkingSession] = useState(false);

  const activeArtifact =
    artifacts.find((a) => a.name === selectedArtifactName) ??
    artifacts.find((a) => a.name === 'spec.md') ??
    artifacts.find((a) => a.name === 'plan.md') ??
    artifacts[0] ??
    null;

  useEffect(() => {
    if (activeArtifact && !editingArtifact) {
      setSelectedArtifactName(activeArtifact.name);
      setDraftContent(activeArtifact.content);
    }
  }, [activeArtifact, editingArtifact]);

  useEffect(() => {
    if (session?.shipPolicy?.mode) {
      setAutopilotShipMode(session.shipPolicy.mode);
      setShipMode(session.shipPolicy.mode);
    }
    if (session?.shipPolicy?.releaseBump) {
      setReleaseBump(session.shipPolicy.releaseBump);
    }
    setEnablePrReviewOnStart(session?.shipPolicy?.enablePrReview ?? true);
  }, [
    session?.id,
    session?.shipPolicy?.mode,
    session?.shipPolicy?.releaseBump,
    session?.shipPolicy?.enablePrReview,
  ]);

  // Runner targeting (context tab): options, live reachability, and warnings.
  const sessionPreferredRunner = session?.preferredRunner ?? null;
  const runnerOptions = buildRunnerTargetOptions({
    runners,
    runnerTokens,
    currentTarget: sessionPreferredRunner,
  });
  const runnerOnline = isRunnerTargetOnline(sessionPreferredRunner, runners);
  const runnerWarnings = onChangePreferredRunner
    ? getRunnerTargetWarnings({
        target: sessionPreferredRunner,
        runners,
        effectiveRequiredLabels: [
          ...(projectDetail?.project.requiredLabels ?? []),
          ...(session?.requiredLabels ?? []),
        ],
        computerUse: Boolean(session?.computerUse),
        lastRunnerId: session?.lastRunnerId,
      })
    : [];
  const lastRunner = session?.lastRunnerId
    ? runners.find((r) => r.runnerId === session.lastRunnerId)
    : undefined;
  const parsedRunnerTarget = parseRunnerTarget(sessionPreferredRunner);
  const runnerBadge =
    parsedRunnerTarget.kind === 'auto'
      ? {
          label: 'Auto',
          cls: 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)]',
        }
      : parsedRunnerTarget.kind === 'role'
        ? runnerOnline
          ? {
              label: 'Pooled · online',
              cls: 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
            }
          : {
              label: 'Pooled · offline',
              cls: 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300',
            }
        : runnerOnline
          ? {
              label: 'Online',
              cls: 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
            }
          : {
              label: 'Offline',
              cls: 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300',
            };

  const persistRunnerTarget = async (value: string) => {
    if (!onChangePreferredRunner) return;
    setSavingRunner(true);
    try {
      // `''` is Auto → explicit `null`, which overrides any project default.
      await onChangePreferredRunner(value || null);
    } finally {
      setSavingRunner(false);
    }
  };

  const activeRun = shipStatus?.shipRun ?? null;
  // Effective retry limits: server-resolved values (global settings + session
  // overrides) win, falling back to the session policy and code defaults.
  const effectiveMaxCiFix =
    shipStatus?.effectivePolicy?.maxCiFixAttempts ??
    session?.shipPolicy?.maxCiFixAttempts ??
    3;
  const effectiveMaxReviewFix =
    shipStatus?.effectivePolicy?.maxReviewFixAttempts ??
    session?.shipPolicy?.maxReviewFixAttempts ??
    2;
  const isShipActive = activeRun !== null && isActiveShipRunStatus(activeRun.status);
  const isMergedOnCurrentBranch =
    Boolean(activeRun?.mergedAt) &&
    Boolean(session?.branchName) &&
    session?.branchName === activeRun?.branchName;
  const failedReleaseTag =
    activeRun?.status === 'failed'
      ? activeRun.pipelineDetails?.releaseRecoveryTag ?? activeRun.releaseTag ?? null
      : null;

  useEffect(() => {
    const persistedStrategy = activeRun?.pipelineDetails?.releaseTagStrategy;
    if (persistedStrategy === 'reuse' || persistedStrategy === 'bump') {
      setReleaseTagStrategy(persistedStrategy);
    } else {
      setReleaseTagStrategy('reuse');
    }
  }, [session?.id, activeRun?.id, activeRun?.pipelineDetails?.releaseTagStrategy]);

  if (!open || !session) return null;

  const parsedDiffFiles = parseUnifiedDiff(diff?.patch ?? '');
  const displayedDiffFiles = selectedDiffFile
    ? parsedDiffFiles.filter((f) => f.path === selectedDiffFile)
    : parsedDiffFiles;

  const handleSaveArtifact = async () => {
    const name = activeArtifact?.name ?? selectedArtifactName;
    const kind: SessionArtifactDto['kind'] =
      name === 'plan.md' ? 'plan' : name === 'spec.md' ? 'spec' : activeArtifact?.kind ?? 'custom';
    setSavingArtifact(true);
    try {
      await onSaveArtifact(name, kind, draftContent);
      setEditingArtifact(false);
    } finally {
      setSavingArtifact(false);
    }
  };

  const handleLaunchAutopilot = async () => {
    setLaunchingAutopilot(true);
    try {
      await onExecuteAutopilot({
        tier: autopilotTier === 'auto' ? undefined : (autopilotTier as RoutingTier),
        routingOverride: autopilotTier === 'auto' ? null : autopilotTier,
        shipMode: autopilotShipMode,
      });
    } finally {
      setLaunchingAutopilot(false);
    }
  };

  const handleStartShip = async () => {
    setStartingShip(true);
    try {
      await onStartShip({
        mode: shipMode,
        releaseBump: shipMode === 'merge_and_release' ? releaseBump : undefined,
        ...(shipMode === 'merge_and_release' && failedReleaseTag
          ? {
              releaseTagStrategy,
              ...(releaseTagStrategy === 'reuse' ? { releaseVersion: failedReleaseTag } : {}),
            }
          : {}),
        enablePrReview: enablePrReviewOnStart,
        title: prTitle.trim() || undefined,
      });
      setPrTitle('');
    } finally {
      setStartingShip(false);
    }
  };

  const drawerBody = (
    <div className="flex h-full flex-col bg-[var(--bg-surface)]">
      {/* Tabs Header */}
      <div className="safe-top border-b border-[var(--border-subtle)]">
        <div className="flex items-center justify-between gap-2 px-3 py-2.5">
          <div className="no-scrollbar inline-flex min-w-0 items-center overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
            {[
              { id: 'ship' as const, label: 'Ship', icon: Rocket },
              { id: 'spec' as const, label: 'Artifacts', icon: FileText },
              { id: 'changes' as const, label: 'Changes', icon: FileCode2 },
              { id: 'context' as const, label: 'Context', icon: FolderKanban },
            ].map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => onChangeTab(tab.id)}
                  className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                    active
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] sm:h-8 sm:w-8"
            aria-label="Close inspector panel"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {/* Tab Content */}
      <div className="safe-bottom flex-1 overflow-y-auto p-3.5">
        {/* ================= SPEC / PLAN TAB ================= */}
        {activeTab === 'spec' && (
          <div className="space-y-4">
            {/* Approve & Execute Plan Action Card */}
            <div className="rounded-2xl border border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 p-3.5">
              <div className="flex items-center gap-2 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                <Rocket className="h-4 w-4" />
                <span>Approve &amp; Execute Plan</span>
              </div>
              <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                Exit read-only Plan mode and hand off living{' '}
                <code className="font-mono">spec.md</code> /{' '}
                <code className="font-mono">plan.md</code> to implementation.
              </p>

              <div className="mt-3 grid grid-cols-2 gap-2">
                <label className="block">
                  <span className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Execution Tier
                  </span>
                  <select
                    value={autopilotTier}
                    onChange={(e) => setAutopilotTier(e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  >
                    {AUTOPILOT_TIERS.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block">
                  <span className="mb-1 block text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                    Ship Policy
                  </span>
                  <select
                    value={autopilotShipMode}
                    onChange={(e) => setAutopilotShipMode(e.target.value as ShipPolicyMode)}
                    className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                  >
                    <option value="pr_only">PR Only</option>
                    <option value="auto_merge">Auto-Merge on Green</option>
                    <option value="merge_and_release">Merge + Release</option>
                  </select>
                </label>
              </div>

              <button
                type="button"
                disabled={launchingAutopilot}
                onClick={() => void handleLaunchAutopilot()}
                className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
              >
                {launchingAutopilot ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Rocket className="h-3.5 w-3.5" />
                )}
                <span>Start Plan Execution</span>
              </button>
            </div>

            {/* Artifact Selector & Edit Toggle */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap gap-1">
                {['spec.md', 'plan.md', ...artifacts.map((a) => a.name).filter((n) => n !== 'spec.md' && n !== 'plan.md')].map(
                  (name) => {
                    const found = artifacts.find((a) => a.name === name);
                    const exists = Boolean(found);
                    const isShot = found ? isScreenshotArtifact(found) : false;
                    const active = selectedArtifactName === name;
                    return (
                      <button
                        key={name}
                        type="button"
                        onClick={() => {
                          setSelectedArtifactName(name);
                          setDraftContent(found?.content ?? '');
                          setEditingArtifact(!found);
                        }}
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 font-mono text-[11px] transition ${
                          active
                            ? 'bg-indigo-500/20 font-semibold text-indigo-700 dark:text-indigo-400'
                            : exists
                              ? 'bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                              : 'border border-dashed border-[var(--border-strong)] text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        {isShot && <Eye className="h-3 w-3 shrink-0" />}
                        <span>{exists ? name : `+ ${name}`}</span>
                      </button>
                    );
                  },
                )}
              </div>

              <div className="flex items-center gap-1">
                {activeArtifact && isScreenshotArtifact(activeArtifact) ? null : editingArtifact ? (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        setDraftContent(activeArtifact?.content ?? '');
                        setEditingArtifact(false);
                      }}
                      className="rounded-lg px-2 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={savingArtifact}
                      onClick={() => void handleSaveArtifact()}
                      className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                    >
                      {savingArtifact ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Save className="h-3 w-3" />
                      )}
                      Save
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setDraftContent(activeArtifact?.content ?? '');
                      setEditingArtifact(true);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    <Edit3 className="h-3 w-3" />
                    Edit
                  </button>
                )}
              </div>
            </div>

            {editingArtifact ? (
              <textarea
                value={draftContent}
                onChange={(e) => setDraftContent(e.target.value)}
                rows={18}
                placeholder={`# ${selectedArtifactName}\n\nWrite requirements, acceptance criteria, or implementation steps…`}
                className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-3 font-mono text-base leading-relaxed text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none sm:text-xs"
              />
            ) : activeArtifact ? (
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3.5">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-[var(--text-muted)]">
                  <span className="inline-flex items-center gap-1">
                    <Eye className="h-3 w-3" />
                    v{activeArtifact.version}
                  </span>
                  <div className="flex items-center gap-2">
                    {session.projectId && onPromoteArtifactToProject && !isScreenshotArtifact(activeArtifact) && (
                      <button
                        type="button"
                        disabled={promotingArtifact}
                        onClick={async () => {
                          setPromotingArtifact(true);
                          setPromotedNotice(null);
                          try {
                            await onPromoteArtifactToProject(activeArtifact.name);
                            setPromotedNotice(`Promoted ${activeArtifact.name} to project`);
                          } finally {
                            setPromotingArtifact(false);
                          }
                        }}
                        className="inline-flex items-center gap-1 rounded-lg border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 px-2 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-400 hover:bg-indigo-500/20 disabled:opacity-50"
                      >
                        <UploadCloud className="h-3 w-3" />
                        {promotingArtifact ? 'Promoting…' : 'Promote to Project'}
                      </button>
                    )}
                    <span>Updated {formatRelativeTime(activeArtifact.updatedAt)}</span>
                  </div>
                </div>
                {promotedNotice && (
                  <div className="mb-2 rounded-lg border border-emerald-600/35 dark:border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] text-emerald-700 dark:text-emerald-400">
                    {promotedNotice}
                  </div>
                )}
                {isScreenshotArtifact(activeArtifact) ? (
                  <div className="space-y-2">
                    <button
                      type="button"
                      onClick={() =>
                        setLightboxImage({
                          src: activeArtifact.content,
                          filename: activeArtifact.name,
                        })
                      }
                      className="block w-full overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] transition hover:border-indigo-500/60"
                    >
                      <img
                        src={activeArtifact.content}
                        alt={activeArtifact.name}
                        className="max-h-72 w-full object-contain"
                      />
                    </button>
                    <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                      <span className="truncate font-mono">{activeArtifact.name}</span>
                      <a
                        href={activeArtifact.content}
                        download={activeArtifact.name.replace(/^.*\//, '') || 'screenshot.png'}
                        className="text-indigo-700 dark:text-indigo-400 hover:underline"
                      >
                        Download
                      </a>
                    </div>
                  </div>
                ) : (
                  <MarkdownContent content={activeArtifact.content} />
                )}
              </div>
            ) : (
              <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
                No <code className="font-mono">{selectedArtifactName}</code> artifact yet. Run{' '}
                <code className="font-mono text-indigo-700 dark:text-indigo-400">/grill-me</code> or click{' '}
                <strong>Edit</strong> to draft one.
              </div>
            )}
          </div>
        )}

        {/* ================= CHANGES TAB ================= */}
        {activeTab === 'changes' && !session.repoId && (
          <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
            This session is running in an isolated scratch workspace without a linked git repository, so git diffs are unavailable.
          </div>
        )}

        {activeTab === 'changes' && session.repoId && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                <GitBranch className="h-3.5 w-3.5 shrink-0 text-indigo-700 dark:text-indigo-400" />
                <span className="truncate font-mono">
                  {diff?.branchName ?? session.branchName ?? 'worktree'}
                </span>
                {diff?.baseBranch && (
                  <span className="shrink-0 text-[var(--text-muted)]">→ {diff.baseBranch}</span>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setWrapDiffLines((prev) => !prev)}
                  aria-pressed={wrapDiffLines}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs font-medium transition ${
                    wrapDiffLines
                      ? 'border-indigo-500/50 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                  title="Toggle diff line wrapping"
                >
                  Wrap
                </button>
                <button
                  type="button"
                  disabled={diffLoading}
                  onClick={() => void onRefreshDiff()}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${diffLoading ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
              </div>
            </div>

            {diffError && (
              <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-400">
                {diffError}
              </div>
            )}

            {diff && diff.files.length > 0 && (
              <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-2">
                <div className="mb-1.5 flex items-center justify-between px-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  <span>Changed Files ({diff.files.length})</span>
                  {selectedDiffFile && (
                    <button
                      type="button"
                      onClick={() => setSelectedDiffFile(null)}
                      className="text-indigo-700 dark:text-indigo-400 hover:underline"
                    >
                      Show all
                    </button>
                  )}
                </div>
                <div className="max-h-40 space-y-0.5 overflow-y-auto">
                  {diff.files.map((file) => {
                    const selected = selectedDiffFile === file.path;
                    const badge =
                      file.status === 'added' || file.status === 'untracked'
                        ? { text: 'A', cls: 'text-emerald-700 dark:text-emerald-400' }
                        : file.status === 'deleted'
                          ? { text: 'D', cls: 'text-rose-700 dark:text-rose-400' }
                          : file.status === 'renamed'
                            ? { text: 'R', cls: 'text-sky-700 dark:text-sky-400' }
                            : { text: 'M', cls: 'text-amber-800 dark:text-amber-400' };
                    return (
                      <button
                        key={file.path}
                        type="button"
                        onClick={() =>
                          setSelectedDiffFile(selected ? null : file.path)
                        }
                        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left font-mono text-[11px] transition ${
                          selected
                            ? 'bg-indigo-500/20 text-indigo-700 dark:text-indigo-300'
                            : 'hover:bg-[var(--bg-subtle)]'
                        }`}
                      >
                        <span className={`w-3 font-bold ${badge.cls}`}>{badge.text}</span>
                        <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]">
                          {file.path}
                        </span>
                        <span className="shrink-0 text-[10px] text-emerald-700 dark:text-emerald-400">
                          +{file.additions}
                        </span>
                        <span className="shrink-0 text-[10px] text-rose-700 dark:text-rose-400">
                          -{file.deletions}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {displayedDiffFiles.length > 0 ? (
              <div className="space-y-3">
                {displayedDiffFiles.map((file) => (
                  <div
                    key={file.path}
                    className="overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--code-bg)]"
                  >
                    <div className="flex items-center justify-between border-b border-white/10 bg-white/[0.03] px-3 py-1.5 font-mono text-[11px] text-zinc-200">
                      <span className="truncate">{file.path}</span>
                      <span className="ml-2 shrink-0 text-[10px]">
                        <span className="text-emerald-400">+{file.additions}</span>{' '}
                        <span className="text-rose-400">-{file.deletions}</span>
                      </span>
                    </div>
                    <div className="max-h-96 overflow-auto font-mono text-[11px] leading-5">
                      {file.lines.map((line, idx) => (
                        <div
                          key={idx}
                          className={`flex px-2 ${
                            wrapDiffLines ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'
                          } ${
                            line.type === 'add'
                              ? 'bg-emerald-500/15 text-emerald-200'
                              : line.type === 'del'
                                ? 'bg-rose-500/15 text-rose-200'
                                : line.type === 'hunk'
                                  ? 'bg-indigo-500/15 text-indigo-300'
                                  : line.type === 'meta'
                                    ? 'text-zinc-500'
                                    : 'text-zinc-300'
                          }`}
                        >
                          <span className="mr-1.5 w-6 shrink-0 select-none text-right text-[10px] text-zinc-500 sm:mr-2 sm:w-7">
                            {line.oldLine ?? ''}
                          </span>
                          <span className="mr-1.5 w-6 shrink-0 select-none text-right text-[10px] text-zinc-500 sm:mr-2 sm:w-7">
                            {line.newLine ?? ''}
                          </span>
                          <span className={wrapDiffLines ? 'min-w-0 flex-1' : undefined}>
                            {line.content}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              !diffLoading &&
              !diffError && (
                <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
                  No uncommitted or branch changes detected yet.
                </div>
              )
            )}
          </div>
        )}

        {/* ================= SHIP TAB ================= */}
        {activeTab === 'ship' && !session.repoId && (
          <div className="rounded-2xl border border-dashed border-[var(--border-subtle)] p-6 text-center text-xs text-[var(--text-muted)]">
            Shipping PRs and releases requires a session linked to a git repository.
          </div>
        )}

        {activeTab === 'ship' && session.repoId && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="text-xs font-semibold text-[var(--text-primary)]">
                Autonomous Ship Loop
              </div>
              <button
                type="button"
                disabled={shipLoading}
                onClick={() => void onRefreshShip()}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className={`h-3 w-3 ${shipLoading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>

            {shipError && (
              <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-400">
                {shipError}
              </div>
            )}

            {/* Active Ship Run Stepper */}
            {activeRun && (
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 p-3.5">
                <div className="mb-3 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-indigo-500/15 px-2.5 py-0.5 text-[11px] font-semibold uppercase tracking-wider text-indigo-700 dark:text-indigo-400">
                    {activeRun.status.replace(/_/g, ' ')}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {isShipActive &&
                      (activeRun.status === 'pr_reviewing' ||
                        activeRun.status === 'pr_review_fixing') &&
                      onSkipPrReview && (
                        <button
                          type="button"
                          disabled={skippingReview}
                          onClick={async () => {
                            setSkippingReview(true);
                            try {
                              await onSkipPrReview();
                            } finally {
                              setSkippingReview(false);
                            }
                          }}
                          className="rounded-lg border border-amber-600/40 dark:border-amber-500/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-800 dark:text-amber-300 hover:bg-amber-500/20 disabled:opacity-50"
                        >
                          {skippingReview
                            ? 'Skipping…'
                            : shipMode === 'pr_only'
                              ? 'Skip Review & Finish'
                              : 'Skip Review & Merge'}
                        </button>
                      )}
                    {isShipActive && (
                      <button
                        type="button"
                        disabled={cancellingShip}
                        onClick={async () => {
                          setCancellingShip(true);
                          try {
                            await onCancelShip();
                          } finally {
                            setCancellingShip(false);
                          }
                        }}
                        className="rounded-lg border border-rose-600/40 dark:border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-400 hover:bg-rose-500/20 disabled:opacity-50"
                      >
                        {cancellingShip ? 'Cancelling…' : 'Cancel Ship'}
                      </button>
                    )}
                  </div>
                </div>

                <ol className="space-y-2.5">
                  {(() => {
                    const prChecks = activeRun.pipelineDetails?.prChecks ?? [];
                    const reviewVerdict = activeRun.pipelineDetails?.reviewVerdict ?? null;
                    const reviewCommentUrl =
                      activeRun.pipelineDetails?.reviewCommentUrl ?? null;
                    const reviewSessionId =
                      activeRun.reviewSessionId ??
                      activeRun.pipelineDetails?.reviewSessionId ??
                      null;
                    const reviewFixAttempts = activeRun.reviewFixAttempts ?? 0;
                    const reviewSkipped = Boolean(activeRun.pipelineDetails?.skipPrReview);
                    const reviewStepDetail =
                      reviewSkipped && !reviewVerdict
                        ? 'Skipped by user'
                        : activeRun.status === 'pr_reviewing'
                          ? 'Reviewer session analyzing the PR diff…'
                          : activeRun.status === 'pr_review_fixing'
                            ? `Fixing review findings (attempt ${reviewFixAttempts}/${effectiveMaxReviewFix})…`
                            : reviewVerdict === 'approve'
                              ? 'Approved by automated reviewer'
                              : reviewVerdict === 'request_changes'
                                ? 'Changes requested by automated reviewer'
                                : reviewVerdict === 'comment'
                                  ? 'Reviewer left non-blocking comments'
                                  : 'Pending CI';
                    const releaseWorkflowStatus =
                      activeRun.pipelineDetails?.releaseWorkflowStatus ?? 'none';
                    const releaseWorkflowRuns =
                      activeRun.pipelineDetails?.releaseWorkflowRuns ?? [];
                    const showReleasePipelineStep = Boolean(
                      activeRun.status === 'releasing' ||
                        activeRun.releaseTag ||
                        shipMode === 'merge_and_release' ||
                        releaseWorkflowRuns.length > 0,
                    );

                    const releasePipelineSummary =
                      releaseWorkflowStatus === 'waiting_for_release'
                        ? 'Waiting for release'
                        : releaseWorkflowStatus === 'discovering'
                        ? 'Discovering tag-triggered workflows…'
                        : releaseWorkflowStatus === 'running'
                          ? `Running ${releaseWorkflowRuns.length || 1} release workflow${releaseWorkflowRuns.length === 1 ? '' : 's'}…`
                          : releaseWorkflowStatus === 'passing'
                            ? 'Release pipeline passed'
                            : releaseWorkflowStatus === 'failing'
                              ? 'Release pipeline failed'
                              : activeRun.status === 'completed' && activeRun.releaseTag
                                ? 'No CI release workflow (tag-only)'
                                : 'Pending merge & tag';

                    const releasedDetail =
                      activeRun.status === 'releasing' ? (
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          <span>Waiting for release pipeline…</span>
                          {activeRun.releaseTag && (
                            <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-indigo-700 dark:text-indigo-300">
                              {activeRun.releaseTag}
                            </span>
                          )}
                        </span>
                      ) : activeRun.status === 'completed' && activeRun.releaseTag ? (
                        activeRun.releaseUrl ? (
                          <a
                            href={activeRun.releaseUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 hover:underline"
                          >
                            {activeRun.releaseTag}
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        ) : (
                          <span className="font-mono text-emerald-700 dark:text-emerald-400">
                            Tag {activeRun.releaseTag}
                          </span>
                        )
                      ) : activeRun.status === 'failed' && activeRun.releaseTag ? (
                        <span className="text-rose-700 dark:text-rose-400">
                          Release failed ({activeRun.releaseTag})
                        </span>
                      ) : (
                        'Optional tag/release'
                      );

                    const steps: Array<{
                      key: ShipStepKey;
                      label: string;
                      icon: typeof GitPullRequest;
                      detail: React.ReactNode;
                      extra?: React.ReactNode;
                    }> = [
                      {
                        key: 'pr',
                        label: 'PR Opened',
                        icon: GitPullRequest,
                        detail: activeRun.prNumber ? (
                          activeRun.prUrl ? (
                            <a
                              href={activeRun.prUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex items-center gap-1 text-indigo-700 dark:text-indigo-400 hover:underline"
                            >
                              PR #{activeRun.prNumber}
                              <ExternalLink className="h-3 w-3" />
                            </a>
                          ) : (
                            `PR #${activeRun.prNumber}`
                          )
                        ) : (
                          activeRun.branchName
                        ),
                      },
                      {
                        key: 'ci',
                        label: 'PR CI Checks',
                        icon: Clock,
                        detail: `Status: ${activeRun.ciStatus}${
                          activeRun.ciFixAttempts > 0
                            ? ` · Auto-fix attempts: ${activeRun.ciFixAttempts}/${effectiveMaxCiFix}`
                            : ''
                        }`,
                        extra:
                          prChecks.length > 0 ? (
                            <ShipPipelineJobs jobs={prChecks} />
                          ) : null,
                      },
                      {
                        key: 'review',
                        label: 'PR Review',
                        icon: Eye,
                        detail: (
                          <span className="inline-flex flex-wrap items-center gap-1.5">
                            <span>{reviewStepDetail}</span>
                            {reviewCommentUrl && (
                              <a
                                href={reviewCommentUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-indigo-700 dark:text-indigo-400 hover:underline"
                              >
                                View review on GitHub
                                <ExternalLink className="h-3 w-3" />
                              </a>
                            )}
                          </span>
                        ),
                        extra: reviewSessionId ? (
                          <div className="mt-1">
                            {onSelectSession ? (
                              <button
                                type="button"
                                onClick={() => onSelectSession(reviewSessionId)}
                                className="inline-flex items-center gap-1 rounded-md border border-indigo-500/35 bg-indigo-500/10 px-2 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300 transition hover:bg-indigo-500/20"
                                title={reviewSessionId}
                              >
                                <Eye className="h-3 w-3 shrink-0" />
                                <span>{`View review session (${reviewSessionId.slice(0, 8)})`}</span>
                              </button>
                            ) : (
                              <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                {`review session: ${reviewSessionId}`}
                              </span>
                            )}
                          </div>
                        ) : null,
                      },
                      {
                        key: 'merged',
                        label: 'Merged',
                        icon: GitMerge,
                        detail: activeRun.mergedAt
                          ? `Merged ${formatRelativeTime(activeRun.mergedAt)}`
                          : 'Pending green CI',
                      },
                      ...(showReleasePipelineStep
                        ? [
                            {
                              key: 'release_pipeline' as const,
                              label: 'Release Pipeline',
                              icon: PlayCircle,
                              detail: (
                                <span className="inline-flex flex-wrap items-center gap-1.5">
                                  {activeRun.releaseTag && (
                                    <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-indigo-700 dark:text-indigo-300">
                                      {activeRun.releaseTag}
                                    </span>
                                  )}
                                  <span>{releasePipelineSummary}</span>
                                </span>
                              ),
                              extra:
                                releaseWorkflowRuns.length > 0 ? (
                                  <div className="mt-2 space-y-2">
                                    {releaseWorkflowRuns.map((wfRun) => (
                                      <div key={wfRun.id} className="space-y-1">
                                        <div className="flex items-center justify-between gap-2 text-[10px]">
                                          <span className="truncate font-medium text-[var(--text-secondary)]">
                                            {wfRun.name}
                                          </span>
                                          <div className="flex items-center gap-1.5">
                                            <span className="capitalize text-[var(--text-muted)]">
                                              {wfRun.conclusion ?? wfRun.status.replace(/_/g, ' ')}
                                            </span>
                                            {wfRun.htmlUrl && (
                                              <a
                                                href={wfRun.htmlUrl}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                aria-label={`View ${wfRun.name} workflow on GitHub`}
                                                className="text-indigo-700 dark:text-indigo-400 hover:underline"
                                              >
                                                <ExternalLink className="h-3 w-3" />
                                              </a>
                                            )}
                                          </div>
                                        </div>
                                        <ShipPipelineJobs jobs={wfRun.jobs ?? []} />
                                      </div>
                                    ))}
                                  </div>
                                ) : null,
                            },
                          ]
                        : []),
                      {
                        key: 'released',
                        label: 'Released',
                        icon: Tag,
                        detail: releasedDetail,
                      },
                    ];

                    return steps.map((step) => {
                      const state = computeShipStepState(activeRun, step.key);
                      const StepIcon = step.icon;
                      return (
                        <li key={step.key} className="flex items-start gap-2.5">
                          <div className="mt-0.5">
                            {state === 'done' ? (
                              <CheckCircle2 className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
                            ) : state === 'active' ? (
                              <Loader2 className="h-4 w-4 animate-spin text-indigo-700 dark:text-indigo-400" />
                            ) : state === 'failed' ? (
                              <XCircle className="h-4 w-4 text-rose-700 dark:text-rose-400" />
                            ) : (
                              <StepIcon className="h-4 w-4 text-[var(--text-muted)]" />
                            )}
                          </div>
                          <div className="min-w-0 flex-1 text-xs">
                            <div className="font-medium text-[var(--text-primary)]">
                              {step.label}
                            </div>
                            <div className="text-[11px] text-[var(--text-secondary)]">
                              {step.detail}
                            </div>
                            {step.extra}
                          </div>
                        </li>
                      );
                    });
                  })()}
                </ol>

                {(activeRun.lastError || activeRun.error) && (
                  <div className="mt-3 rounded-xl border border-rose-600/35 dark:border-rose-500/30 bg-rose-500/10 p-2.5 text-[11px] text-rose-700 dark:text-rose-400">
                    {activeRun.lastError ?? activeRun.error}
                  </div>
                )}

                {(activeRun.status === 'failed' || activeRun.status === 'cancelled') &&
                  onRetryShip &&
                  (() => {
                    const isReleaseFailure =
                      Boolean(activeRun.releaseTag) ||
                      (Boolean(activeRun.mergedAt) &&
                        (session.shipPolicy?.mode ?? shipMode) === 'merge_and_release');

                    if (isReleaseFailure) {
                      const recoveryTag =
                        activeRun.releaseTag ??
                        activeRun.pipelineDetails?.releaseRecoveryTag ??
                        null;
                      return (
                        <div className="mt-3 space-y-2">
                          <div className="grid grid-cols-2 gap-2">
                            <button
                              type="button"
                              disabled={retryingShip || skippingReview || !activeRun.releaseTag}
                              onClick={async () => {
                                setRetryingShip(true);
                                try {
                                  await onRetryShip({ action: 'rerun_release_jobs' });
                                } finally {
                                  setRetryingShip(false);
                                }
                              }}
                              className="flex items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-2.5 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
                            >
                              {retryingShip ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <RefreshCw className="h-3.5 w-3.5" />
                              )}
                              <span>Re-run Failed Jobs</span>
                            </button>
                            <button
                              type="button"
                              disabled={retryingShip || skippingReview}
                              onClick={async () => {
                                setRetryingShip(true);
                                try {
                                  await onRetryShip({
                                    action: 'fix_release',
                                    ...(recoveryTag ? { releaseTagStrategy } : {}),
                                  });
                                } finally {
                                  setRetryingShip(false);
                                }
                              }}
                              className="flex items-center justify-center gap-1.5 rounded-xl border border-indigo-500/50 bg-indigo-500/15 px-2.5 py-2 text-xs font-semibold text-indigo-700 dark:text-indigo-300 transition hover:bg-indigo-500/25 disabled:opacity-50"
                            >
                              <Rocket className="h-3.5 w-3.5" />
                              <span>Fix Release with Agent</span>
                            </button>
                          </div>

                          {recoveryTag && (
                            <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                              <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                                Tag on re-release:
                              </span>
                              <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
                                <button
                                  type="button"
                                  onClick={() => setReleaseTagStrategy('reuse')}
                                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                                    releaseTagStrategy === 'reuse'
                                      ? 'bg-indigo-600 text-white'
                                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                                  }`}
                                >
                                  Reuse {recoveryTag}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setReleaseTagStrategy('bump')}
                                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                                    releaseTagStrategy === 'bump'
                                      ? 'bg-indigo-600 text-white'
                                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                                  }`}
                                >
                                  Bump next
                                </button>
                              </div>
                            </div>
                          )}

                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button"
                              disabled={retryingShip || skippingReview}
                              onClick={async () => {
                                setRetryingShip(true);
                                try {
                                  await onRetryShip({
                                    action: 'retag_release',
                                    ...(recoveryTag ? { releaseTagStrategy } : {}),
                                  });
                                } finally {
                                  setRetryingShip(false);
                                }
                              }}
                              className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                            >
                              <Tag className="h-3 w-3" />
                              <span>Re-tag from main</span>
                            </button>
                            <button
                              type="button"
                              disabled={retryingShip || skippingReview}
                              onClick={async () => {
                                setRetryingShip(true);
                                try {
                                  await onRetryShip({ action: 'skip_release' });
                                } finally {
                                  setRetryingShip(false);
                                }
                              }}
                              className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl border border-amber-600/40 dark:border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] font-medium text-amber-800 dark:text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-50"
                            >
                              <span>Skip Release</span>
                            </button>
                          </div>
                        </div>
                      );
                    }

                    const blockedOnPrReview =
                      activeRun.pipelineDetails?.reviewVerdict === 'request_changes' &&
                      Boolean(activeRun.prNumber) &&
                      !activeRun.mergedAt &&
                      !activeRun.releaseTag;
                    const canAutoFixReview = blockedOnPrReview && effectiveMaxReviewFix > 0;
                    const skipActionLabel =
                      shipMode === 'pr_only' ? 'Skip Review & Finish' : 'Skip Review & Merge';

                    return (
                      <div className="mt-3 space-y-2">
                        <button
                          type="button"
                          disabled={retryingShip || skippingReview}
                          onClick={async () => {
                            setRetryingShip(true);
                            try {
                              await onRetryShip(
                                canAutoFixReview ? { action: 'fix_review' } : undefined,
                              );
                            } finally {
                              setRetryingShip(false);
                            }
                          }}
                          className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
                        >
                          {retryingShip ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="h-3.5 w-3.5" />
                          )}
                          <span>
                            {canAutoFixReview
                              ? 'Fix Review Issues & Continue'
                              : activeRun.ciFixAttempts > 0 && effectiveMaxCiFix > 0
                                ? `Continue / Retry Ship (+${effectiveMaxCiFix} CI ${effectiveMaxCiFix === 1 ? 'retry' : 'retries'})`
                                : 'Continue / Retry Ship'}
                          </span>
                        </button>

                        {(blockedOnPrReview ||
                          (Boolean(activeRun.prNumber) &&
                            !activeRun.mergedAt &&
                            !activeRun.pipelineDetails?.skipPrReview &&
                            (session.shipPolicy?.enablePrReview ?? true))) && (
                          <div className="flex flex-wrap gap-2">
                            {blockedOnPrReview && (
                              <button
                                type="button"
                                disabled={retryingShip || skippingReview}
                                onClick={async () => {
                                  setRetryingShip(true);
                                  try {
                                    await onRetryShip({ action: 'rerun_review' });
                                  } finally {
                                    setRetryingShip(false);
                                  }
                                }}
                                className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                              >
                                <Eye className="h-3 w-3" />
                                <span>Re-run Review</span>
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={retryingShip || skippingReview}
                              onClick={async () => {
                                setSkippingReview(true);
                                try {
                                  if (onSkipPrReview) {
                                    await onSkipPrReview();
                                  } else {
                                    await onRetryShip({
                                      action: 'skip_review',
                                      skipPrReview: true,
                                    });
                                  }
                                } finally {
                                  setSkippingReview(false);
                                }
                              }}
                              className="inline-flex flex-1 items-center justify-center gap-1 rounded-xl border border-amber-600/40 dark:border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] font-medium text-amber-800 dark:text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-50"
                            >
                              {skipActionLabel}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })()}
              </div>
            )}

            {/* Post-Merge Follow-up Actions */}
            {isMergedOnCurrentBranch && (onStartFollowUpPatch || onForkSession) && (
              <div className="rounded-2xl border border-emerald-600/35 dark:border-emerald-500/30 bg-emerald-500/10 p-3.5">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                  <GitMerge className="h-3.5 w-3.5" />
                  <span>Merged &amp; Ready for Follow-up</span>
                </div>
                <p className="mt-1 text-[11px] text-[var(--text-secondary)]">
                  Branch <code className="font-mono">{activeRun?.branchName}</code> was already
                  merged. Start a fresh patch branch from latest <code className="font-mono">main</code>{' '}
                  to make more edits and ship another PR.
                </p>
                <div className="mt-2.5 flex flex-wrap gap-2">
                  {onStartFollowUpPatch && (
                    <button
                      type="button"
                      disabled={startingPatch}
                      onClick={async () => {
                        setStartingPatch(true);
                        try {
                          await onStartFollowUpPatch();
                        } finally {
                          setStartingPatch(false);
                        }
                      }}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
                    >
                      {startingPatch ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <GitBranch className="h-3.5 w-3.5" />
                      )}
                      <span>Start Follow-up Patch</span>
                    </button>
                  )}
                  {onForkSession && (
                    <button
                      type="button"
                      disabled={forkingSession}
                      onClick={async () => {
                        setForkingSession(true);
                        try {
                          await onForkSession();
                        } finally {
                          setForkingSession(false);
                        }
                      }}
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                    >
                      {forkingSession ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <GitFork className="h-3.5 w-3.5" />
                      )}
                      <span>Fork Session</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Quick Ship Trigger Card */}
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3.5">
              <div className="mb-2.5 text-xs font-semibold text-[var(--text-primary)]">
                Trigger Ship
              </div>

              <div className="space-y-2.5">
                <div className="grid grid-cols-1 gap-1.5">
                  {[
                    { value: 'pr_only' as const, label: 'PR Only', desc: 'Push & open pull request' },
                    {
                      value: 'auto_merge' as const,
                      label: 'Auto-Merge on Green',
                      desc: 'Watch CI, auto-fix failures, squash merge',
                    },
                    {
                      value: 'merge_and_release' as const,
                      label: 'Merge + Release',
                      desc: 'Auto-merge then bump & tag a release',
                    },
                  ].map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setShipMode(opt.value)}
                      className={`rounded-xl border px-3 py-2 text-left transition ${
                        shipMode === opt.value
                          ? 'border-indigo-500/60 bg-indigo-500/15'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-surface)] hover:bg-[var(--bg-elevated)]'
                      }`}
                    >
                      <div className="text-xs font-medium text-[var(--text-primary)]">
                        {opt.label}
                      </div>
                      <div className="text-[10px] text-[var(--text-muted)]">{opt.desc}</div>
                    </button>
                  ))}
                </div>

                {shipMode === 'merge_and_release' && (
                  <div className="space-y-2">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                        Bump:
                      </span>
                      {(['patch', 'minor', 'major'] as const).map((bump) => (
                        <button
                          key={bump}
                          type="button"
                          onClick={() => setReleaseBump(bump)}
                          className={`rounded-lg px-2.5 py-1 text-[11px] font-medium capitalize ${
                            releaseBump === bump
                              ? 'bg-indigo-600 text-white'
                              : 'bg-[var(--bg-surface)] text-[var(--text-secondary)]'
                          }`}
                        >
                          {bump}
                        </button>
                      ))}
                    </div>
                    {failedReleaseTag && (
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                        <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                          Release tag:
                        </span>
                        <div className="inline-flex rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
                          <button
                            type="button"
                            onClick={() => setReleaseTagStrategy('reuse')}
                            className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                              releaseTagStrategy === 'reuse'
                                ? 'bg-indigo-600 text-white'
                                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            Reuse {failedReleaseTag}
                          </button>
                          <button
                            type="button"
                            onClick={() => setReleaseTagStrategy('bump')}
                            className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                              releaseTagStrategy === 'bump'
                                ? 'bg-indigo-600 text-white'
                                : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                            }`}
                          >
                            Bump next
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                <input
                  type="text"
                  value={prTitle}
                  onChange={(e) => setPrTitle(e.target.value)}
                  placeholder="Optional PR title override…"
                  className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-indigo-500 focus:outline-none"
                />

                <label className="flex cursor-pointer items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2 text-[11px] text-[var(--text-secondary)]">
                  <span>Run automated PR review</span>
                  <input
                    type="checkbox"
                    checked={enablePrReviewOnStart}
                    onChange={(e) => setEnablePrReviewOnStart(e.target.checked)}
                    className="h-3.5 w-3.5 accent-indigo-600"
                  />
                </label>

                <button
                  type="button"
                  disabled={startingShip || isShipActive || isMergedOnCurrentBranch}
                  onClick={() => void handleStartShip()}
                  className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
                >
                  {startingShip ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Rocket className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {isShipActive
                      ? 'Ship in progress…'
                      : isMergedOnCurrentBranch
                        ? 'Start follow-up patch first'
                        : 'Ship Branch'}
                  </span>
                </button>
              </div>
            </div>

            {/* Ship History */}
            {shipStatus && shipStatus.history.length > 0 && (
              <div>
                <div className="mb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Recent Ship Runs
                </div>
                <div className="space-y-1.5">
                  {shipStatus.history.slice(0, 5).map((run) => (
                    <div
                      key={run.id}
                      className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 text-[11px]"
                    >
                      <div>
                        <span className="font-medium capitalize text-[var(--text-primary)]">
                          {run.status.replace(/_/g, ' ')}
                        </span>
                        {run.prNumber && (
                          <span className="ml-1.5 font-mono text-[var(--text-muted)]">
                            #{run.prNumber}
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] text-[var(--text-muted)]">
                        {formatRelativeTime(run.updatedAt)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* ================= CONTEXT & SETTINGS TAB ================= */}
        {activeTab === 'context' && (
          <div className="space-y-4 text-xs">
            {/* Context Usage */}
            {hasContextUsage(contextUsage) && contextUsage && (
              <ContextUsageCard usage={contextUsage} />
            )}

            {/* Runner Targeting */}
            {onChangePreferredRunner && (
              <div
                className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3.5"
                data-testid="runner-card"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Server className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
                    <span className="font-semibold text-[var(--text-primary)]">Runner</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span
                      className={`rounded-xl border px-2 py-0.5 text-[10px] font-medium ${runnerBadge.cls}`}
                      data-testid="runner-status-badge"
                    >
                      {runnerBadge.label}
                    </span>
                    {savingRunner && (
                      <Loader2 className="h-3 w-3 animate-spin text-indigo-700 dark:text-indigo-400" />
                    )}
                  </div>
                </div>
                <select
                  value={sessionPreferredRunner ?? ''}
                  aria-label="Session runner target"
                  disabled={savingRunner}
                  onChange={(e) => void persistRunnerTarget(e.target.value)}
                  className="mt-2.5 w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none disabled:opacity-50"
                >
                  {runnerOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.hint ? `${opt.label} — ${opt.hint}` : opt.label}
                    </option>
                  ))}
                </select>
                {session?.lastRunnerId && (
                  <p className="mt-1.5 text-[11px] text-[var(--text-muted)]" data-testid="runner-last-run">
                    Last ran on:{' '}
                    <span className="font-medium text-[var(--text-secondary)]">
                      {lastRunner ? runnerDisplayName(lastRunner) : session.lastRunnerId}
                    </span>
                  </p>
                )}
                <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                  Applies on the next turn. A pinned runner is a hard pin — work waits for it
                  instead of falling back to another machine.
                </p>
                {runnerWarnings.length > 0 && (
                  <div className="mt-2 space-y-1.5">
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
            )}

            {/* Computer Use Session Opt-In */}
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Monitor className="h-4 w-4 text-amber-800 dark:text-amber-400" />
                  <span className="font-semibold text-[var(--text-primary)]">
                    Computer Use (Desktop &amp; Browser)
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(session.computerUse)}
                  aria-label="Enable Computer Use for this session"
                  disabled={savingComputerUse || !onToggleComputerUse}
                  onClick={async () => {
                    if (!onToggleComputerUse) return;
                    setSavingComputerUse(true);
                    try {
                      await onToggleComputerUse(!session.computerUse);
                    } finally {
                      setSavingComputerUse(false);
                    }
                  }}
                  className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[11px] font-medium transition ${
                    session.computerUse
                      ? 'border-amber-600/45 dark:border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300 hover:bg-amber-500/25'
                      : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  } disabled:opacity-50`}
                >
                  {savingComputerUse && <Loader2 className="h-3 w-3 animate-spin" />}
                  <span>{session.computerUse ? 'Enabled' : 'Disabled'}</span>
                </button>
              </div>
              <p className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                Injects native Windows UI Automation (<code className="font-mono">agentmesh-desktop</code>) and an isolated Playwright browser profile, and routes turns to runners labeled <code className="font-mono">computer-use</code>.
              </p>
              {session.computerUse && (
                <div className="mt-2 flex items-start gap-2 rounded-xl border border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-800 dark:text-amber-300">
                  <ShieldAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>
                    Warning: The agent can view your screen and control native desktop apps and an isolated browser window.
                  </span>
                </div>
              )}
              {session.computerUse && (
                <div className="mt-2">
                  <button
                    type="button"
                    disabled={closingBrowser || !onCloseBrowser}
                    onClick={async () => {
                      if (!onCloseBrowser) return;
                      setClosingBrowser(true);
                      setBrowserCloseNotice(null);
                      try {
                        await onCloseBrowser();
                        setBrowserCloseNotice('Browser closed. It will relaunch on the next computer-use turn.');
                      } finally {
                        setClosingBrowser(false);
                      }
                    }}
                    className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    {closingBrowser ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <X className="h-3 w-3" />
                    )}
                    <span>{closingBrowser ? 'Closing browser…' : 'Close Browser'}</span>
                  </button>
                  <p className="mt-1 text-[10px] text-[var(--text-muted)]">
                    The automation browser persists across turns (logins stay alive). Closing it
                    tears down the runner's Chromium process now; a fresh browser starts on the
                    next computer-use turn.
                  </p>
                  {browserCloseNotice && (
                    <p className="mt-1 text-[10px] text-emerald-700 dark:text-emerald-400">
                      {browserCloseNotice}
                    </p>
                  )}
                </div>
              )}
            </div>

            {session.projectId && (
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3.5">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-[var(--text-primary)]">
                    Custom Instructions
                  </span>
                  <span className="text-[10px] text-emerald-700 dark:text-emerald-400">Auto-applied</span>
                </div>
                {projectDetail?.project.instructions.trim() ? (
                  <div className="mt-2 max-h-40 overflow-y-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5 text-[11px]">
                    <MarkdownContent content={projectDetail.project.instructions} />
                  </div>
                ) : (
                  <p className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                    No custom instructions configured for this project.
                  </p>
                )}
              </div>
            )}

            {session.projectId && projectDetail && onUpdateProjectContextSelection && (
              <>
                {/* Project Files Opt-In */}
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-semibold text-[var(--text-primary)]">
                      Project Files ({projectDetail.files.length})
                    </span>
                    {projectDetail.files.length > 0 && (
                      <button
                        type="button"
                        disabled={savingContextSelection}
                        onClick={async () => {
                          setSavingContextSelection(true);
                          try {
                            const current = session.projectContextSelection;
                            const allSelected =
                              current.fileIds.length === projectDetail.files.length;
                            await onUpdateProjectContextSelection({
                              ...current,
                              fileIds: allSelected ? [] : projectDetail.files.map((f) => f.id),
                            });
                          } finally {
                            setSavingContextSelection(false);
                          }
                        }}
                        className="text-[11px] text-indigo-700 dark:text-indigo-400 hover:underline"
                      >
                        {session.projectContextSelection.fileIds.length ===
                        projectDetail.files.length
                          ? 'Clear all'
                          : 'Select all'}
                      </button>
                    )}
                  </div>
                  {projectDetail.files.length === 0 ? (
                    <p className="text-[11px] text-[var(--text-muted)]">No project files uploaded.</p>
                  ) : (
                    <>
                      <p className="mb-2 text-[11px] text-[var(--text-muted)]">
                        Checked files stage into <code className="font-mono">.agentmesh/project-files/</code> on
                        the next turn (max {formatBytes(maxStagingBytes)} each).
                      </p>
                      <div className="space-y-1.5">
                        {projectDetail.files.map((file) => {
                          const checked = session.projectContextSelection.fileIds.includes(file.id);
                          const overLimit = file.sizeBytes > maxStagingBytes;
                          return (
                            <label
                              key={file.id}
                              className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1 hover:bg-[var(--bg-elevated)]"
                            >
                              <input
                                type="checkbox"
                                disabled={savingContextSelection}
                                checked={checked}
                                onChange={async () => {
                                  setSavingContextSelection(true);
                                  try {
                                    const current = session.projectContextSelection;
                                    const nextFileIds = checked
                                      ? current.fileIds.filter((id) => id !== file.id)
                                      : [...current.fileIds, file.id];
                                    await onUpdateProjectContextSelection({
                                      ...current,
                                      fileIds: nextFileIds,
                                    });
                                  } finally {
                                    setSavingContextSelection(false);
                                  }
                                }}
                                className="accent-indigo-600"
                              />
                              <span className="truncate text-[var(--text-primary)]">
                                {file.filename}
                              </span>
                              <span className="ml-auto shrink-0 text-[10px] text-[var(--text-muted)]">
                                {formatBytes(file.sizeBytes)}
                              </span>
                              {overLimit ? (
                                <span className="shrink-0 rounded bg-rose-500/15 px-1 py-0.5 text-[9px] font-medium text-rose-700 dark:text-rose-400">
                                  Exceeds {formatBytes(maxStagingBytes)} limit — skipped on turn
                                </span>
                              ) : !checked ? (
                                <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                                  Not opted in
                                </span>
                              ) : null}
                            </label>
                          );
                        })}
                      </div>
                    </>
                  )}
                </div>

                {/* Shared Artifacts Opt-In */}
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="font-semibold text-[var(--text-primary)]">
                      Shared Artifacts ({projectDetail.artifacts.length})
                    </span>
                    {projectDetail.artifacts.length > 0 && (
                      <button
                        type="button"
                        disabled={savingContextSelection}
                        onClick={async () => {
                          setSavingContextSelection(true);
                          try {
                            const current = session.projectContextSelection;
                            const allSelected =
                              current.artifactIds.length === projectDetail.artifacts.length;
                            await onUpdateProjectContextSelection({
                              ...current,
                              artifactIds: allSelected
                                ? []
                                : projectDetail.artifacts.map((a) => a.id),
                            });
                          } finally {
                            setSavingContextSelection(false);
                          }
                        }}
                        className="text-[11px] text-indigo-700 dark:text-indigo-400 hover:underline"
                      >
                        {session.projectContextSelection.artifactIds.length ===
                        projectDetail.artifacts.length
                          ? 'Clear all'
                          : 'Select all'}
                      </button>
                    )}
                  </div>
                  {projectDetail.artifacts.length === 0 ? (
                    <p className="text-[11px] text-[var(--text-muted)]">No shared artifacts yet.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {projectDetail.artifacts.map((art) => {
                        const checked =
                          session.projectContextSelection.artifactIds.includes(art.id);
                        return (
                          <label
                            key={art.id}
                            className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1 hover:bg-[var(--bg-elevated)]"
                          >
                            <input
                              type="checkbox"
                              disabled={savingContextSelection}
                              checked={checked}
                              onChange={async () => {
                                setSavingContextSelection(true);
                                try {
                                  const current = session.projectContextSelection;
                                  const nextArtifactIds = checked
                                    ? current.artifactIds.filter((id) => id !== art.id)
                                    : [...current.artifactIds, art.id];
                                  await onUpdateProjectContextSelection({
                                    ...current,
                                    artifactIds: nextArtifactIds,
                                  });
                                } finally {
                                  setSavingContextSelection(false);
                                }
                              }}
                              className="accent-indigo-600"
                            />
                            <span className="truncate font-mono text-[var(--text-primary)]">
                              {art.name}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Env Vars Opt-In */}
                <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 p-3.5">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                      <Lock className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
                      Env Vars &amp; Secrets ({projectDetail.envVars.length})
                    </span>
                    {projectDetail.envVars.length > 0 && (
                      <button
                        type="button"
                        disabled={savingContextSelection}
                        onClick={async () => {
                          setSavingContextSelection(true);
                          try {
                            const current = session.projectContextSelection;
                            const allSelected =
                              current.envKeys.length === projectDetail.envVars.length;
                            await onUpdateProjectContextSelection({
                              ...current,
                              envKeys: allSelected
                                ? []
                                : projectDetail.envVars.map((v) => v.key),
                            });
                          } finally {
                            setSavingContextSelection(false);
                          }
                        }}
                        className="text-[11px] text-indigo-700 dark:text-indigo-400 hover:underline"
                      >
                        {session.projectContextSelection.envKeys.length ===
                        projectDetail.envVars.length
                          ? 'Clear all'
                          : 'Select all'}
                      </button>
                    )}
                  </div>
                  {projectDetail.envVars.length === 0 ? (
                    <p className="text-[11px] text-[var(--text-muted)]">
                      No project environment variables configured.
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {projectDetail.envVars.map((envVar) => {
                        const checked = session.projectContextSelection.envKeys.includes(
                          envVar.key,
                        );
                        return (
                          <label
                            key={envVar.id}
                            className="flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1 hover:bg-[var(--bg-elevated)]"
                          >
                            <input
                              type="checkbox"
                              disabled={savingContextSelection}
                              checked={checked}
                              onChange={async () => {
                                setSavingContextSelection(true);
                                try {
                                  const current = session.projectContextSelection;
                                  const nextKeys = checked
                                    ? current.envKeys.filter((k) => k !== envVar.key)
                                    : [...current.envKeys, envVar.key];
                                  await onUpdateProjectContextSelection({
                                    ...current,
                                    envKeys: nextKeys,
                                  });
                                } finally {
                                  setSavingContextSelection(false);
                                }
                              }}
                              className="accent-indigo-600"
                            />
                            <span className="truncate font-mono text-[var(--text-primary)]">
                              {envVar.key}
                            </span>
                            {envVar.isSecret && (
                              <span className="ml-auto text-[10px] text-emerald-700 dark:text-emerald-400">secret</span>
                            )}
                          </label>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop right pane */}
      <aside className="hidden h-full w-96 shrink-0 border-l border-[var(--border-subtle)] xl:block">
        {drawerBody}
      </aside>

      {/* Mobile & tablet slide-over sheet */}
      <div className="fixed inset-0 z-40 flex justify-end xl:hidden">
        <div className="fixed inset-0 bg-black/75" onClick={onClose} />
        <div className="relative z-10 h-full w-full shadow-2xl sm:w-[92vw] sm:max-w-md">{drawerBody}</div>
      </div>

      <ImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
    </>
  );
}

function ContextUsageCard({ usage }: { usage: SessionContextUsage }) {
  const ratio = contextUsageFillRatio(usage);
  const tone = contextUsageTone(usage);
  const toneClasses = contextUsageToneClasses(tone);
  const totalTokens =
    usage.totalInputTokens +
    usage.totalOutputTokens +
    usage.totalCacheReadTokens +
    usage.totalCacheWriteTokens;
  const breakdown = usage.contextBreakdown ?? null;
  const { items: visibleBreakdownItems, denominator: breakdownDenom } =
    getContextBreakdownDisplay(
      breakdown,
      usage.currentContextTokens,
      usage.contextWindowTokens,
    );

  return (
    <div
      className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3.5"
      data-testid="context-usage-card"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Gauge className="h-4 w-4 text-indigo-700 dark:text-indigo-400" />
          <span className="font-semibold text-[var(--text-primary)]">Context Usage</span>
        </div>
        {usage.model && (
          <span
            className="max-w-[150px] truncate text-[10px] text-[var(--text-muted)]"
            title={usage.model}
          >
            {usage.model}
          </span>
        )}
      </div>

      <div className="mt-2.5 flex items-center justify-between text-[11px]">
        <span className="font-medium text-[var(--text-primary)]">
          {formatContextTokens(usage.currentContextTokens)}
          {usage.contextWindowTokens ? ` / ${formatContextTokens(usage.contextWindowTokens)}` : ''} tokens
        </span>
        {ratio !== null && (
          <span className={`font-semibold ${toneClasses.text}`}>
            {Math.round(ratio * 100)}%
          </span>
        )}
      </div>
      {visibleBreakdownItems.length > 0 ? (
        <ContextBreakdownBar
          items={visibleBreakdownItems}
          denominator={breakdownDenom}
          trackClassName={`mt-1 h-2 ${toneClasses.track}`}
        />
      ) : (
        <div className={`mt-1 h-1.5 w-full overflow-hidden rounded-full ${toneClasses.track}`}>
          <div
            className={`h-full rounded-full ${toneClasses.fill}`}
            style={{ width: `${ratio === null ? 0 : Math.max(2, Math.round(ratio * 100))}%` }}
          />
        </div>
      )}
      {ratio === null && (
        <p className="mt-1 text-[10px] text-[var(--text-muted)]">
          Context window limit unknown — set a Context Window override on the provider account.
        </p>
      )}

      {visibleBreakdownItems.length > 0 && (
        <ContextBreakdownList
          breakdown={breakdown}
          items={visibleBreakdownItems}
          denominator={breakdownDenom}
          className="mt-2.5"
        />
      )}

      <div className="mt-2.5 grid grid-cols-2 gap-1.5 text-[10px]">
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
          <div className="text-[var(--text-muted)]">Last turn input</div>
          <div className="font-mono text-[var(--text-primary)]">
            {formatContextTokens(usage.lastInputTokens)}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
          <div className="text-[var(--text-muted)]">Last turn output</div>
          <div className="font-mono text-[var(--text-primary)]">
            {formatContextTokens(usage.lastOutputTokens)}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
          <div className="text-[var(--text-muted)]">Cache read</div>
          <div className="font-mono text-[var(--text-primary)]">
            {formatContextTokens(usage.lastCacheReadTokens)}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5">
          <div className="text-[var(--text-muted)]">Cache write</div>
          <div className="font-mono text-[var(--text-primary)]">
            {formatContextTokens(usage.lastCacheWriteTokens)}
          </div>
        </div>
      </div>

      <p className="mt-2 border-t border-[var(--border-subtle)] pt-2 text-[10px] text-[var(--text-muted)]">
        Session totals: {formatContextTokens(totalTokens)} tokens across {usage.turnCount} turn
        {usage.turnCount === 1 ? '' : 's'}
        {usage.totalCostUsd > 0 && ` · est. ${formatUsd(usage.totalCostUsd)}`}
      </p>
    </div>
  );
}
