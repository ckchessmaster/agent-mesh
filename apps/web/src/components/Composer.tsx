import { useEffect, useRef, useState } from 'react';
import {
  normalizeSessionMode,
  parseRunnerTarget,
  type Attachment,
  type SessionContextUsage,
  type SessionMode,
} from '@agentmesh/shared';
import {
  ChevronDown,
  Cpu,
  GitBranch,
  GitFork,
  GitMerge,
  ImagePlus,
  Loader2,
  Lock,
  MessageSquare,
  Monitor,
  Plus,
  Rocket,
  Send,
  Server,
  Sparkles,
  Square,
  Tag,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  ProjectDto,
  ProviderStatusItem,
  RoutingPolicyDto,
  RunnerDto,
  RunnerTokenDto,
  SessionDto,
  ShipRunDto,
  SkillInfo,
} from '../api/types';
import {
  ATTACHMENT_FILE_ACCEPT,
  buildRoutingOptions,
  extractClipboardFiles,
  resolveRoutingLabel,
  type PendingAttachment,
} from '../utils/composer';
import { formatUsd } from '../utils/format';
import {
  buildRunnerTargetOptions,
  getRunnerTargetLabel,
  getRunnerTargetWarnings,
  isRunnerTargetOnline,
  runnerTargetWarningToneClasses,
} from '../utils/runner-target';
import {
  ContextBreakdownBar,
  ContextBreakdownList,
  getContextBreakdownDisplay,
} from './ContextBreakdown';
import {
  contextUsageFillRatio,
  contextUsageTone,
  formatContextTokens,
  formatContextUsageLabel,
  hasContextUsage,
} from '../utils/context-usage';

export interface ComposerProps {
  session: SessionDto | null;
  providerStatuses: ProviderStatusItem[];
  policy?: RoutingPolicyDto | null;
  skills?: SkillInfo[];
  projects?: ProjectDto[];
  availableRunnerLabels?: string[];
  runners?: RunnerDto[];
  runnerTokens?: RunnerTokenDto[];
  isRunning: boolean;
  contextUsage?: SessionContextUsage | null;
  latestShipRun?: ShipRunDto | null;
  canExecutePlan?: boolean;
  onExecutePlan?: () => Promise<void>;
  onStartFollowUpPatch?: () => Promise<void>;
  onForkSession?: () => Promise<void>;
  onSend: (payload: {
    content: string;
    attachments: Attachment[];
    mode: SessionMode;
    routingOverride: string | null;
    sendNow?: boolean;
  }) => Promise<void>;
  onChangeMode: (mode: SessionMode) => Promise<void>;
  onChangeRouting: (routingOverride: string | null) => Promise<void>;
  onToggleHomelab: (enabled: boolean) => Promise<void>;
  onToggleComputerUse?: (enabled: boolean) => Promise<void>;
  onChangeRequiredLabels?: (labels: string[]) => Promise<void>;
  onChangePreferredRunner?: (target: string | null) => Promise<void>;
  onCancel: () => Promise<void>;
  initialContextMenuOpen?: boolean;
}

const MODE_CHIPS: Array<{
  value: 'grill_me' | 'autopilot';
  label: string;
  title: string;
  icon: 'plan' | 'chat';
}> = [
  {
    value: 'grill_me',
    label: 'Plan',
    title: 'Read-only grill-me interview & planning',
    icon: 'plan',
  },
  {
    value: 'autopilot',
    label: 'Chat',
    title: 'Quick one-off chat with file edits & tool execution',
    icon: 'chat',
  },
];

function contextToneClasses(tone: 'ok' | 'warn' | 'danger' | null): {
  border: string;
  track: string;
  fill: string;
} {
  switch (tone) {
    case 'ok':
      return {
        border: 'border-emerald-600/40 dark:border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400',
        track: 'bg-emerald-500/20',
        fill: 'bg-emerald-400',
      };
    case 'warn':
      return {
        border: 'border-amber-600/45 dark:border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300',
        track: 'bg-amber-500/20',
        fill: 'bg-amber-400',
      };
    case 'danger':
      return {
        border: 'border-rose-600/45 dark:border-rose-500/45 bg-rose-500/15 text-rose-700 dark:text-rose-300',
        track: 'bg-rose-500/20',
        fill: 'bg-rose-400',
      };
    default:
      return {
        border: 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)]',
        track: 'bg-[var(--bg-subtle)]',
        fill: 'bg-indigo-400',
      };
  }
}

function healthDotClass(
  healthState?: string,
  scheduleEligible?: boolean,
  eligible?: boolean,
): string {
  if (healthState === 'disabled') return 'bg-zinc-500';
  if (healthState === 'cooldown') return 'bg-rose-500';
  if (healthState === 'degraded') return 'bg-amber-400';
  if (scheduleEligible === false) return 'bg-amber-500/70';
  if (eligible) return 'bg-emerald-400';
  return 'bg-zinc-400';
}

interface SlashMenuOption {
  command: string;
  name: string;
  description: string;
  scopeLabel: string;
}

const BUILTIN_SLASH_OPTIONS: readonly SlashMenuOption[] = [
  {
    command: '/grill-me',
    name: 'grill-me',
    description: 'Plan mode (read-only design interview)',
    scopeLabel: 'Built-in',
  },
  {
    command: '/ship',
    name: 'ship',
    description: 'Push branch, open PR, monitor CI & merge/release',
    scopeLabel: 'Built-in',
  },
  {
    command: '/patch',
    name: 'patch',
    description: 'Start a follow-up patch branch from latest main',
    scopeLabel: 'Built-in',
  },
];

export function buildSlashMenuOptions(
  skills: readonly SkillInfo[],
  sessionProjectId: string | null | undefined,
  projects: readonly ProjectDto[] = [],
): SlashMenuOption[] {
  const projectNameById = new Map(projects.map((p) => [p.id, p.name]));
  const byCommand = new Map<string, SlashMenuOption>();

  for (const builtin of BUILTIN_SLASH_OPTIONS) {
    byCommand.set(builtin.command, builtin);
  }

  // First add matching global custom skills, then let project-scoped skills override
  const eligibleCustom = skills.filter(
    (s) =>
      s.scope === 'custom' &&
      s.enabled !== false &&
      Boolean(s.slashCommand) &&
      (!s.projectId || s.projectId === sessionProjectId),
  );

  for (const skill of eligibleCustom.filter((s) => !s.projectId)) {
    const cmd = skill.slashCommand!.toLowerCase();
    if (byCommand.has(cmd)) continue;
    byCommand.set(cmd, {
      command: cmd,
      name: skill.name,
      description: skill.description || 'Custom global skill',
      scopeLabel: 'Global',
    });
  }

  for (const skill of eligibleCustom.filter((s) => Boolean(s.projectId))) {
    const cmd = skill.slashCommand!.toLowerCase();
    if (BUILTIN_SLASH_OPTIONS.some((b) => b.command === cmd)) continue;
    byCommand.set(cmd, {
      command: cmd,
      name: skill.name,
      description: skill.description || 'Custom project skill',
      scopeLabel: projectNameById.get(skill.projectId!) ?? 'Project',
    });
  }

  return Array.from(byCommand.values());
}

export function shouldSendNowOnKeyDown(
  e: {
    key: string;
    shiftKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    isComposing?: boolean;
  },
  isRunning: boolean,
): boolean {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) {
    return false;
  }
  return isRunning && (e.ctrlKey || e.metaKey);
}

export function Composer({
  session,
  providerStatuses,
  policy = null,
  skills = [],
  projects = [],
  availableRunnerLabels = [],
  runners = [],
  runnerTokens = [],
  isRunning,
  contextUsage = null,
  latestShipRun = null,
  canExecutePlan = false,
  onExecutePlan,
  onStartFollowUpPatch,
  onForkSession,
  onSend,
  onChangeMode,
  onChangeRouting,
  onToggleHomelab,
  onToggleComputerUse,
  onChangeRequiredLabels,
  onChangePreferredRunner,
  onCancel,
  initialContextMenuOpen = false,
}: ComposerProps) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [executingPlan, setExecutingPlan] = useState(false);
  const [startingPatch, setStartingPatch] = useState(false);
  const [forkingSession, setForkingSession] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachment[]>([]);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [labelsMenuOpen, setLabelsMenuOpen] = useState(false);
  const [runnerMenuOpen, setRunnerMenuOpen] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(initialContextMenuOpen);
  const [sendMenuOpen, setSendMenuOpen] = useState(false);
  const [labelInput, setLabelInput] = useState('');
  const [savingLabels, setSavingLabels] = useState(false);
  const [savingRunner, setSavingRunner] = useState(false);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [slashActiveIndex, setSlashActiveIndex] = useState(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const sendMenuRef = useRef<HTMLDivElement | null>(null);

  // Auto-resize textarea on text changes and container resizes
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const resize = () => {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
    };
    resize();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);

  // Close model, labels, runner, context & send menus on outside pointerdown / Escape
  useEffect(() => {
    if (!modelMenuOpen && !labelsMenuOpen && !runnerMenuOpen && !contextMenuOpen && !sendMenuOpen)
      return;
    const onDocPointerDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (menuRef.current && !menuRef.current.contains(target)) {
        setModelMenuOpen(false);
        setLabelsMenuOpen(false);
        setRunnerMenuOpen(false);
        setContextMenuOpen(false);
      }
      if (sendMenuRef.current && !sendMenuRef.current.contains(target)) {
        setSendMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setModelMenuOpen(false);
        setLabelsMenuOpen(false);
        setRunnerMenuOpen(false);
        setContextMenuOpen(false);
        setSendMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDocPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onDocPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [modelMenuOpen, labelsMenuOpen, runnerMenuOpen, contextMenuOpen, sendMenuOpen]);

  useEffect(() => {
    if (!isRunning) {
      setSendMenuOpen(false);
    }
  }, [isRunning]);

  // Cleanup preview object URLs on unmount
  const pendingAttachmentsRef = useRef<PendingAttachment[]>([]);
  pendingAttachmentsRef.current = pendingAttachments;
  useEffect(() => {
    return () => {
      for (const item of pendingAttachmentsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  if (!session) return null;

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
          const uploaded = await apiClient.uploadAttachment(session.id, file);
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

  const normalizedMode = normalizeSessionMode(session.mode);
  const isShippedMerged =
    Boolean(session.repoId) &&
    Boolean(latestShipRun?.mergedAt) &&
    Boolean(session.branchName) &&
    session.branchName === latestShipRun?.branchName;

  const canSend = (text.trim().length > 0 || readyAttachments.length > 0) && !uploadingAny && !sending;

  const handleSubmit = async (options?: { sendNow?: boolean }) => {
    if (!canSend) return;
    const content = text.trim() || '(Attached screenshot)';
    setSendMenuOpen(false);

    setSending(true);
    try {
      await onSend({
        content,
        attachments: readyAttachments,
        mode: normalizedMode,
        routingOverride: session.routingOverride,
        ...(options?.sendNow ? { sendNow: true } : {}),
      });
      setText('');
      setPendingAttachments((prev) => {
        for (const item of prev) {
          if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
        }
        return [];
      });
    } finally {
      setSending(false);
    }
  };

  const slashOptions = buildSlashMenuOptions(skills, session.projectId, projects);
  const slashQueryMatch = /^\/([a-z0-9_-]*)$/i.exec(text);
  const slashQuery = slashQueryMatch?.[1]?.toLowerCase() ?? '';
  const matchingSlashOptions = slashQueryMatch
    ? slashOptions.filter(
        (opt) =>
          opt.command.slice(1).toLowerCase().includes(slashQuery) ||
          opt.name.toLowerCase().includes(slashQuery),
      )
    : [];
  const slashMenuOpen =
    Boolean(slashQueryMatch) && !slashDismissed && matchingSlashOptions.length > 0;
  const clampedSlashIndex =
    matchingSlashOptions.length > 0
      ? Math.min(slashActiveIndex, matchingSlashOptions.length - 1)
      : 0;

  const selectSlashOption = (opt: SlashMenuOption) => {
    setText(`${opt.command} `);
    setSlashDismissed(true);
    setSlashActiveIndex(0);
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (slashMenuOpen && matchingSlashOptions.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSlashActiveIndex((prev) => (prev + 1) % matchingSlashOptions.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSlashActiveIndex(
          (prev) => (prev - 1 + matchingSlashOptions.length) % matchingSlashOptions.length,
        );
        return;
      }
      if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey && !e.nativeEvent.isComposing) {
        const chosen = matchingSlashOptions[clampedSlashIndex] ?? matchingSlashOptions[0];
        if (chosen) {
          e.preventDefault();
          selectSlashOption(chosen);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSlashDismissed(true);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      const shouldSendNow = shouldSendNowOnKeyDown(
        {
          key: e.key,
          shiftKey: e.shiftKey,
          ctrlKey: e.ctrlKey,
          metaKey: e.metaKey,
          isComposing: e.nativeEvent.isComposing,
        },
        isRunning,
      );
      void handleSubmit(shouldSendNow ? { sendNow: true } : undefined);
    }
  };

  const routingOptions = buildRoutingOptions(providerStatuses, policy);
  const currentRoutingLabel = resolveRoutingLabel(session.routingOverride, providerStatuses);
  const contextRatio = contextUsage ? contextUsageFillRatio(contextUsage) : null;
  const contextTone = contextUsage ? contextUsageTone(contextUsage) : null;
  const contextClasses = contextToneClasses(contextTone);
  const contextTotalTokens = contextUsage
    ? contextUsage.totalInputTokens +
      contextUsage.totalOutputTokens +
      contextUsage.totalCacheReadTokens +
      contextUsage.totalCacheWriteTokens
    : 0;
  const contextBreakdown = contextUsage?.contextBreakdown ?? null;
  const { items: contextBreakdownItems, denominator: contextBreakdownDenom } = contextUsage
    ? getContextBreakdownDisplay(
        contextBreakdown,
        contextUsage.currentContextTokens,
        contextUsage.contextWindowTokens,
      )
    : { items: [], denominator: 1 };
  const sessionProjectLabels =
    projects.find((p) => p.id === session.projectId)?.requiredLabels ?? [];
  const sessionLabels = session.requiredLabels ?? [];
  const labelsActive = sessionProjectLabels.length > 0 || sessionLabels.length > 0;
  const labelSuggestions = availableRunnerLabels.filter(
    (l) => !sessionLabels.includes(l) && !sessionProjectLabels.includes(l),
  );

  const persistLabels = async (next: string[]) => {
    if (!onChangeRequiredLabels) return;
    setSavingLabels(true);
    try {
      await onChangeRequiredLabels(next);
    } finally {
      setSavingLabels(false);
    }
  };

  const addLabelFromInput = () => {
    const parts = labelInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    const next = [...sessionLabels];
    for (const part of parts) {
      if (!next.includes(part)) next.push(part);
    }
    setLabelInput('');
    void persistLabels(next);
  };

  const removeSessionLabel = (label: string) => {
    void persistLabels(sessionLabels.filter((item) => item !== label));
  };

  const sessionPreferredRunner = session.preferredRunner ?? null;
  const runnerPinned = parseRunnerTarget(sessionPreferredRunner).kind === 'runner';
  const runnerReachable = isRunnerTargetOnline(sessionPreferredRunner, runners);
  const runnerOptions = buildRunnerTargetOptions({
    runners,
    runnerTokens,
    currentTarget: sessionPreferredRunner,
  });
  const runnerWarnings = getRunnerTargetWarnings({
    target: sessionPreferredRunner,
    runners,
    effectiveRequiredLabels: [...sessionProjectLabels, ...sessionLabels],
    computerUse: session.computerUse,
    lastRunnerId: session.lastRunnerId,
  });

  const persistRunnerTarget = async (value: string) => {
    if (!onChangePreferredRunner) return;
    setRunnerMenuOpen(false);
    setSavingRunner(true);
    try {
      // `''` is Auto → explicit `null` so it overrides any project default.
      await onChangePreferredRunner(value || null);
    } finally {
      setSavingRunner(false);
    }
  };
  const placeholderText = isRunning
    ? 'Steer or queue follow-up while agent runs… (paste screenshots anytime)'
    : normalizedMode === 'grill_me'
      ? 'Describe what to build — Plan mode will grill you & draft spec.md (read-only)…'
      : 'Quick one-off Chat (edits & tools enabled — use /grill-me for Plan mode)…';

  return (
    <div className="safe-bottom shrink-0 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)]/95 px-2.5 pt-2 backdrop-blur sm:px-4">
      <div className="mx-auto w-full max-w-3xl">
        {/* Post-Ship Follow-up Banner */}
        {isShippedMerged && !isRunning && (onStartFollowUpPatch || onForkSession) && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-emerald-600/35 dark:border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1.5 text-[11px] sm:gap-2 sm:px-3">
            <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
              <GitMerge className="h-3 w-3 shrink-0" />
              <span>
                {latestShipRun?.prNumber
                  ? `PR #${latestShipRun.prNumber} merged`
                  : 'Branch merged'}
                <span className="hidden text-emerald-700 dark:text-emerald-300/80 sm:inline">
                  {' '}
                  · Send in Chat or branch from main for another patch
                </span>
              </span>
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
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
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
                  title="Create a fresh patch branch from latest main in this thread"
                >
                  {startingPatch ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <GitBranch className="h-3 w-3" />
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
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                  title="Open a linked follow-up session on a fresh branch from main"
                >
                  {forkingSession ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <GitFork className="h-3 w-3" />
                  )}
                  <span>Fork Session</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Read-Only Plan Mode Escape Bar */}
        {normalizedMode === 'grill_me' && !isRunning && (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-amber-600/35 dark:border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] sm:gap-2 sm:px-3">
            <span className="inline-flex items-center gap-1.5 font-medium text-amber-800 dark:text-amber-400">
              <Lock className="h-3 w-3 shrink-0" />
              <span>Plan mode (read-only · grill-me)</span>
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => void onChangeMode('autopilot')}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)]"
                title="Exit read-only Plan mode and switch to Chat (edits enabled)"
              >
                <MessageSquare className="h-3 w-3 text-emerald-700 dark:text-emerald-400" />
                <span>Switch to Chat</span>
              </button>
              {canExecutePlan && onExecutePlan && (
                <button
                  type="button"
                  disabled={executingPlan}
                  onClick={async () => {
                    setExecutingPlan(true);
                    try {
                      await onExecutePlan();
                    } finally {
                      setExecutingPlan(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
                  title="Approve plan, exit read-only mode, and start implementation"
                >
                  {executingPlan ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Rocket className="h-3 w-3" />
                  )}
                  <span>Approve &amp; Execute</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* Control Chips Row + Anchored Popover */}
        <div className="relative mb-2" ref={menuRef}>
          <div className="no-scrollbar flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5 sm:flex-wrap sm:overflow-visible sm:pb-0">
            {/* Mode Chips */}
            <div className="inline-flex shrink-0 items-center rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-0.5">
              {MODE_CHIPS.map((chip) => {
                const active = normalizedMode === chip.value;
                return (
                  <button
                    key={chip.value}
                    type="button"
                    title={chip.title}
                    onClick={() => void onChangeMode(chip.value)}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium whitespace-nowrap transition ${
                      active
                        ? chip.value === 'grill_me'
                          ? 'bg-amber-500/20 text-amber-800 dark:text-amber-400'
                          : 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-400'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {chip.icon === 'plan' && <Sparkles className="h-3 w-3" />}
                    {chip.icon === 'chat' && <MessageSquare className="h-3 w-3" />}
                    <span>{chip.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Model / Tier Selector Button */}
            <button
              type="button"
              onClick={() => setModelMenuOpen((prev) => !prev)}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-indigo-500/50"
            >
              <Cpu className="h-3.5 w-3.5 shrink-0 text-indigo-700 dark:text-indigo-400" />
              <span className="max-w-[130px] truncate">{currentRoutingLabel}</span>
              <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
            </button>

            {/* Context Usage Meter Pill */}
            {hasContextUsage(contextUsage) && contextUsage && (
              <button
                type="button"
                onClick={() => {
                  setContextMenuOpen((prev) => !prev);
                  setModelMenuOpen(false);
                  setLabelsMenuOpen(false);
                  setRunnerMenuOpen(false);
                }}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium whitespace-nowrap transition hover:opacity-90 ${contextClasses.border}`}
                title="Session context usage"
                aria-label="Session context usage"
              >
                {contextRatio !== null && (
                  <span className={`h-1.5 w-10 overflow-hidden rounded-full ${contextClasses.track}`}>
                    <span
                      className={`block h-full rounded-full ${contextClasses.fill}`}
                      style={{ width: `${Math.max(2, Math.round(contextRatio * 100))}%` }}
                    />
                  </span>
                )}
                <span>{formatContextUsageLabel(contextUsage)}</span>
              </button>
            )}

            {/* Homelab K8s (RO) Context Toggle */}
            <button
              type="button"
              onClick={() => void onToggleHomelab(!session.homelabContextEnabled)}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium whitespace-nowrap transition ${
                session.homelabContextEnabled
                  ? 'border-emerald-600/40 dark:border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400'
                  : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
              title="Inject read-only homelab Kubernetes context for this repo's namespaces"
            >
              <Server className="h-3.5 w-3.5 shrink-0" />
              <span>Homelab K8s (RO)</span>
            </button>

            {/* Computer Use Toggle */}
            {onToggleComputerUse && (
              <button
                type="button"
                onClick={() => void onToggleComputerUse(!session.computerUse)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium whitespace-nowrap transition ${
                  session.computerUse
                    ? 'border-amber-600/45 dark:border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
                title="Opt-in: allow agent to view screen and control native desktop apps + isolated browser on a computer-use runner"
              >
                <Monitor className="h-3.5 w-3.5 shrink-0" />
                <span>Computer Use</span>
              </button>
            )}

            {/* Runner Labels Chip */}
            {onChangeRequiredLabels && (
              <button
                type="button"
                onClick={() => {
                  setLabelsMenuOpen((prev) => !prev);
                  setModelMenuOpen(false);
                }}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium whitespace-nowrap transition ${
                  labelsActive
                    ? 'border-indigo-600/45 dark:border-indigo-500/45 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                    : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
                title="Runner labels required for this session's dispatches"
              >
                <Tag className="h-3.5 w-3.5 shrink-0" />
                <span>Labels</span>
                {labelsActive && (
                  <span className="rounded-full bg-indigo-500/25 px-1.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-200">
                    {new Set([...sessionProjectLabels, ...sessionLabels]).size}
                  </span>
                )}
              </button>
            )}

            {/* Runner Target Chip */}
            {onChangePreferredRunner && (
              <button
                type="button"
                onClick={() => {
                  setRunnerMenuOpen((prev) => !prev);
                  setLabelsMenuOpen(false);
                  setModelMenuOpen(false);
                }}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium whitespace-nowrap transition ${
                  runnerPinned && !runnerReachable
                    ? 'border-amber-600/45 dark:border-amber-500/45 bg-amber-500/15 text-amber-800 dark:text-amber-300'
                    : runnerPinned
                      ? 'border-indigo-600/45 dark:border-indigo-500/45 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                      : 'border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
                title={
                  runnerPinned
                    ? runnerReachable
                      ? 'Work is pinned to this runner — it never falls back to another machine'
                      : 'Pinned runner is offline — work waits instead of falling back'
                    : 'Which runner executes this session (Auto routing by priority, load & labels)'
                }
              >
                <Server className="h-3.5 w-3.5 shrink-0" />
                <span className="max-w-[110px] truncate">
                  {getRunnerTargetLabel(sessionPreferredRunner, runners)}
                </span>
                {savingRunner && <Loader2 className="h-3 w-3 shrink-0 animate-spin" />}
              </button>
            )}
          </div>

          {runnerMenuOpen && onChangePreferredRunner && (
            <div className="absolute bottom-full left-0 z-30 mb-2 w-80 max-w-[calc(100vw-1.25rem)] overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 shadow-2xl">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Runner
                </span>
                {savingRunner && (
                  <Loader2 className="h-3 w-3 animate-spin text-indigo-700 dark:text-indigo-400" />
                )}
              </div>

              <div className="max-h-64 space-y-0.5 overflow-y-auto">
                {runnerOptions.map((opt) => {
                  const active = (sessionPreferredRunner ?? '') === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={savingRunner}
                      onClick={() => void persistRunnerTarget(opt.value)}
                      className={`flex w-full items-start justify-between gap-2 rounded-xl px-2.5 py-1.5 text-left transition disabled:opacity-50 ${
                        active
                          ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                          : 'hover:bg-[var(--bg-elevated)]'
                      }`}
                    >
                      <span className="min-w-0">
                        <span className="block truncate text-xs font-medium">{opt.label}</span>
                        {opt.hint && (
                          <span className="block truncate text-[10px] text-[var(--text-muted)]">
                            {opt.hint}
                          </span>
                        )}
                      </span>
                      {!opt.online && (
                        <span className="shrink-0 rounded-md border border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                          Offline
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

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

              <p className="mt-2 text-[10px] text-[var(--text-muted)]">
                Applies on the next turn. A pinned runner is a hard pin — work waits for it instead
                of falling back to another machine.
              </p>
            </div>
          )}

          {labelsMenuOpen && onChangeRequiredLabels && (
            <div className="absolute bottom-full left-0 z-30 mb-2 w-80 max-w-[calc(100vw-1.25rem)] overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 shadow-2xl">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Runner Labels
                </span>
                {savingLabels && <Loader2 className="h-3 w-3 animate-spin text-indigo-700 dark:text-indigo-400" />}
              </div>

              {sessionProjectLabels.length > 0 && (
                <div className="mb-2">
                  <div className="mb-1 text-[10px] font-medium text-[var(--text-secondary)]">
                    Inherited from project
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {sessionProjectLabels.map((label) => (
                      <span
                        key={label}
                        className="rounded-md border border-emerald-600/35 dark:border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] text-emerald-700 dark:text-emerald-300"
                      >
                        {label}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              <div className="mb-2">
                <div className="mb-1 text-[10px] font-medium text-[var(--text-secondary)]">
                  Session labels
                </div>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={labelInput}
                    onChange={(e) => setLabelInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ',') {
                        e.preventDefault();
                        addLabelFromInput();
                      }
                    }}
                    placeholder="Add label…"
                    disabled={savingLabels}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={addLabelFromInput}
                    disabled={!labelInput.trim() || savingLabels}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] disabled:opacity-45"
                  >
                    <Plus className="h-3 w-3" />
                    Add
                  </button>
                </div>
                {sessionLabels.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {sessionLabels.map((label) => (
                      <span
                        key={label}
                        className="inline-flex items-center gap-1 rounded-md border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] text-indigo-700 dark:text-indigo-300"
                      >
                        {label}
                        <button
                          type="button"
                          aria-label={`Remove label ${label}`}
                          disabled={savingLabels}
                          onClick={() => removeSessionLabel(label)}
                          className="rounded p-0.5 hover:bg-indigo-500/25 hover:text-indigo-900 dark:hover:text-white"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              {labelSuggestions.length > 0 && (
                <div className="mb-2 flex flex-wrap items-center gap-1 text-[10px] text-[var(--text-muted)]">
                  <span>Advertised:</span>
                  {labelSuggestions.map((label) => (
                    <button
                      key={label}
                      type="button"
                      disabled={savingLabels}
                      onClick={() => void persistLabels([...sessionLabels, label])}
                      className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:border-indigo-600/40 dark:hover:border-indigo-500/40 hover:text-[var(--text-primary)]"
                    >
                      + {label}
                    </button>
                  ))}
                </div>
              )}

              <p className="text-[10px] text-[var(--text-muted)]">
                Applies on the next turn. Only runners with all required labels receive this
                session's work.
              </p>
            </div>
          )}

          {modelMenuOpen && (
            <div className="absolute bottom-full left-0 z-30 mb-2 w-72 max-w-[calc(100vw-1.25rem)] overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl">
              <div className="max-h-80 overflow-y-auto p-1.5">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Routing Tiers
                </div>
                {routingOptions
                  .filter((o) => o.group === 'preset')
                  .map((opt) => {
                    const active = session.routingOverride === opt.value;
                    return (
                      <button
                        key={opt.value ?? 'auto'}
                        type="button"
                        onClick={() => {
                          setModelMenuOpen(false);
                          void onChangeRouting(opt.value);
                        }}
                        className={`flex w-full items-start justify-between rounded-xl px-2.5 py-2 text-left transition sm:py-1.5 ${
                          active
                            ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                            : 'hover:bg-[var(--bg-elevated)]'
                        }`}
                      >
                        <div>
                          <div className="text-xs font-medium">{opt.label}</div>
                          {opt.subtitle && (
                            <div className="text-[10px] text-[var(--text-muted)]">
                              {opt.subtitle}
                            </div>
                          )}
                        </div>
                      </button>
                    );
                  })}

                {routingOptions.some((o) => o.group === 'provider') && (
                  <>
                    <div className="mt-1.5 border-t border-[var(--border-subtle)] px-2 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                      Direct Overrides (Live Health)
                    </div>
                    {routingOptions
                      .filter((o) => o.group === 'provider')
                      .map((opt) => {
                        const active = session.routingOverride === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => {
                              setModelMenuOpen(false);
                              void onChangeRouting(opt.value);
                            }}
                            className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition sm:py-1.5 ${
                              active
                                ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-400'
                                : 'hover:bg-[var(--bg-elevated)]'
                            }`}
                          >
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${healthDotClass(
                                opt.healthState,
                                opt.scheduleEligible,
                                opt.eligible,
                              )}`}
                              title={
                                opt.scheduleEligible === false
                                  ? 'Outside schedule window'
                                  : opt.healthState
                              }
                            />
                            <div className="min-w-0 flex-1">
                              <div className="truncate text-xs font-medium">{opt.label}</div>
                              <div className="truncate text-[10px] text-[var(--text-muted)]">
                                {opt.subtitle}
                                {opt.scheduleEligible === false ? ' · off-hours' : ''}
                              </div>
                            </div>
                          </button>
                        );
                      })}
                  </>
                )}
              </div>
            </div>
          )}

          {contextMenuOpen && hasContextUsage(contextUsage) && contextUsage && (
            <div
              className="absolute bottom-full right-0 z-30 mb-2 w-80 max-w-[calc(100vw-1.25rem)] overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-3 shadow-2xl"
              data-testid="composer-context-popover"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                  Context Usage
                </span>
                {contextUsage.model && (
                  <span
                    className="max-w-[150px] truncate text-[10px] text-[var(--text-secondary)]"
                    title={contextUsage.model}
                  >
                    {contextUsage.model}
                  </span>
                )}
              </div>

              <div className="mb-1 flex items-center justify-between text-[11px]">
                <span className="font-medium text-[var(--text-primary)]">
                  {formatContextTokens(contextUsage.currentContextTokens)} tokens in context
                </span>
                {contextRatio !== null && contextUsage.contextWindowTokens && (
                  <span className="text-[var(--text-secondary)]">
                    {Math.round(contextRatio * 100)}% of {formatContextTokens(contextUsage.contextWindowTokens)}
                  </span>
                )}
              </div>
              {contextBreakdownItems.length > 0 ? (
                <ContextBreakdownBar
                  items={contextBreakdownItems}
                  denominator={contextBreakdownDenom}
                  trackClassName={`mb-2.5 h-2 ${contextClasses.track}`}
                />
              ) : contextRatio !== null ? (
                <div className={`mb-3 h-1.5 w-full overflow-hidden rounded-full ${contextClasses.track}`}>
                  <div
                    className={`h-full rounded-full ${contextClasses.fill}`}
                    style={{ width: `${Math.max(2, Math.round(contextRatio * 100))}%` }}
                  />
                </div>
              ) : (
                <div className="mb-3" />
              )}

              {contextBreakdownItems.length > 0 && (
                <ContextBreakdownList
                  breakdown={contextBreakdown}
                  items={contextBreakdownItems}
                  denominator={contextBreakdownDenom}
                  className="mb-2.5"
                />
              )}

              <div className="grid grid-cols-2 gap-1.5 text-[10px]">
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1.5">
                  <div className="text-[var(--text-muted)]">Input</div>
                  <div className="font-mono text-[var(--text-primary)]">
                    {formatContextTokens(contextUsage.lastInputTokens)}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1.5">
                  <div className="text-[var(--text-muted)]">Output</div>
                  <div className="font-mono text-[var(--text-primary)]">
                    {formatContextTokens(contextUsage.lastOutputTokens)}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1.5">
                  <div className="text-[var(--text-muted)]">Cache read</div>
                  <div className="font-mono text-[var(--text-primary)]">
                    {formatContextTokens(contextUsage.lastCacheReadTokens)}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60 px-2 py-1.5">
                  <div className="text-[var(--text-muted)]">Cache write</div>
                  <div className="font-mono text-[var(--text-primary)]">
                    {formatContextTokens(contextUsage.lastCacheWriteTokens)}
                  </div>
                </div>
              </div>

              <div className="mt-2 border-t border-[var(--border-subtle)] pt-2 text-[10px] text-[var(--text-muted)]">
                Session: {formatContextTokens(contextTotalTokens)} tokens across{' '}
                {contextUsage.turnCount} turn{contextUsage.turnCount === 1 ? '' : 's'}
                {contextUsage.totalCostUsd > 0 && ` · est. ${formatUsd(contextUsage.totalCostUsd)}`}
              </div>
            </div>
          )}
        </div>

        {/* Staged Screenshot / File Attachment Chips */}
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
                    <ImagePlus className="h-4 w-4" />
                  </div>
                )}
                <div className="max-w-[140px]">
                  <div className="truncate text-[11px] font-medium">{item.filename}</div>
                  <div className="text-[10px] text-[var(--text-muted)]">
                    {item.uploading
                      ? 'Uploading…'
                      : item.error
                        ? item.error
                        : 'Ready'}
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

        {/* Main Input Box */}
        <div className="relative">
          {slashMenuOpen && (
            <div
              role="listbox"
              aria-label="Slash commands"
              className="absolute bottom-full left-0 right-0 z-30 mb-2 max-h-64 overflow-y-auto rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 shadow-2xl"
            >
              <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Slash Commands &amp; Custom Skills
              </div>
              {matchingSlashOptions.map((opt, idx) => {
                const active = idx === clampedSlashIndex;
                return (
                  <button
                    key={opt.command}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      selectSlashOption(opt);
                    }}
                    className={`flex w-full items-start justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition ${
                      active
                        ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                        : 'hover:bg-[var(--bg-elevated)]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <code className="font-mono text-xs font-semibold text-indigo-700 dark:text-indigo-400">
                          {opt.command}
                        </code>
                        <span className="truncate text-xs font-medium text-[var(--text-primary)]">
                          {opt.name}
                        </span>
                      </div>
                      {opt.description && (
                        <p className="mt-0.5 truncate text-[11px] text-[var(--text-secondary)]">
                          {opt.description}
                        </p>
                      )}
                    </div>
                    <span className="shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                      {opt.scopeLabel}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex items-end gap-2 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] p-2 focus-within:border-indigo-500">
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

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            title="Attach screenshot or file (or paste directly)"
            aria-label="Attach screenshot or file"
          >
            <ImagePlus className="h-5 w-5" />
          </button>

          <div className="grid min-w-0 flex-1 items-center">
            {!text && (
              <div
                aria-hidden="true"
                className="pointer-events-none col-start-1 row-start-1 select-none py-2 text-base leading-6 text-[var(--text-muted)] sm:text-sm sm:leading-5"
              >
                {placeholderText}
              </div>
            )}
            <textarea
              ref={textareaRef}
              rows={1}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setSlashDismissed(false);
                setSlashActiveIndex(0);
              }}
              onPaste={handlePaste}
              onKeyDown={handleKeyDown}
              placeholder={placeholderText}
              className="col-start-1 row-start-1 max-h-44 min-h-[40px] w-full resize-none bg-transparent py-2 text-base leading-6 text-[var(--text-primary)] placeholder:text-transparent focus:outline-none sm:text-sm sm:leading-5"
            />
          </div>

          {isRunning && (
            <button
              type="button"
              disabled={cancelling}
              onClick={async () => {
                setCancelling(true);
                try {
                  await onCancel();
                } finally {
                  setCancelling(false);
                }
              }}
              className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl border border-rose-600/40 dark:border-rose-500/40 bg-rose-500/15 px-3 text-xs font-medium text-rose-700 dark:text-rose-400 transition hover:bg-rose-500/25 disabled:opacity-50"
              title="Stop active or queued turn"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              <span className="hidden sm:inline">Stop</span>
            </button>
          )}

          {isRunning ? (
            <div className="relative flex shrink-0 items-center" ref={sendMenuRef}>
              <button
                type="button"
                disabled={!canSend}
                onClick={() => void handleSubmit()}
                className="inline-flex h-10 items-center gap-1.5 rounded-l-xl bg-indigo-600 pl-3 pr-2.5 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-500 active:scale-[0.98] disabled:opacity-40"
                title="Queue steering prompt (Enter)"
              >
                {sending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                <span className="whitespace-nowrap text-[11px] font-semibold">Queue / Steer</span>
              </button>
              <button
                type="button"
                disabled={!canSend}
                aria-label="Send options"
                aria-haspopup="menu"
                aria-expanded={sendMenuOpen}
                onClick={() => setSendMenuOpen((prev) => !prev)}
                className="inline-flex h-10 items-center justify-center rounded-r-xl border-l border-indigo-400/35 bg-indigo-600 px-2 text-white shadow-sm transition hover:bg-indigo-500 active:scale-[0.98] disabled:opacity-40"
                title="More send options"
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </button>

              {sendMenuOpen && (
                <div
                  role="menu"
                  aria-label="Send options"
                  className="absolute bottom-full right-0 z-30 mb-2 w-64 max-w-[calc(100vw-1.25rem)] overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] p-1.5 shadow-2xl"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleSubmit()}
                    className="flex w-full items-start justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition hover:bg-[var(--bg-elevated)]"
                  >
                    <div>
                      <div className="text-xs font-semibold text-[var(--text-primary)]">Queue</div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        Queue after current turn
                      </div>
                    </div>
                    <kbd className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      Enter
                    </kbd>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => void handleSubmit({ sendNow: true })}
                    className="flex w-full items-start justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition hover:bg-[var(--bg-elevated)]"
                  >
                    <div>
                      <div className="text-xs font-semibold text-indigo-700 dark:text-indigo-400">Send now</div>
                      <div className="text-[10px] text-[var(--text-muted)]">
                        Interrupt current turn and run immediately
                      </div>
                    </div>
                    <kbd className="shrink-0 rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      Ctrl/⌘+Enter
                    </kbd>
                  </button>
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              disabled={!canSend}
              onClick={() => void handleSubmit()}
              className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 text-xs font-medium text-white shadow-sm transition hover:bg-indigo-500 active:scale-[0.98] disabled:opacity-40"
              title="Send message"
            >
              {sending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Send className="h-4 w-4" />
              )}
            </button>
          )}
          </div>
        </div>
      </div>
    </div>
  );
}
