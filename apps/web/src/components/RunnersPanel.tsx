import { useEffect, useState } from 'react';
import {
  DEFAULT_LOCAL_RUNNER_PRIORITY,
  DEFAULT_POOLED_RUNNER_PRIORITY,
  isNewerVersion,
} from '@agentmesh/shared';
import type {
  HarnessSyncItemStatus,
  HarnessType,
  RunnerCapability,
  RunnerHarnessSyncStatus,
  RunnerWorkloadMode,
} from '@agentmesh/shared';
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  Copy,
  Cpu,
  Download,
  HardDrive,
  KeyRound,
  Laptop,
  Loader2,
  Lock,
  MemoryStick,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import { apiClient } from '../api/client';
import { ClearMemoryFeedback } from './ClearMemoryFeedback';
import type {
  ClearMemoryResult,
  CreateRunnerTokenResponse,
  FleetHarnessSyncResponse,
  RunnerDto,
  RunnerReleaseInfo,
  RunnerStartupStage,
  RunnerStartupStatus,
  RunnerTokenDto,
  RunnerUpdateStatus,
  TriggerHarnessSyncInput,
  TriggerHarnessSyncResponse,
  TriggerRunnerUpdateInput,
} from '../api/types';
import { formatRelativeTime } from '../utils/format';

export interface RunnerTokenOverridesPatch {
  labels?: string[] | null;
  priority?: number | null;
  dedicated?: boolean | null;
  agentExecution?: boolean | null;
  gpuInference?: boolean | null;
}

export function deriveWorkloadMode(
  agentExecution?: boolean | null,
  gpuInference?: boolean | null,
): RunnerWorkloadMode {
  if (agentExecution === false) return 'gpu';
  if (agentExecution === true && gpuInference === true) return 'both';
  if (agentExecution === true && gpuInference === false) return 'projects';
  if (gpuInference === true) return 'both';
  if (gpuInference === false) return 'projects';
  return 'auto';
}

export function workloadModeToFlags(mode: RunnerWorkloadMode): {
  agentExecution: boolean | null;
  gpuInference: boolean | null;
} {
  switch (mode) {
    case 'gpu':
      return { agentExecution: false, gpuInference: true };
    case 'projects':
      return { agentExecution: true, gpuInference: false };
    case 'both':
      return { agentExecution: true, gpuInference: true };
    case 'auto':
    default:
      return { agentExecution: null, gpuInference: null };
  }
}

export interface RunnersPanelProps {
  runners: RunnerDto[];
  bootingRunners?: RunnerStartupStatus[];
  onUpdateConcurrency?: (
    runnerId: string,
    maxConcurrentTurns: number | null,
  ) => Promise<void>;
  onRefresh?: () => Promise<void>;
  onClearMemory?: (runnerId: string) => Promise<ClearMemoryResult | void>;
  latestRelease?: RunnerReleaseInfo | null;
  onTriggerRunnerUpdate?: (runnerId: string, opts?: TriggerRunnerUpdateInput) => Promise<void>;
  onDismissRunnerUpdate?: (runnerId: string) => Promise<void>;
  onSyncRunnerHarnesses?: (
    runnerId: string,
    input?: TriggerHarnessSyncInput,
  ) => Promise<TriggerHarnessSyncResponse | void>;
  onSyncAllRunnersHarnesses?: (
    input?: TriggerHarnessSyncInput,
  ) => Promise<FleetHarnessSyncResponse | void>;
  runnerTokens?: RunnerTokenDto[];
  onCreateRunnerToken?: (
    name: string,
    options?: { agentExecution?: boolean | null; gpuInference?: boolean | null },
  ) => Promise<CreateRunnerTokenResponse>;
  onUpdateRunnerToken?: (
    id: string,
    input: RunnerTokenOverridesPatch,
  ) => Promise<RunnerTokenDto>;
  onDeleteRunnerToken?: (id: string) => Promise<void>;
  initialRevealedToken?: { name: string; token: string; workloadMode?: RunnerWorkloadMode } | null;
}

const HARNESS_BADGE_ORDER: readonly HarnessType[] = ['claude', 'codex', 'copilot', 'agy'];

const STARTUP_STAGE_LABELS: Record<RunnerStartupStage, string> = {
  initializing: 'Initializing',
  linking_state: 'Linking state',
  restoring_state: 'Restoring state',
  waiting_tailscale: 'Waiting for Tailscale',
  starting_daemon: 'Starting daemon',
  probing_clis: 'Probing CLIs',
};

function formatElapsedSince(isoTimestamp: string, nowMs: number): string {
  const startedMs = new Date(isoTimestamp).getTime();
  if (!Number.isFinite(startedMs)) return '0s';
  const totalSec = Math.max(0, Math.floor((nowMs - startedMs) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

/**
 * Compact row of CLI harness badges for a runner card: green for harnesses
 * whose CLI was detected (tooltip shows version + binary path), muted for
 * missing ones, plus an amber warning when none were detected at all.
 */
function RunnerCapabilityBadges({
  capabilities,
  syncStatus = null,
}: {
  capabilities: readonly RunnerCapability[];
  syncStatus?: RunnerHarnessSyncStatus | null;
}) {
  const available = new Map<HarnessType, RunnerCapability>();
  for (const cap of capabilities) {
    if (cap.available) available.set(cap.harness, cap);
  }
  const syncItemByHarness = new Map<string, HarnessSyncItemStatus>();
  for (const item of syncStatus?.items ?? []) {
    if (item.kind === 'harness') {
      syncItemByHarness.set(item.id, item);
    }
  }
  return (
    <span
      className="inline-flex flex-wrap items-center gap-1"
      title="CLI harnesses detected on this runner"
    >
      {HARNESS_BADGE_ORDER.map((harness) => {
        const cap = available.get(harness);
        const syncItem = syncItemByHarness.get(harness);
        if (syncItem?.state === 'installing' || syncItem?.state === 'updating') {
          return (
            <span
              key={harness}
              className="inline-flex items-center gap-1 rounded-md border border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] text-indigo-700 dark:text-indigo-300"
              title={
                syncItem.detail ||
                `${syncItem.state === 'installing' ? 'Installing' : 'Updating'} ${harness}…`
              }
            >
              <Loader2 className="h-2.5 w-2.5 animate-spin" />
              {harness}
            </span>
          );
        }
        if (cap) {
          const updatedLabel = syncItem?.lastUpdatedAt
            ? `Updated ${formatRelativeTime(syncItem.lastUpdatedAt)}`
            : null;
          const failureHint =
            syncItem?.state === 'failed' || syncItem?.state === 'unreachable'
              ? syncItem.detail || `Sync ${syncItem.state}`
              : null;
          const tooltip =
            [cap.version, cap.binaryPath, updatedLabel, failureHint]
              .filter(Boolean)
              .join(' — ') || `${harness} CLI available`;
          return (
            <span
              key={harness}
              className={`rounded-md border px-1.5 py-0.5 font-mono text-[10px] ${
                syncItem?.state === 'failed'
                  ? 'border-amber-600/45 dark:border-amber-500/45 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                  : 'border-emerald-600/35 dark:border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
              }`}
              title={tooltip}
            >
              {harness}
            </span>
          );
        }
        if (syncItem?.state === 'failed') {
          return (
            <span
              key={harness}
              className="rounded-md border border-rose-600/40 dark:border-rose-500/40 bg-rose-500/10 px-1.5 py-0.5 font-mono text-[10px] text-rose-700 dark:text-rose-400"
              title={syncItem.detail || `${harness} install failed`}
            >
              {harness}
            </span>
          );
        }
        if (syncItem?.state === 'unreachable') {
          return (
            <span
              key={harness}
              className="rounded-md border border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-800 dark:text-amber-300"
              title={syncItem.detail || `${harness} installer unreachable (network)`}
            >
              {harness}
            </span>
          );
        }
        return (
          <span
            key={harness}
            className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)] opacity-60"
            title={`${harness} CLI not detected on this runner`}
          >
            {harness}
          </span>
        );
      })}
      {available.size === 0 && (
        <span
          className="inline-flex items-center gap-1 rounded-md border border-amber-600/40 dark:border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300"
          title="No CLI harness (claude, codex, copilot, agy) was detected on this runner — install one so it can accept agent turns"
        >
          <AlertTriangle className="h-2.5 w-2.5" />
          No CLI harnesses detected
        </span>
      )}
    </span>
  );
}

const ACTIVE_UPDATE_STATES = new Set([
  'downloading',
  'verifying',
  'draining',
  'applying',
  'restarting',
]);

function formatUpdateStatusLabel(status: RunnerUpdateStatus): string {
  switch (status.state) {
    case 'downloading':
      return status.progressPct !== undefined
        ? `Downloading ${Math.round(status.progressPct)}%`
        : 'Downloading';
    case 'verifying':
      return 'Verifying';
    case 'draining':
      return 'Draining turns';
    case 'applying':
      return 'Applying';
    case 'restarting':
      return 'Restarting';
    case 'failed':
      return 'Update failed';
    default:
      return status.state;
  }
}

function isRunnerDisconnectError(err: unknown): boolean {
  const status = (err as { status?: unknown; statusCode?: unknown } | null)?.status ??
    (err as { status?: unknown; statusCode?: unknown } | null)?.statusCode;
  if (status === 404 || status === 503) {
    return true;
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('disconnected') ||
    msg.includes('not connected') ||
    msg.includes('not open') ||
    msg.includes('not found') ||
    msg.includes('offline')
  );
}

const SUGGESTED_TOKEN_LABELS = ['computer-use', 'windows', 'godot'] as const;

export function formatDiskFreeMb(diskFreeMb?: number): string {
  if (diskFreeMb === undefined || !Number.isFinite(diskFreeMb)) {
    return '—';
  }
  if (diskFreeMb >= 1024) {
    return `${(diskFreeMb / 1024).toFixed(1)} GB free`;
  }
  return `${Math.round(diskFreeMb)} MB free`;
}

export function formatRamFreeMb(freeMemoryMb?: number, totalMemoryMb?: number): string {
  if (freeMemoryMb === undefined || !Number.isFinite(freeMemoryMb)) {
    return '—';
  }
  const freeText =
    freeMemoryMb >= 1024
      ? `${(freeMemoryMb / 1024).toFixed(1)} GB`
      : `${Math.round(freeMemoryMb)} MB`;
  if (totalMemoryMb !== undefined && Number.isFinite(totalMemoryMb) && totalMemoryMb > 0) {
    const totalText =
      totalMemoryMb >= 1024
        ? `${(totalMemoryMb / 1024).toFixed(1)} GB`
        : `${Math.round(totalMemoryMb)} MB`;
    return `${freeText} / ${totalText} free`;
  }
  return `${freeText} free`;
}

export function buildRunnerEnvSnippet(params: {
  name: string;
  token: string;
  wsUrl?: string;
  workloadMode?: RunnerWorkloadMode;
}): string {
  const defaultWsUrl =
    typeof window !== 'undefined' && window.location
      ? `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws/runner`
      : 'wss://agents.example.com/ws/runner';
  const wsUrl = params.wsUrl ?? defaultWsUrl;
  const lines = [
    `RUNNER_SERVER_URL=${wsUrl}`,
    `RUNNER_TOKEN=${params.token}`,
    `RUNNER_ID=${params.name}`,
    'RUNNER_ROLE=local',
    'RUNNER_LABELS=godot,windows',
    'RUNNER_WORKSPACES_ROOT=C:\\AgentMesh\\workspaces',
  ];
  if (params.workloadMode && params.workloadMode !== 'auto') {
    lines.push(`RUNNER_WORKLOAD_MODE=${params.workloadMode}`);
  }
  if (params.workloadMode === 'gpu' || params.workloadMode === 'both') {
    lines.push('RUNNER_STRATA_DATA_DIR=E:\\AI\\LLM\\PolyStrata-data');
  }
  return lines.join('\n');
}

export function RunnersPanel({
  runners,
  bootingRunners = [],
  onUpdateConcurrency,
  onRefresh,
  onClearMemory,
  latestRelease = null,
  onTriggerRunnerUpdate,
  onDismissRunnerUpdate,
  onSyncRunnerHarnesses,
  onSyncAllRunnersHarnesses,
  runnerTokens = [],
  onCreateRunnerToken,
  onUpdateRunnerToken,
  onDeleteRunnerToken,
  initialRevealedToken = null,
}: RunnersPanelProps) {
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [dismissingUpdateId, setDismissingUpdateId] = useState<string | null>(null);
  const [syncingCliId, setSyncingCliId] = useState<string | null>(null);
  const [syncingAllClis, setSyncingAllClis] = useState(false);
  const [cliSyncNotice, setCliSyncNotice] = useState<{ ok: boolean; message: string } | null>(
    null,
  );
  const [clearingMemoryId, setClearingMemoryId] = useState<string | null>(null);
  const [clearResultById, setClearResultById] = useState<Record<string, ClearMemoryResult>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [newTokenName, setNewTokenName] = useState('');
  const [newTokenWorkload, setNewTokenWorkload] = useState<RunnerWorkloadMode>('auto');
  const [creatingToken, setCreatingToken] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [confirmingRevokeId, setConfirmingRevokeId] = useState<string | null>(null);
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);
  const [editingTokenId, setEditingTokenId] = useState<string | null>(null);
  const [draftLabels, setDraftLabels] = useState<string[]>([]);
  const [draftPriority, setDraftPriority] = useState<string>('');
  const [draftDedicated, setDraftDedicated] = useState(false);
  const [draftWorkloadMode, setDraftWorkloadMode] = useState<RunnerWorkloadMode>('auto');
  const [labelInput, setLabelInput] = useState('');
  const [savingLabelsId, setSavingLabelsId] = useState<string | null>(null);
  const [editingConcurrencyId, setEditingConcurrencyId] = useState<string | null>(null);
  const [draftConcurrency, setDraftConcurrency] = useState<string>('');
  const [savingConcurrencyId, setSavingConcurrencyId] = useState<string | null>(null);
  const [revealedToken, setRevealedToken] = useState<{
    name: string;
    token: string;
    workloadMode?: RunnerWorkloadMode;
  } | null>(initialRevealedToken);
  const [copiedField, setCopiedField] = useState<'token' | 'env' | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const createModalVisible = createModalOpen || revealedToken !== null;
  // Online runners link back to their issued token via authTokenId === token.name,
  // so every local machine appears exactly once in the unified runner list.
  const tokenByName = new Map(runnerTokens.map((tok) => [tok.name, tok]));
  const matchedTokenNames = new Set(
    runners.map((r) => r.authTokenId).filter((id): id is string => Boolean(id)),
  );
  const offlineTokens = runnerTokens.filter((tok) => !matchedTokenNames.has(tok.name));

  useEffect(() => {
    if (bootingRunners.length === 0) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [bootingRunners.length]);

  useEffect(() => {
    if (!createModalVisible) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !creatingToken) {
        closeCreateModal();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [createModalVisible, creatingToken]);

  const hasActiveCliSync = runners.some(
    (r) =>
      r.harnessSyncStatus?.state === 'running' || r.harnessSyncStatus?.state === 'deferred',
  );

  useEffect(() => {
    if (!hasActiveCliSync || !onRefresh) return;
    const timer = window.setInterval(() => {
      void onRefresh();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [hasActiveCliSync, onRefresh]);

  const startEditingLabels = (tok: RunnerTokenDto) => {
    setEditingTokenId(tok.id);
    setDraftLabels(tok.labels ? [...tok.labels] : []);
    setDraftPriority(tok.priority !== null && tok.priority !== undefined ? String(tok.priority) : '');
    setDraftDedicated(Boolean(tok.dedicated));
    setDraftWorkloadMode(deriveWorkloadMode(tok.agentExecution, tok.gpuInference));
    setLabelInput('');
    setError(null);
  };

  const addDraftLabels = (raw: string) => {
    const parts = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    setDraftLabels((prev) => {
      const next = [...prev];
      for (const p of parts) {
        if (!next.includes(p)) next.push(p);
      }
      return next;
    });
    setLabelInput('');
  };

  const handleSaveTokenLabels = async (id: string, patch: RunnerTokenOverridesPatch) => {
    if (!onUpdateRunnerToken) return;
    setSavingLabelsId(id);
    setError(null);
    try {
      await onUpdateRunnerToken(id, patch);
      setEditingTokenId(null);
      setLabelInput('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update token overrides');
    } finally {
      setSavingLabelsId(null);
    }
  };

  const parseDraftPriority = (): number | null | undefined => {
    const trimmed = draftPriority.trim();
    if (!trimmed) return null;
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed)) return undefined;
    return Math.max(0, Math.min(1000, parsed));
  };

  const saveTokenOverrides = (tok: RunnerTokenDto) => {
    const pending = labelInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const merged = Array.from(new Set([...draftLabels, ...pending]));
    const priority = parseDraftPriority();
    const { agentExecution, gpuInference } = workloadModeToFlags(draftWorkloadMode);
    void handleSaveTokenLabels(tok.id, {
      labels: merged,
      priority: priority === undefined ? tok.priority ?? null : priority,
      dedicated: draftDedicated,
      agentExecution,
      gpuInference,
    });
  };

  const resetTokenOverrides = (tok: RunnerTokenDto) => {
    void handleSaveTokenLabels(tok.id, {
      labels: null,
      priority: null,
      dedicated: null,
      agentExecution: null,
      gpuInference: null,
    });
  };

  const handleSaveConcurrency = async (runner: RunnerDto) => {
    if (!onUpdateConcurrency) return;
    const parsed = Number.parseInt(draftConcurrency.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 64) {
      setError('Max concurrent turns must be an integer between 1 and 64');
      return;
    }
    setSavingConcurrencyId(runner.runnerId);
    setError(null);
    try {
      await onUpdateConcurrency(runner.runnerId, parsed);
      setEditingConcurrencyId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update runner concurrency');
      if (isRunnerDisconnectError(err)) {
        void onRefresh?.();
      }
    } finally {
      setSavingConcurrencyId(null);
    }
  };

  const handleResetConcurrency = async (runner: RunnerDto) => {
    if (!onUpdateConcurrency) return;
    setSavingConcurrencyId(runner.runnerId);
    setError(null);
    try {
      await onUpdateConcurrency(runner.runnerId, null);
      setEditingConcurrencyId(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset runner concurrency');
      if (isRunnerDisconnectError(err)) {
        void onRefresh?.();
      }
    } finally {
      setSavingConcurrencyId(null);
    }
  };

  const handleTriggerUpdate = async (runner: RunnerDto) => {
    if (!onTriggerRunnerUpdate) return;
    setUpdatingId(runner.runnerId);
    setError(null);
    try {
      await onTriggerRunnerUpdate(runner.runnerId, {
        ...(latestRelease?.version ? { targetVersion: latestRelease.version } : {}),
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to trigger runner update');
      if (isRunnerDisconnectError(err)) {
        void onRefresh?.();
      }
    } finally {
      setUpdatingId(null);
    }
  };

  const handleDismissUpdate = async (runner: RunnerDto) => {
    if (!onDismissRunnerUpdate) return;
    setDismissingUpdateId(runner.runnerId);
    setError(null);
    try {
      await onDismissRunnerUpdate(runner.runnerId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to dismiss update error');
      if (isRunnerDisconnectError(err)) {
        void onRefresh?.();
      }
    } finally {
      setDismissingUpdateId((cur) => (cur === runner.runnerId ? null : cur));
    }
  };

  const handleClearMemory = async (runner: RunnerDto) => {
    setClearingMemoryId(runner.runnerId);
    setError(null);
    try {
      const result = onClearMemory
        ? await onClearMemory(runner.runnerId)
        : (await apiClient.clearRunnerMemory(runner.runnerId)).result;
      if (result) {
        setClearResultById((prev) => ({ ...prev, [runner.runnerId]: result }));
      }
      await onRefresh?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to clear runner memory');
      if (isRunnerDisconnectError(err)) {
        void onRefresh?.();
      }
    } finally {
      setClearingMemoryId(null);
    }
  };

  const handleRefresh = async () => {
    if (!onRefresh) return;
    setRefreshing(true);
    setError(null);
    try {
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to refresh runners');
    } finally {
      setRefreshing(false);
    }
  };

  const handleSyncRunnerClis = async (runner: RunnerDto) => {
    setSyncingCliId(runner.runnerId);
    setError(null);
    setCliSyncNotice(null);
    try {
      const res = onSyncRunnerHarnesses
        ? await onSyncRunnerHarnesses(runner.runnerId, { mode: 'update_all', force: true })
        : await apiClient.syncRunnerHarnesses(runner.runnerId, { mode: 'update_all', force: true });
      if (res) {
        if (res.deferred) {
          setCliSyncNotice({
            ok: true,
            message: `${runner.hostname}: CLI update queued while turns finish.`,
          });
        } else if (!res.ok) {
          setCliSyncNotice({
            ok: false,
            message: `${runner.hostname}: CLI sync failed${res.error ? ` — ${res.error}` : ''}`,
          });
        } else if (!res.accepted) {
          setCliSyncNotice({
            ok: true,
            message: `${runner.hostname}: ${res.error || 'CLI sync skipped on this runner.'}`,
          });
        } else if (res.status?.state === 'running') {
          setCliSyncNotice({
            ok: true,
            message: `${runner.hostname}: CLI sync started in background…`,
          });
        } else {
          setCliSyncNotice({
            ok: true,
            message: `${runner.hostname}: CLIs synced and up to date.`,
          });
        }
      }
      await onRefresh?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to sync runner CLIs');
      if (isRunnerDisconnectError(err)) {
        void onRefresh?.();
      }
    } finally {
      setSyncingCliId(null);
    }
  };

  const handleSyncAllClis = async () => {
    setSyncingAllClis(true);
    setError(null);
    setCliSyncNotice(null);
    try {
      const res = onSyncAllRunnersHarnesses
        ? await onSyncAllRunnersHarnesses({ mode: 'update_all', force: true })
        : await apiClient.syncAllRunnersHarnesses({ mode: 'update_all', force: true });
      if (res) {
        const total = res.results.length;
        const deferredCount = res.results.filter((r) => r.deferred).length;
        const runningCount = res.results.filter(
          (r) => r.ok && r.accepted && r.status?.state === 'running',
        ).length;
        const skippedCount = res.results.filter((r) => r.ok && !r.accepted).length;
        const failedCount = res.results.filter((r) => !r.ok).length;
        const completedCount =
          total - runningCount - deferredCount - skippedCount - failedCount;
        if (total === 0) {
          setCliSyncNotice({ ok: true, message: 'No agent-capable runners online to update.' });
        } else if (failedCount > 0) {
          setCliSyncNotice({
            ok: false,
            message: `CLI update: ${total - failedCount - skippedCount}/${total} accepted, ${failedCount} failed.`,
          });
        } else if (runningCount > 0 || deferredCount > 0 || skippedCount > 0) {
          const parts: string[] = [];
          if (runningCount > 0) parts.push(`${runningCount} syncing`);
          if (deferredCount > 0) parts.push(`${deferredCount} queued (busy)`);
          if (completedCount > 0) parts.push(`${completedCount} up to date`);
          if (skippedCount > 0) parts.push(`${skippedCount} skipped (auto-manage disabled)`);
          setCliSyncNotice({
            ok: true,
            message: `CLI update across ${total} runner${total === 1 ? '' : 's'}: ${parts.join(', ')}.`,
          });
        } else {
          setCliSyncNotice({
            ok: true,
            message: `Updated CLIs across ${total} runner${total === 1 ? '' : 's'}.`,
          });
        }
      }
      await onRefresh?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update CLIs across runners');
    } finally {
      setSyncingAllClis(false);
    }
  };

  const handleCreateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onCreateRunnerToken) return;
    const trimmed = newTokenName.trim();
    if (!trimmed) return;
    setCreatingToken(true);
    setError(null);
    try {
      const flags = workloadModeToFlags(newTokenWorkload);
      const res = await onCreateRunnerToken(
        trimmed,
        newTokenWorkload === 'auto' ? undefined : flags,
      );
      setRevealedToken({
        name: res.runnerToken.name,
        token: res.token,
        workloadMode: newTokenWorkload,
      });
      setNewTokenName('');
      setNewTokenWorkload('auto');
      setCopiedField(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create runner token');
    } finally {
      setCreatingToken(false);
    }
  };

  const closeCreateModal = () => {
    setCreateModalOpen(false);
    setRevealedToken(null);
    setCreatingToken(false);
    setNewTokenName('');
    setNewTokenWorkload('auto');
    setCopiedField(null);
  };

  const handleRevokeToken = async (id: string) => {
    if (!onDeleteRunnerToken) return;
    setRevokingTokenId(id);
    setConfirmingRevokeId(null);
    setError(null);
    try {
      await onDeleteRunnerToken(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke runner token');
    } finally {
      setRevokingTokenId(null);
    }
  };

  const copyText = async (field: 'token' | 'env', value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedField(field);
      setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 2000);
    } catch {
      // Clipboard API unavailable in non-HTTPS/headless context
    }
  };

  /** Inline `Revoke` button with a quick confirm step (revoking disconnects live runners). */
  const renderRevokeAction = (tok: RunnerTokenDto) => {
    if (!onDeleteRunnerToken) return null;
    if (confirmingRevokeId === tok.id) {
      return (
        <span className="inline-flex items-center gap-1.5">
          <span className="text-[10px] text-rose-700 dark:text-rose-300">
            Disconnects this runner immediately.
          </span>
          <button
            type="button"
            disabled={revokingTokenId === tok.id}
            onClick={() => void handleRevokeToken(tok.id)}
            className="inline-flex items-center gap-1 rounded-lg border border-rose-600/45 dark:border-rose-500/40 bg-rose-500/20 px-2 py-1 text-[11px] font-semibold text-rose-700 dark:text-rose-300 hover:bg-rose-500/30 disabled:opacity-50"
          >
            {revokingTokenId === tok.id ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Trash2 className="h-3 w-3" />
            )}
            Confirm revoke
          </button>
          <button
            type="button"
            disabled={revokingTokenId === tok.id}
            onClick={() => setConfirmingRevokeId(null)}
            className="rounded-lg px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
          >
            Cancel
          </button>
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={() => setConfirmingRevokeId(tok.id)}
        className="inline-flex items-center gap-1 rounded-lg border border-rose-600/35 dark:border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-700 dark:text-rose-300 hover:bg-rose-500/20"
      >
        <Trash2 className="h-3 w-3" />
        Revoke
      </button>
    );
  };

  /** Inline `Edit` button that expands the shared override editor for a token. */
  const renderEditTokenAction = (tok: RunnerTokenDto) => {
    if (!onUpdateRunnerToken || editingTokenId === tok.id) return null;
    return (
      <button
        type="button"
        onClick={() => startEditingLabels(tok)}
        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
      >
        <Tag className="h-3 w-3 text-indigo-700 dark:text-indigo-400" />
        Edit
      </button>
    );
  };

  /** Configured token overrides (labels, priority, dedicated, workload mode) as badges. */
  const renderTokenOverrideBadges = (tok: RunnerTokenDto) => {
    const hasOverride = tok.labels !== null && tok.labels !== undefined;
    const hasAnyOverride =
      hasOverride ||
      (tok.priority !== null && tok.priority !== undefined) ||
      tok.dedicated === true ||
      tok.dedicated === false ||
      tok.agentExecution !== null && tok.agentExecution !== undefined;
    return (
      <>
        {hasOverride && tok.labels!.length > 0 &&
          tok.labels!.map((label) => (
            <span
              key={label}
              className="rounded-md border border-indigo-600/35 dark:border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-700 dark:text-indigo-300"
            >
              {label}
            </span>
          ))}
        {hasOverride && tok.labels!.length === 0 && (
          <span className="rounded-md border border-amber-600/35 dark:border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-800 dark:text-amber-300">
            No labels (override)
          </span>
        )}
        {tok.priority !== null && tok.priority !== undefined && (
          <span className="rounded-md border border-sky-600/35 dark:border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-700 dark:text-sky-300">
            Priority {tok.priority}
          </span>
        )}
        {tok.dedicated === true && (
          <span className="rounded-md border border-amber-600/35 dark:border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-800 dark:text-amber-300">
            Dedicated (label-only)
          </span>
        )}
        {tok.dedicated === false && (
          <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
            Dedicated: off
          </span>
        )}
        {tok.agentExecution === false && (
          <span
            className="rounded-md border border-cyan-600/35 dark:border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] text-cyan-700 dark:text-cyan-300"
            title="Runners using this token are GPU-only: they host PolyStrata inference and never receive project agent turns"
          >
            GPU-only
          </span>
        )}
        {tok.agentExecution === true && tok.gpuInference === true && (
          <span className="rounded-md border border-cyan-600/35 dark:border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] text-cyan-700 dark:text-cyan-300">
            GPU + Projects
          </span>
        )}
        {tok.agentExecution === true && tok.gpuInference === false && (
          <span className="rounded-md border border-cyan-600/35 dark:border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] text-cyan-700 dark:text-cyan-300">
            Projects-only
          </span>
        )}
        {tok.agentExecution === true &&
          (tok.gpuInference === null || tok.gpuInference === undefined) && (
            <span className="rounded-md border border-cyan-600/35 dark:border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] text-cyan-700 dark:text-cyan-300">
              Agent execution
            </span>
          )}
        {!hasAnyOverride && (
          <span className="text-[10px] text-[var(--text-muted)]">Uses runner .env labels</span>
        )}
      </>
    );
  };

  /** Shared inline token-override editor (labels, priority, dedicated, workload mode). */
  const renderTokenOverrideEditor = (tok: RunnerTokenDto) => {
    if (editingTokenId !== tok.id) return null;
    const isSavingLabels = savingLabelsId === tok.id;
    return (
      <div className="space-y-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-2.5">
        <div className="flex flex-wrap gap-1.5">
          <input
            type="text"
            value={labelInput}
            onChange={(e) => setLabelInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ',') {
                e.preventDefault();
                addDraftLabels(labelInput);
              }
            }}
            placeholder="Add label (e.g. computer-use, windows)"
            className="min-w-[180px] flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
          />
          <button
            type="button"
            disabled={!labelInput.trim()}
            onClick={() => addDraftLabels(labelInput)}
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] disabled:opacity-45"
          >
            <Plus className="h-3 w-3" />
            Add
          </button>
        </div>

        {draftLabels.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {draftLabels.map((label) => (
              <span
                key={label}
                className="inline-flex items-center gap-1 rounded-md border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] text-indigo-700 dark:text-indigo-300"
              >
                {label}
                <button
                  type="button"
                  aria-label={`Remove token label ${label}`}
                  onClick={() =>
                    setDraftLabels((prev) => prev.filter((item) => item !== label))
                  }
                  className="rounded p-0.5 hover:bg-indigo-500/25 hover:text-white"
                >
                  <X className="h-2.5 w-2.5" />
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2.5">
          <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
            Priority
            <input
              type="number"
              min={0}
              max={1000}
              value={draftPriority}
              onChange={(e) => setDraftPriority(e.target.value)}
              placeholder={`${DEFAULT_POOLED_RUNNER_PRIORITY} pooled / ${DEFAULT_LOCAL_RUNNER_PRIORITY} local`}
              className="w-[190px] rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
              title="Higher numbers are scheduled first. Empty = use the runner's default."
            />
          </label>
          {draftPriority.trim() !== '' && (
            <button
              type="button"
              onClick={() => setDraftPriority('')}
              className="rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[10px] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
              title="Clear priority override"
            >
              Reset
            </button>
          )}
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={draftDedicated}
              onChange={(e) => setDraftDedicated(e.target.checked)}
              className="accent-amber-500"
            />
            Dedicated (label-only)
          </label>
          <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
            Workload
            <select
              aria-label="Edit token workload mode"
              value={draftWorkloadMode}
              onChange={(e) => setDraftWorkloadMode(e.target.value as RunnerWorkloadMode)}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
              title="Control whether runners using this token handle Projects, GPU inference, Both, or Auto-detect"
            >
              <option value="auto">Auto (inherit)</option>
              <option value="projects">Projects only</option>
              <option value="gpu">GPU inference only</option>
              <option value="both">Both (GPU + Projects)</option>
            </select>
          </label>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1 text-[10px] text-[var(--text-muted)]">
            <span>Quick add:</span>
            {SUGGESTED_TOKEN_LABELS.filter((s) => !draftLabels.includes(s)).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => addDraftLabels(s)}
                className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:border-indigo-600/40 dark:hover:border-indigo-500/40 hover:text-[var(--text-primary)]"
              >
                + {s}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={isSavingLabels}
              onClick={() => resetTokenOverrides(tok)}
              className="rounded-lg border border-[var(--border-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)] disabled:opacity-50"
              title="Clear all server overrides and inherit labels, priority & dedicated mode from runner .env"
            >
              Use .env
            </button>
            <button
              type="button"
              disabled={isSavingLabels}
              onClick={() => setEditingTokenId(null)}
              className="rounded-lg px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-elevated)]"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={isSavingLabels}
              onClick={() => saveTokenOverrides(tok)}
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {isSavingLabels && <Loader2 className="h-3 w-3 animate-spin" />}
              Save
            </button>
          </div>
        </div>
      </div>
    );
  };

  /** Create Runner modal: machine name + workload mode, transitioning in place to the
   *  one-time token & .env setup view once the token is issued. */
  const renderCreateRunnerModal = () => {
    if (!createModalVisible) return null;
    return (
      <div
        className="fixed inset-0 z-[60] flex items-end justify-center bg-black/75 p-0 backdrop-blur-xs sm:items-center sm:p-4"
        role="dialog"
        aria-modal="true"
        aria-label={revealedToken ? `Runner token for ${revealedToken.name}` : 'Create runner'}
        onClick={() => {
          if (!creatingToken) closeCreateModal();
        }}
      >
        <div
          className="flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)] shadow-2xl sm:rounded-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3 sm:px-5">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-700 dark:text-indigo-400">
                {revealedToken ? (
                  <KeyRound className="h-4 w-4" />
                ) : (
                  <Plus className="h-4 w-4" />
                )}
              </div>
              <div className="min-w-0">
                <h3 className="truncate text-sm font-semibold text-[var(--text-primary)]">
                  {revealedToken ? `Runner token for "${revealedToken.name}"` : 'Create Runner'}
                </h3>
                <p className="text-[11px] text-[var(--text-muted)]">
                  {revealedToken
                    ? 'Copy the token & .env now — the token is shown only once.'
                    : 'Issue a per-machine token for a local .exe runner instead of sharing the cluster secret.'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                if (!creatingToken) closeCreateModal();
              }}
              aria-label="Close create runner modal"
              disabled={creatingToken}
              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 sm:p-5">
            {error && (
              <div className="flex items-center gap-2 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
                <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            {revealedToken ? (
              <div className="space-y-3 text-xs">
                <div className="flex items-center gap-2 rounded-xl border border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 px-3 py-2 font-semibold text-emerald-700 dark:text-emerald-300">
                  <Check className="h-3.5 w-3.5 shrink-0" />
                  Token created for "{revealedToken.name}" — copy it now (shown once)
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <code className="flex-1 break-all rounded-lg border border-emerald-600/35 dark:border-emerald-500/25 bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)]">
                    {revealedToken.token}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copyText('token', revealedToken.token)}
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-600/35 dark:border-emerald-500/35 bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20"
                  >
                    {copiedField === 'token' ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    {copiedField === 'token' ? 'Copied' : 'Copy token'}
                  </button>
                </div>
                <div className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] text-[var(--text-secondary)]">
                      Sample <code className="font-mono">.env</code> next to{' '}
                      <code className="font-mono">agentmesh-runner-win32-x64.exe</code>:
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        void copyText(
                          'env',
                          buildRunnerEnvSnippet({
                            name: revealedToken.name,
                            token: revealedToken.token,
                            workloadMode: revealedToken.workloadMode,
                          }),
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-lg border border-emerald-600/35 dark:border-emerald-500/35 bg-[var(--bg-surface)] px-2 py-1 text-[10px] font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/20"
                    >
                      {copiedField === 'env' ? (
                        <Check className="h-3 w-3" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                      {copiedField === 'env' ? 'Copied .env' : 'Copy .env'}
                    </button>
                  </div>
                  <pre className="overflow-x-auto rounded-lg border border-emerald-600/35 dark:border-emerald-500/25 bg-[var(--bg-surface)] p-2 font-mono text-[10px] text-[var(--text-secondary)]">
                    {buildRunnerEnvSnippet({
                      name: revealedToken.name,
                      token: revealedToken.token,
                      workloadMode: revealedToken.workloadMode,
                    })}
                  </pre>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    On Windows, <code className="font-mono">agentmesh-runner-win32-x64.exe</code>{' '}
                    automatically registers a logon auto-start task on first run (set{' '}
                    <code className="font-mono">RUNNER_AUTO_START=false</code> or run{' '}
                    <code className="font-mono">--uninstall-autostart</code> to disable).
                  </p>
                </div>
              </div>
            ) : (
              <form
                onSubmit={(e) => void handleCreateToken(e)}
                className="space-y-3 text-xs"
              >
                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                    Machine name
                  </span>
                  <input
                    type="text"
                    autoFocus
                    value={newTokenName}
                    onChange={(e) => setNewTokenName(e.target.value)}
                    placeholder="e.g. win-godot-pc"
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-2 font-mono text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                    Workload mode
                  </span>
                  <select
                    aria-label="New runner workload mode"
                    value={newTokenWorkload}
                    onChange={(e) => setNewTokenWorkload(e.target.value as RunnerWorkloadMode)}
                    className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-2 text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                  >
                    <option value="auto">Auto (detect GPU)</option>
                    <option value="projects">Projects only</option>
                    <option value="gpu">GPU inference only</option>
                    <option value="both">Both (GPU + Projects)</option>
                  </select>
                </label>
                <p className="text-[11px] text-[var(--text-muted)]">
                  The token is shown once after creation. Revoking it immediately disconnects
                  that runner.
                </p>
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={creatingToken || !newTokenName.trim()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-45"
                  >
                    {creatingToken ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Plus className="h-3.5 w-3.5" />
                    )}
                    Create Runner
                  </button>
                </div>
              </form>
            )}
          </div>

          {revealedToken && (
            <div className="safe-bottom flex justify-end border-t border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-3 sm:px-5">
              <button
                type="button"
                onClick={closeCreateModal}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500"
              >
                <Check className="h-3.5 w-3.5" />
                Done
              </button>
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <section
      className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
      aria-label="Connected Runners"
    >
      <div>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <Server className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
              Runners
              <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                {runners.length} online
              </span>
              {bootingRunners.length > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                  {bootingRunners.length} starting
                </span>
              )}
              {offlineTokens.length > 0 && (
                <span
                  className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-muted)]"
                  title="Local runner tokens issued but not currently connected"
                >
                  {offlineTokens.length} offline
                </span>
              )}
            </h3>
            <p className="text-xs text-[var(--text-secondary)]">
              Pooled cluster and local workstation runners.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {onCreateRunnerToken && (
              <button
                type="button"
                onClick={() => {
                  setCreateModalOpen(true);
                  setError(null);
                }}
                title="Issue a new local runner token for a machine that isn't connected yet"
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500"
              >
                <Plus className="h-3 w-3" />
                Create Runner
              </button>
            )}
            {runners.some((r) => r.agentExecution !== false) && (
              <button
                type="button"
                disabled={syncingAllClis}
                onClick={() => void handleSyncAllClis()}
                title="Install missing CLIs and update harnesses & companions across all online agent runners"
                className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 px-2.5 py-1.5 text-xs font-medium text-indigo-700 dark:text-indigo-300 hover:bg-indigo-500/20 disabled:opacity-50"
              >
                {syncingAllClis ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Download className="h-3 w-3" />
                )}
                Update All CLIs
              </button>
            )}
            {onRefresh && (
              <button
                type="button"
                disabled={refreshing}
                onClick={() => void handleRefresh()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            )}
          </div>
        </div>

        {cliSyncNotice && (
          <div
            className={`mb-3 flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
              cliSyncNotice.ok
                ? 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                : 'border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-400'
            }`}
          >
            <span>{cliSyncNotice.message}</span>
            <button
              type="button"
              onClick={() => setCliSyncNotice(null)}
              className="rounded p-0.5 opacity-75 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {error && (
          <div className="mb-3 flex items-center gap-2 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-400">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {bootingRunners.length > 0 && (
          <div className="mb-3 space-y-2">
            {bootingRunners.map((boot) => {
              const pct = Math.max(0, Math.min(100, Math.round(boot.progressPct ?? 10)));
              return (
                <div
                  key={`booting-${boot.runnerId}`}
                  className="space-y-2 rounded-xl border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/5 px-3.5 py-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-indigo-600 dark:text-indigo-400" />
                      <span className="font-semibold text-[var(--text-primary)]">
                        {boot.runnerId}
                      </span>
                      {boot.hostname && boot.hostname !== boot.runnerId && (
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">
                          ({boot.hostname})
                        </span>
                      )}
                      <span className="rounded-full border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                        Starting up
                      </span>
                      <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {STARTUP_STAGE_LABELS[boot.stage] ?? boot.stage}
                      </span>
                      {boot.version && (
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          v{boot.version}
                        </span>
                      )}
                    </div>
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      {pct}% · {formatElapsedSince(boot.startedAt, nowMs)}
                    </span>
                  </div>
                  {boot.detail && (
                    <div className="text-[11px] text-[var(--text-secondary)]">{boot.detail}</div>
                  )}
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
                    <div
                      className="h-full rounded-full bg-indigo-500 transition-all duration-300"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {runners.length === 0 && bootingRunners.length === 0 && offlineTokens.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-5 text-center text-xs text-[var(--text-muted)]">
            No runners connected. Start the cluster runner or connect a local runner to dispatch turns.
          </div>
        ) : (
          <div className="space-y-2">
            {runners.map((runner) => {
              const isLocal = runner.role === 'local';
              const matchedToken = runner.authTokenId
                ? tokenByName.get(runner.authTokenId) ?? null
                : null;
              const updateStatus = runner.updateStatus ?? null;
              const isUpdating =
                updatingId === runner.runnerId ||
                Boolean(updateStatus && ACTIVE_UPDATE_STATES.has(updateStatus.state));
              const runnerTarget = `${runner.platform}-${runner.arch ?? 'x64'}`.toLowerCase();
              const hasMatchingAsset = Boolean(
                latestRelease &&
                  latestRelease.assets.some((a) => a.target.toLowerCase() === runnerTarget),
              );
              const hasNewerRelease = Boolean(
                runner.selfUpdateSupported &&
                  latestRelease &&
                  hasMatchingAsset &&
                  isNewerVersion(latestRelease.version, runner.version),
              );
              const updateFailed = updateStatus?.state === 'failed';
              return (
                <div
                  key={runner.runnerId}
                  className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-3.5 py-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="inline-block h-2 w-2 shrink-0 rounded-full bg-emerald-400"
                        title={
                          runner.agentExecution === false
                            ? 'Online (Strata-only)'
                            : 'Online'
                        }
                      />
                      {isLocal ? (
                        <Laptop className="h-3.5 w-3.5 shrink-0 text-indigo-700 dark:text-indigo-400" />
                      ) : (
                        <Server className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" />
                      )}
                      <span className="font-semibold text-[var(--text-primary)]">
                        {runner.hostname}
                      </span>
                      {runner.runnerId !== runner.hostname && (
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">
                          ({runner.runnerId})
                        </span>
                      )}
                      <span
                        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                          isLocal
                            ? 'border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                            : 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        }`}
                      >
                        {runner.role}
                      </span>
                      <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {runner.platform}
                      </span>
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        v{runner.version}
                      </span>
                      {runner.desktopLocked && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full border border-amber-600/40 dark:border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300"
                          title="Windows desktop session is locked; computer-use screenshots and input are paused until unlocked."
                        >
                          <Lock className="h-2.5 w-2.5" />
                          Desktop Locked
                        </span>
                      )}
                      {runner.stagedBinary === true && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full border border-amber-600/40 dark:border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300"
                          title={`Self-update is blocked while running from temporary staged binary${runner.execPath ? `: ${runner.execPath}` : ''}. Repoint the runner/scheduled task to the canonical executable path.`}
                        >
                          <AlertTriangle className="h-2.5 w-2.5" />
                          Staged Binary
                        </span>
                      )}
                      {matchedToken && (
                        <span
                          className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]"
                          title={`Local runner token ${matchedToken.name}`}
                        >
                          {matchedToken.tokenPrefix}
                        </span>
                      )}
                      {!matchedToken && runner.authTokenId && (
                        <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          token:{runner.authTokenId}
                        </span>
                      )}
                      <span
                        className="rounded-md border border-sky-600/35 dark:border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-700 dark:text-sky-300"
                        title={`Scheduling priority ${runner.priority}${
                          runner.prioritySource === 'token'
                            ? ' (token override)'
                            : ` (runner default for ${runner.role})`
                        } — higher numbers are scheduled first`}
                      >
                        Priority {runner.priority}
                        {runner.prioritySource === 'token' && ' · token'}
                      </span>
                      {runner.dedicated && (
                        <span
                          className="rounded-md border border-amber-600/40 dark:border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300"
                          title="Dedicated (label-only): only receives dispatches whose required labels match"
                        >
                          Dedicated (label-only)
                          {runner.dedicatedSource === 'token' && ' · token'}
                        </span>
                      )}
                      {runner.agentExecution === false && (
                        <span
                          className="rounded-md border border-cyan-600/40 dark:border-cyan-500/40 bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-700 dark:text-cyan-300"
                          title="GPU inference only: hosts PolyStrata inference and never receives project agent turns"
                        >
                          GPU-only
                          {runner.agentExecutionSource === 'token' && ' · token'}
                        </span>
                      )}
                      {runner.agentExecution !== false && runner.gpuInference && (
                        <span
                          className="rounded-md border border-cyan-600/35 dark:border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-700 dark:text-cyan-300"
                          title="Handles both GPU PolyStrata inference and project agent turns"
                        >
                          GPU + Projects
                          {runner.gpuInferenceSource === 'token' && ' · token'}
                        </span>
                      )}
                      {runner.agentExecution !== false && runner.gpuInference === false && runner.gpuInferenceSource === 'token' && (
                        <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                          Projects-only · token
                        </span>
                      )}
                      {(runner.gpus ?? []).map((gpu, idx) => (
                        <span
                          key={`${gpu.name}-${idx}`}
                          className="inline-flex items-center gap-1 rounded-md border border-violet-600/35 dark:border-violet-500/30 bg-violet-500/10 px-1.5 py-0.5 font-mono text-[10px] text-violet-700 dark:text-violet-300"
                        >
                          <Cpu className="h-2.5 w-2.5" />
                          {gpu.name}
                          {gpu.vramMb != null && ` · ${Math.round(gpu.vramMb / 1024)} GB`}
                        </span>
                      ))}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)]">
                      <span className="inline-flex items-center gap-1.5">
                        <span>
                          Active turns:{' '}
                          <strong className="text-[var(--text-primary)]">
                            {runner.activeTurnIds.length}
                            {runner.maxConcurrentTurns != null ? ` / ${runner.maxConcurrentTurns}` : ''}
                          </strong>
                        </span>
                        {(runner.queuedTurns ?? 0) > 0 && (
                          <span className="rounded-md border border-amber-600/35 dark:border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300">
                            {runner.queuedTurns} queued
                          </span>
                        )}
                        {runner.maxConcurrentTurnsSource === 'server' && (
                          <span
                            className="rounded-md border border-sky-600/35 dark:border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[10px] text-sky-700 dark:text-sky-300"
                            title={
                              runner.reportedMaxConcurrentTurns != null
                                ? `Server override (runner default: ${runner.reportedMaxConcurrentTurns})`
                                : 'Server concurrency override'
                            }
                          >
                            server override
                          </span>
                        )}
                        {onUpdateConcurrency && runner.agentExecution !== false && (
                          editingConcurrencyId === runner.runnerId ? (
                            <span className="inline-flex items-center gap-1">
                              <input
                                type="number"
                                min={1}
                                max={64}
                                aria-label={`Max concurrent turns for ${runner.hostname}`}
                                value={draftConcurrency}
                                onChange={(e) => setDraftConcurrency(e.target.value)}
                                className="w-14 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[11px] text-[var(--text-primary)]"
                              />
                              <button
                                type="button"
                                disabled={savingConcurrencyId === runner.runnerId}
                                onClick={() => void handleSaveConcurrency(runner)}
                                className="rounded-lg border border-emerald-600/40 bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
                              >
                                Save
                              </button>
                              {runner.maxConcurrentTurnsSource === 'server' && (
                                <button
                                  type="button"
                                  disabled={savingConcurrencyId === runner.runnerId}
                                  onClick={() => void handleResetConcurrency(runner)}
                                  className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
                                >
                                  Reset
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={savingConcurrencyId === runner.runnerId}
                                onClick={() => setEditingConcurrencyId(null)}
                                className="rounded-lg px-1.5 py-0.5 text-[10px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              >
                                Cancel
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              aria-label={`Edit concurrency for ${runner.hostname}`}
                              onClick={() => {
                                setEditingConcurrencyId(runner.runnerId);
                                setDraftConcurrency(
                                  String(runner.maxConcurrentTurns ?? 8),
                                );
                              }}
                              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            >
                              Limit
                            </button>
                          )
                        )}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <HardDrive className="h-3 w-3 text-[var(--text-muted)]" />
                        {formatDiskFreeMb(runner.diskFreeMb)}
                      </span>
                      <span
                        className="inline-flex items-center gap-1"
                        title="System RAM available on this runner"
                      >
                        <MemoryStick className="h-3 w-3 text-[var(--text-muted)]" />
                        RAM: {formatRamFreeMb(runner.freeMemoryMb, runner.totalMemoryMb)}
                      </span>
                      {runner.labels.length > 0 && (
                        <span className="inline-flex flex-wrap items-center gap-1">
                          <Tag className="h-3 w-3 text-[var(--text-muted)]" />
                          {runner.labels.map((label) => (
                            <span
                              key={label}
                              className="rounded-md border border-indigo-600/35 dark:border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-700 dark:text-indigo-300"
                            >
                              {label}
                            </span>
                          ))}
                          {runner.labelSource === 'token' && (
                            <span className="rounded-md border border-amber-600/35 dark:border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-800 dark:text-amber-300">
                              token override
                            </span>
                          )}
                        </span>
                      )}
                      {runner.agentExecution !== false && (
                        <>
                          <RunnerCapabilityBadges
                            capabilities={runner.capabilities ?? []}
                            syncStatus={runner.harnessSyncStatus ?? null}
                          />
                          {runner.harnessSyncStatus?.state === 'running' && (
                            <span className="inline-flex items-center gap-1 rounded-md border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                              <Loader2 className="h-2.5 w-2.5 animate-spin" />
                              Syncing {runner.harnessSyncStatus.currentTarget ?? 'CLIs'}…
                            </span>
                          )}
                          {runner.harnessSyncStatus?.state === 'deferred' && (
                            <span
                              className="inline-flex items-center gap-1 rounded-md border border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:text-amber-300"
                              title={
                                runner.harnessSyncStatus.reason === 'active_turns'
                                  ? 'Waiting for active turns to finish before installing/updating CLIs'
                                  : 'CLI update queued'
                              }
                            >
                              CLI update queued
                            </span>
                          )}
                          {(runner.harnessSyncStatus?.items ?? [])
                            .filter(
                              (item) =>
                                item.kind === 'companion' &&
                                (item.state === 'installing' || item.state === 'updating'),
                            )
                            .map((item) => (
                              <span
                                key={`comp-sync-${item.id}`}
                                className="inline-flex items-center gap-1 rounded-md border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] text-indigo-700 dark:text-indigo-300"
                              >
                                <Loader2 className="h-2.5 w-2.5 animate-spin" />
                                {item.state === 'installing' ? 'Installing' : 'Updating'} {item.name}…
                              </span>
                            ))}
                          {(runner.harnessSyncStatus?.items ?? [])
                            .filter((item) => item.kind === 'companion' && item.state === 'unreachable')
                            .map((item) => (
                              <span
                                key={`comp-unreach-${item.id}`}
                                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]"
                                title={
                                  [
                                    item.detail,
                                    item.nextRetryAt
                                      ? `Next retry ${formatRelativeTime(item.nextRetryAt)}`
                                      : null,
                                  ]
                                    .filter(Boolean)
                                    .join(' · ') || 'Companion endpoint unreachable from this runner'
                                }
                              >
                                {item.name} unreachable (network)
                              </span>
                            ))}
                        </>
                      )}
                    </div>

                    {runner.stagedBinary === true && (
                      <div className="mt-1 flex items-center gap-1.5 text-[11px] text-amber-800 dark:text-amber-300">
                        <AlertTriangle className="h-3 w-3 shrink-0" />
                        <span className="truncate" title={runner.execPath}>
                          Running from temporary staged binary
                          {runner.execPath ? (
                            <>
                              {' '}
                              <code className="font-mono text-[10px]">{runner.execPath}</code>
                            </>
                          ) : null}
                          . Repoint the runner/scheduled task to the canonical executable path to enable self-update.
                        </span>
                      </div>
                    )}

                    {updateFailed && (
                      <div className="mt-1 flex items-center gap-1.5 text-[11px] text-rose-700 dark:text-rose-400">
                        <ShieldAlert className="h-3 w-3 shrink-0" />
                        <span>
                          {updateStatus.message || `Failed to update to v${updateStatus.targetVersion ?? 'latest'}`}
                        </span>
                        {onDismissRunnerUpdate && (
                          <button
                            type="button"
                            aria-label="Dismiss update error"
                            disabled={dismissingUpdateId === runner.runnerId}
                            onClick={() => void handleDismissUpdate(runner)}
                            className="ml-1 inline-flex items-center rounded px-1 py-0.5 text-[10px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50 dark:text-rose-300 dark:hover:bg-rose-900/40"
                          >
                            Dismiss
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {runner.agentExecution !== false && (
                      <button
                        type="button"
                        disabled={syncingCliId === runner.runnerId}
                        onClick={() => void handleSyncRunnerClis(runner)}
                        title="Install missing harnesses and update CLIs & companions on this runner"
                        className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
                      >
                        {syncingCliId === runner.runnerId ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <Download className="h-3 w-3 text-indigo-600 dark:text-indigo-400" />
                        )}
                        <span>Sync CLIs</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={clearingMemoryId === runner.runnerId}
                      onClick={() => void handleClearMemory(runner)}
                      title="Deep reclaim: closes idle apps/WSL and trims working sets. Strata, AgentMesh, and active sessions are always protected."
                      className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-50"
                    >
                      {clearingMemoryId === runner.runnerId ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <MemoryStick className="h-3 w-3 text-cyan-600 dark:text-cyan-400" />
                      )}
                      <span>Clear RAM</span>
                    </button>
                    {updateStatus && ACTIVE_UPDATE_STATES.has(updateStatus.state) ? (
                      <span className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1.5 text-[11px] font-medium text-indigo-700 dark:text-indigo-300">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span>{formatUpdateStatusLabel(updateStatus)}</span>
                      </span>
                    ) : (
                      hasNewerRelease &&
                      onTriggerRunnerUpdate && (
                        <button
                          type="button"
                          disabled={isUpdating || runner.stagedBinary === true}
                          title={
                            runner.stagedBinary === true
                              ? `Self-update disabled: runner is running from temporary staged binary${runner.execPath ? ` "${runner.execPath}"` : ''}. Repoint the runner/scheduled task to the canonical executable path.`
                              : undefined
                          }
                          onClick={() => void handleTriggerUpdate(runner)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-600/20 px-2.5 py-1.5 text-[11px] font-medium text-indigo-700 dark:text-indigo-300 transition hover:bg-indigo-600/30 disabled:opacity-50"
                        >
                          <ArrowUpCircle className="h-3 w-3" />
                          <span>
                            {updateFailed
                              ? `Retry v${latestRelease!.version}`
                              : `Update to v${latestRelease!.version}`}
                          </span>
                        </button>
                      )
                    )}
                    {runner.agentExecution === false && (
                      <span className="rounded-xl border border-cyan-600/35 dark:border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-700 dark:text-cyan-300">
                        GPU-only
                      </span>
                    )}
                    {matchedToken && (
                      <>
                        {renderEditTokenAction(matchedToken)}
                        {renderRevokeAction(matchedToken)}
                      </>
                    )}
                    </div>
                  </div>
                  {matchedToken && renderTokenOverrideEditor(matchedToken)}
                  {clearResultById[runner.runnerId] && (
                    <ClearMemoryFeedback
                      result={clearResultById[runner.runnerId]!}
                      totalMemoryMb={runner.totalMemoryMb}
                      onDismiss={() =>
                        setClearResultById((prev) => {
                          const next = { ...prev };
                          delete next[runner.runnerId];
                          return next;
                        })
                      }
                    />
                  )}
                </div>
              );
            })}
            {offlineTokens.map((tok) => {
              return (
                <div
                  key={`offline-token-${tok.id}`}
                  className="space-y-2 rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-elevated)]/30 px-3.5 py-2.5 text-xs opacity-90"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span
                        className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--text-muted)] opacity-60"
                        title={
                          tok.lastUsedAt
                            ? 'Token issued but this runner is not connected'
                            : 'Token issued but this runner has never connected'
                        }
                      />
                      <Laptop className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      <span className="font-semibold text-[var(--text-secondary)]">
                        {tok.name}
                      </span>
                      <span className="rounded-full border border-indigo-600/30 dark:border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-indigo-700/80 dark:text-indigo-300/80">
                        local
                      </span>
                      <span
                        className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 text-[10px] font-semibold text-[var(--text-muted)]"
                        title="No online runner is currently using this token"
                      >
                        {tok.lastUsedAt ? 'Offline' : 'Never connected'}
                      </span>
                      <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {tok.tokenPrefix}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {renderEditTokenAction(tok)}
                      {renderRevokeAction(tok)}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)]">
                    <span>
                      {tok.lastUsedAt
                        ? `Last used ${formatRelativeTime(tok.lastUsedAt)}${tok.lastRunnerId ? ` by ${tok.lastRunnerId}` : ''}`
                        : 'Never used'}
                    </span>
                    {renderTokenOverrideBadges(tok)}
                  </div>
                  {renderTokenOverrideEditor(tok)}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {renderCreateRunnerModal()}
    </section>
  );
}
