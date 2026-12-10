import { useState } from 'react';
import {
  DEFAULT_LOCAL_RUNNER_PRIORITY,
  DEFAULT_POOLED_RUNNER_PRIORITY,
  isNewerVersion,
} from '@agentmesh/shared';
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  Copy,
  Cpu,
  HardDrive,
  KeyRound,
  Laptop,
  Loader2,
  Lock,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Server,
  ShieldAlert,
  Square,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import type {
  CreateRunnerTokenResponse,
  RunnerDto,
  RunnerReleaseInfo,
  RunnerStrataStatus,
  RunnerTokenDto,
  RunnerUpdateStatus,
  StrataControlInput,
  TriggerRunnerUpdateInput,
  UpdateRunnerStrataConfigInput,
} from '../api/types';
import { formatContextTokens } from '../utils/context-usage';
import { formatRelativeTime } from '../utils/format';

export interface RunnerTokenOverridesPatch {
  labels?: string[] | null;
  priority?: number | null;
  dedicated?: boolean | null;
  agentExecution?: boolean | null;
}

export interface RunnersPanelProps {
  runners: RunnerDto[];
  onToggleAccepting?: (runnerId: string, acceptingWork: boolean) => Promise<void>;
  onRefresh?: () => Promise<void>;
  latestRelease?: RunnerReleaseInfo | null;
  onTriggerRunnerUpdate?: (runnerId: string, opts?: TriggerRunnerUpdateInput) => Promise<void>;
  onControlRunnerStrata?: (runnerId: string, input: StrataControlInput) => Promise<void>;
  onUpdateRunnerStrataConfig?: (
    runnerId: string,
    input: UpdateRunnerStrataConfigInput,
  ) => Promise<void>;
  runnerTokens?: RunnerTokenDto[];
  onCreateRunnerToken?: (name: string) => Promise<CreateRunnerTokenResponse>;
  onUpdateRunnerToken?: (
    id: string,
    input: RunnerTokenOverridesPatch,
  ) => Promise<RunnerTokenDto>;
  onDeleteRunnerToken?: (id: string) => Promise<void>;
  initialRevealedToken?: { name: string; token: string } | null;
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
const IDLE_STOP_OPTIONS = [0, 15, 30, 60, 120] as const;

export function formatStrataStatePill(strata: RunnerStrataStatus): {
  label: string;
  className: string;
  spinning?: boolean;
} {
  switch (strata.state) {
    case 'running':
      return strata.bindOk
        ? {
            label: 'Running (LAN OK)',
            className: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
          }
        : {
            label: 'Running (Local)',
            className: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
          };
    case 'starting':
      return {
        label: 'Starting…',
        className: 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300',
        spinning: true,
      };
    case 'stopping':
      return {
        label: 'Stopping…',
        className: 'border-indigo-500/40 bg-indigo-500/15 text-indigo-300',
        spinning: true,
      };
    case 'misconfigured':
      return {
        label: strata.bindStatus === 'loopback_only' ? 'Misconfigured (Loopback only)' : 'Misconfigured',
        className: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
      };
    case 'error':
      return {
        label: 'Error',
        className: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
      };
    case 'stopped':
    default:
      return {
        label: 'Stopped',
        className: 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)]',
      };
  }
}

export function formatDiskFreeMb(diskFreeMb?: number): string {
  if (diskFreeMb === undefined || !Number.isFinite(diskFreeMb)) {
    return '—';
  }
  if (diskFreeMb >= 1024) {
    return `${(diskFreeMb / 1024).toFixed(1)} GB free`;
  }
  return `${Math.round(diskFreeMb)} MB free`;
}

export function buildRunnerEnvSnippet(params: {
  name: string;
  token: string;
  wsUrl?: string;
}): string {
  const defaultWsUrl =
    typeof window !== 'undefined' && window.location
      ? `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws/runner`
      : 'wss://agents.example.com/ws/runner';
  const wsUrl = params.wsUrl ?? defaultWsUrl;
  return [
    `RUNNER_SERVER_URL=${wsUrl}`,
    `RUNNER_TOKEN=${params.token}`,
    `RUNNER_ID=${params.name}`,
    'RUNNER_ROLE=local',
    'RUNNER_LABELS=godot,windows',
    'RUNNER_WORKSPACES_ROOT=C:\\AgentMesh\\workspaces',
  ].join('\n');
}

export function RunnersPanel({
  runners,
  onToggleAccepting,
  onRefresh,
  latestRelease = null,
  onTriggerRunnerUpdate,
  onControlRunnerStrata,
  onUpdateRunnerStrataConfig,
  runnerTokens = [],
  onCreateRunnerToken,
  onUpdateRunnerToken,
  onDeleteRunnerToken,
  initialRevealedToken = null,
}: RunnersPanelProps) {
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [strataBusyId, setStrataBusyId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [newTokenName, setNewTokenName] = useState('');
  const [creatingToken, setCreatingToken] = useState(false);
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);
  const [editingTokenId, setEditingTokenId] = useState<string | null>(null);
  const [draftLabels, setDraftLabels] = useState<string[]>([]);
  const [draftPriority, setDraftPriority] = useState<string>('');
  const [draftDedicated, setDraftDedicated] = useState(false);
  const [draftAgentExecution, setDraftAgentExecution] = useState<boolean | null>(null);
  const [labelInput, setLabelInput] = useState('');
  const [savingLabelsId, setSavingLabelsId] = useState<string | null>(null);
  const [revealedToken, setRevealedToken] = useState<{ name: string; token: string } | null>(
    initialRevealedToken,
  );
  const [copiedField, setCopiedField] = useState<'token' | 'env' | null>(null);

  const startEditingLabels = (tok: RunnerTokenDto) => {
    setEditingTokenId(tok.id);
    setDraftLabels(tok.labels ? [...tok.labels] : []);
    setDraftPriority(tok.priority !== null && tok.priority !== undefined ? String(tok.priority) : '');
    setDraftDedicated(Boolean(tok.dedicated));
    setDraftAgentExecution(tok.agentExecution ?? null);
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
    void handleSaveTokenLabels(tok.id, {
      labels: merged,
      priority: priority === undefined ? tok.priority ?? null : priority,
      dedicated: draftDedicated,
      agentExecution: draftAgentExecution,
    });
  };

  const resetTokenOverrides = (tok: RunnerTokenDto) => {
    void handleSaveTokenLabels(tok.id, {
      labels: null,
      priority: null,
      dedicated: null,
      agentExecution: null,
    });
  };

  const handleToggle = async (runner: RunnerDto) => {
    if (!onToggleAccepting) return;
    setTogglingId(runner.runnerId);
    setError(null);
    try {
      await onToggleAccepting(runner.runnerId, !runner.acceptingWork);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update runner state');
      if (isRunnerDisconnectError(err)) {
        void onRefresh?.();
      }
    } finally {
      setTogglingId(null);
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

  const handleStrataControl = async (runnerId: string, input: StrataControlInput) => {
    if (!onControlRunnerStrata) return;
    setStrataBusyId(runnerId);
    setError(null);
    try {
      await onControlRunnerStrata(runnerId, input);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${input.action} Strata`);
      if (isRunnerDisconnectError(err)) {
        void onRefresh?.();
      }
    } finally {
      setStrataBusyId(null);
    }
  };

  const handleStrataConfigUpdate = async (
    runnerId: string,
    input: UpdateRunnerStrataConfigInput,
  ) => {
    if (!onUpdateRunnerStrataConfig) return;
    setStrataBusyId(runnerId);
    setError(null);
    try {
      await onUpdateRunnerStrataConfig(runnerId, input);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update Strata configuration');
      if (isRunnerDisconnectError(err)) {
        void onRefresh?.();
      }
    } finally {
      setStrataBusyId(null);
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

  const handleCreateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onCreateRunnerToken) return;
    const trimmed = newTokenName.trim();
    if (!trimmed) return;
    setCreatingToken(true);
    setError(null);
    try {
      const res = await onCreateRunnerToken(trimmed);
      setRevealedToken({ name: res.runnerToken.name, token: res.token });
      setNewTokenName('');
      setCopiedField(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create runner token');
    } finally {
      setCreatingToken(false);
    }
  };

  const handleRevokeToken = async (id: string) => {
    if (!onDeleteRunnerToken) return;
    setRevokingTokenId(id);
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

  return (
    <section
      className="space-y-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4"
      aria-label="Connected Runners"
    >
      <div>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <Server className="h-4 w-4 text-emerald-400" />
              Runners
              <span className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-2 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                {runners.length} online
              </span>
            </h3>
            <p className="text-xs text-[var(--text-secondary)]">
              Pooled cluster and local workstation runners. Local runners start paused until enabled.
            </p>
          </div>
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

        {error && (
          <div className="mb-3 flex items-center gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-400">
            <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {runners.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-4 py-5 text-center text-xs text-[var(--text-muted)]">
            No runners connected. Start the cluster runner or connect a local runner to dispatch turns.
          </div>
        ) : (
          <div className="space-y-2">
            {runners.map((runner) => {
              const isLocal = runner.role === 'local';
              const busy = togglingId === runner.runnerId;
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
              const strata = runner.strata?.installed ? runner.strata : null;
              const strataPill = strata ? formatStrataStatePill(strata) : null;
              const strataTransitioning =
                strata?.state === 'starting' || strata?.state === 'stopping';
              const strataBusy = strataBusyId === runner.runnerId || strataTransitioning;
              const strataAlerts = strata
                ? [
                    ...(strata.lastError ? [strata.lastError] : []),
                    ...strata.warnings.filter((w) => w !== strata.lastError),
                  ]
                : [];
              return (
                <div
                  key={runner.runnerId}
                  className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 px-3.5 py-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                          runner.acceptingWork ? 'bg-emerald-400' : 'bg-amber-400'
                        }`}
                        title={
                          runner.agentExecution === false
                            ? 'Online (Strata-only)'
                            : runner.acceptingWork
                              ? 'Online & accepting work'
                              : 'Online (paused)'
                        }
                      />
                      {isLocal ? (
                        <Laptop className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
                      ) : (
                        <Server className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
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
                            ? 'border-indigo-500/35 bg-indigo-500/15 text-indigo-300'
                            : 'border-emerald-500/35 bg-emerald-500/15 text-emerald-300'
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
                          className="inline-flex items-center gap-1 rounded-full border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300"
                          title="Windows desktop session is locked; computer-use screenshots and input are paused until unlocked."
                        >
                          <Lock className="h-2.5 w-2.5" />
                          Desktop Locked
                        </span>
                      )}
                      {runner.authTokenId && (
                        <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                          token:{runner.authTokenId}
                        </span>
                      )}
                      <span
                        className="rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-300"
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
                          className="rounded-md border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300"
                          title="Dedicated (label-only): only receives dispatches whose required labels match"
                        >
                          Dedicated (label-only)
                          {runner.dedicatedSource === 'token' && ' · token'}
                        </span>
                      )}
                      {runner.agentExecution === false && (
                        <span
                          className="rounded-md border border-cyan-500/40 bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-cyan-300"
                          title="Strata-only runner: hosts private Strata inference but never receives agent turns"
                        >
                          Strata-only
                          {runner.agentExecutionSource === 'token' && ' · token'}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-secondary)]">
                      <span>
                        Active turns: <strong className="text-[var(--text-primary)]">{runner.activeTurnIds.length}</strong>
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <HardDrive className="h-3 w-3 text-[var(--text-muted)]" />
                        {formatDiskFreeMb(runner.diskFreeMb)}
                      </span>
                      {runner.labels.length > 0 && (
                        <span className="inline-flex flex-wrap items-center gap-1">
                          <Tag className="h-3 w-3 text-[var(--text-muted)]" />
                          {runner.labels.map((label) => (
                            <span
                              key={label}
                              className="rounded-md border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300"
                            >
                              {label}
                            </span>
                          ))}
                          {runner.labelSource === 'token' && (
                            <span className="rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                              token override
                            </span>
                          )}
                        </span>
                      )}
                    </div>

                    {updateFailed && (
                      <div className="mt-1 flex items-center gap-1.5 text-[11px] text-rose-400">
                        <ShieldAlert className="h-3 w-3 shrink-0" />
                        <span>
                          {updateStatus.message || `Failed to update to v${updateStatus.targetVersion ?? 'latest'}`}
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {updateStatus && ACTIVE_UPDATE_STATES.has(updateStatus.state) ? (
                      <span className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-500/40 bg-indigo-500/15 px-2.5 py-1.5 text-[11px] font-medium text-indigo-300">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        <span>{formatUpdateStatusLabel(updateStatus)}</span>
                      </span>
                    ) : (
                      hasNewerRelease &&
                      onTriggerRunnerUpdate && (
                        <button
                          type="button"
                          disabled={isUpdating}
                          onClick={() => void handleTriggerUpdate(runner)}
                          className="inline-flex items-center gap-1.5 rounded-xl border border-indigo-500/40 bg-indigo-600/20 px-2.5 py-1.5 text-[11px] font-medium text-indigo-300 transition hover:bg-indigo-600/30 disabled:opacity-50"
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
                    {runner.agentExecution === false ? (
                      <span className="rounded-xl border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-300">
                        Strata-only
                      </span>
                    ) : isLocal ? (
                      <button
                        type="button"
                        role="switch"
                        aria-checked={runner.acceptingWork}
                        aria-label={`Accepting work for ${runner.hostname}`}
                        disabled={busy || isUpdating || !onToggleAccepting}
                        onClick={() => void handleToggle(runner)}
                        className={`inline-flex items-center gap-2 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium transition ${
                          runner.acceptingWork
                            ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                            : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        } disabled:opacity-50`}
                      >
                        {busy && <Loader2 className="h-3 w-3 animate-spin" />}
                        <span>{runner.acceptingWork ? 'Accepting work' : 'Paused'}</span>
                      </button>
                    ) : (
                      <span className="rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300">
                        {runner.acceptingWork ? 'Accepting work' : 'Paused'}
                      </span>
                    )}
                    </div>
                  </div>

                  {strata && strataPill && (
                    <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/80 p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                            <Cpu className="h-3.5 w-3.5 text-sky-400" />
                            Strata Local LLM
                          </span>
                          <span
                            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${strataPill.className}`}
                          >
                            {strataPill.spinning && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                            {strataPill.label}
                          </span>
                          {strata.availablePresets.length > 1 && onUpdateRunnerStrataConfig ? (
                            <select
                              aria-label={`Strata preset for ${runner.hostname}`}
                              value={strata.preset ?? ''}
                              disabled={strataBusy}
                              onChange={(e) =>
                                void handleStrataConfigUpdate(runner.runnerId, {
                                  preset: e.target.value,
                                })
                              }
                              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none disabled:opacity-50"
                            >
                              {strata.availablePresets.map((p) => (
                                <option key={p} value={p}>
                                  {p}
                                </option>
                              ))}
                            </select>
                          ) : (
                            strata.preset && (
                              <span className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                                {strata.preset}
                              </span>
                            )
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          {(strata.state === 'stopped' || strata.state === 'error') &&
                            onControlRunnerStrata && (
                              <button
                                type="button"
                                disabled={strataBusy}
                                onClick={() =>
                                  void handleStrataControl(runner.runnerId, {
                                    action: 'start',
                                    ...(strata.preset ? { preset: strata.preset } : {}),
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2 py-1 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
                              >
                                <Play className="h-3 w-3" />
                                Start
                              </button>
                            )}
                          {(strata.state === 'running' ||
                            strata.state === 'misconfigured' ||
                            strata.state === 'error') &&
                            onControlRunnerStrata && (
                              <>
                                <button
                                  type="button"
                                  disabled={strataBusy}
                                  onClick={() =>
                                    void handleStrataControl(runner.runnerId, {
                                      action: 'stop',
                                      ...(strata.preset ? { preset: strata.preset } : {}),
                                    })
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                                >
                                  <Square className="h-3 w-3" />
                                  Stop
                                </button>
                                <button
                                  type="button"
                                  disabled={strataBusy}
                                  onClick={() =>
                                    void handleStrataControl(runner.runnerId, {
                                      action: 'restart',
                                      ...(strata.preset ? { preset: strata.preset } : {}),
                                    })
                                  }
                                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface)] disabled:opacity-50"
                                >
                                  <RotateCw className="h-3 w-3" />
                                  Restart
                                </button>
                              </>
                            )}

                          {onUpdateRunnerStrataConfig && (
                            <>
                              <button
                                type="button"
                                role="switch"
                                aria-checked={strata.autoStartEnabled}
                                aria-label={`Auto-start on demand for ${runner.hostname}`}
                                disabled={strataBusy}
                                onClick={() =>
                                  void handleStrataConfigUpdate(runner.runnerId, {
                                    autoStartEnabled: !strata.autoStartEnabled,
                                  })
                                }
                                className={`inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11px] font-medium transition ${
                                  strata.autoStartEnabled
                                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25'
                                    : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                                } disabled:opacity-50`}
                              >
                                Auto-start on demand: {strata.autoStartEnabled ? 'ON' : 'OFF'}
                              </button>
                              <label className="inline-flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
                                <span>Idle auto-stop</span>
                                <select
                                  aria-label={`Idle auto-stop for ${runner.hostname}`}
                                  value={String(strata.idleStopMinutes)}
                                  disabled={strataBusy}
                                  onChange={(e) =>
                                    void handleStrataConfigUpdate(runner.runnerId, {
                                      idleStopMinutes: Number.parseInt(e.target.value, 10),
                                    })
                                  }
                                  className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1.5 py-1 text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none disabled:opacity-50"
                                >
                                  {IDLE_STOP_OPTIONS.map((mins) => (
                                    <option key={mins} value={String(mins)}>
                                      {mins === 0 ? 'Off' : `${mins}m`}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-[var(--text-secondary)]">
                        {strata.endpoints[0] && <span>{strata.endpoints[0]}</span>}
                        {strata.modelId && <span>model: {strata.modelId}</span>}
                        {strata.contextTokens != null && (
                          <span>{formatContextTokens(strata.contextTokens)} ctx</span>
                        )}
                        {strata.freeMemoryMb != null && (
                          <span>{formatDiskFreeMb(strata.freeMemoryMb)} RAM</span>
                        )}
                      </div>

                      {strataAlerts.length > 0 && (
                        <div className="space-y-1">
                          {strataAlerts.map((msg) => (
                            <div
                              key={msg}
                              className={`flex items-start gap-1.5 rounded-lg border px-2 py-1 text-[11px] ${
                                strata.state === 'misconfigured' || msg === strata.lastError
                                  ? 'border-rose-500/35 bg-rose-500/10 text-rose-300'
                                  : 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                              }`}
                            >
                              <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                              <span>{msg}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {(onCreateRunnerToken || onDeleteRunnerToken || runnerTokens.length > 0 || revealedToken) && (
        <div className="border-t border-[var(--border-subtle)] pt-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h4 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                <KeyRound className="h-3.5 w-3.5 text-indigo-400" />
                Local Runner Tokens
              </h4>
              <p className="text-[11px] text-[var(--text-muted)]">
                Issue per-machine tokens for local <code className="font-mono">.exe</code> runners instead of sharing the cluster secret. Revoking immediately disconnects that runner.
              </p>
            </div>
          </div>

          {onCreateRunnerToken && (
            <form
              onSubmit={(e) => void handleCreateToken(e)}
              className="mb-3 flex flex-wrap items-center gap-2 text-xs"
            >
              <input
                type="text"
                value={newTokenName}
                onChange={(e) => setNewTokenName(e.target.value)}
                placeholder="Machine name (e.g. win-godot-pc)"
                className="min-w-[200px] flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="submit"
                disabled={creatingToken || !newTokenName.trim()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-45"
              >
                {creatingToken ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                Create Token
              </button>
            </form>
          )}

          {revealedToken && (
            <div className="mb-3 space-y-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-emerald-300">
                  Token created for "{revealedToken.name}" — copy it now (shown once)
                </span>
                <button
                  type="button"
                  onClick={() => setRevealedToken(null)}
                  aria-label="Dismiss token"
                  className="rounded p-0.5 text-emerald-300 hover:bg-emerald-500/20"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <code className="flex-1 break-all rounded-lg border border-emerald-500/25 bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--text-primary)]">
                  {revealedToken.token}
                </code>
                <button
                  type="button"
                  onClick={() => void copyText('token', revealedToken.token)}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-[var(--bg-surface)] px-2.5 py-1.5 text-[11px] font-medium text-emerald-300 hover:bg-emerald-500/20"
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
                  <span className="text-[11px] text-emerald-200/90">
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
                        }),
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/35 bg-[var(--bg-surface)] px-2 py-1 text-[10px] font-medium text-emerald-300 hover:bg-emerald-500/20"
                  >
                    {copiedField === 'env' ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <Copy className="h-3 w-3" />
                    )}
                    {copiedField === 'env' ? 'Copied .env' : 'Copy .env'}
                  </button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-emerald-500/25 bg-[var(--bg-surface)] p-2 font-mono text-[10px] text-[var(--text-secondary)]">
                  {buildRunnerEnvSnippet({
                    name: revealedToken.name,
                    token: revealedToken.token,
                  })}
                </pre>
              </div>
            </div>
          )}

          {runnerTokens.length > 0 && (
            <div className="space-y-1.5">
              {runnerTokens.map((tok) => {
                const isEditing = editingTokenId === tok.id;
                const isSavingLabels = savingLabelsId === tok.id;
                const hasOverride = tok.labels !== null && tok.labels !== undefined;
                return (
                  <div
                    key={tok.id}
                    className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="font-medium text-[var(--text-primary)]">{tok.name}</span>
                        <span className="rounded bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                          {tok.tokenPrefix}
                        </span>
                        <span className="text-[11px] text-[var(--text-muted)]">
                          {tok.lastUsedAt
                            ? `Last used ${formatRelativeTime(tok.lastUsedAt)}${tok.lastRunnerId ? ` by ${tok.lastRunnerId}` : ''}`
                            : 'Never used'}
                        </span>
                        {hasOverride ? (
                          <span className="inline-flex flex-wrap items-center gap-1">
                            {tok.labels!.length > 0 ? (
                              tok.labels!.map((label) => (
                                <span
                                  key={label}
                                  className="rounded-md border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300"
                                >
                                  {label}
                                </span>
                              ))
                            ) : (
                              <span className="rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
                                No labels (override)
                              </span>
                            )}
                          </span>
                        ) : null}
                        {tok.priority !== null && tok.priority !== undefined && (
                          <span className="rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                            Priority {tok.priority}
                          </span>
                        )}
                        {tok.dedicated === true && (
                          <span className="rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300">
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
                            className="rounded-md border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] text-cyan-300"
                            title="Runners using this token are Strata-only: they never receive agent turns"
                          >
                            Strata-only
                          </span>
                        )}
                        {tok.agentExecution === true && (
                          <span className="rounded-md border border-cyan-500/30 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] text-cyan-300">
                            Agent execution
                          </span>
                        )}
                        {!hasOverride &&
                          (tok.priority === null ||
                            tok.priority === undefined) &&
                          tok.dedicated !== true &&
                          tok.dedicated !== false && (
                            <span className="text-[10px] text-[var(--text-muted)]">
                              Uses runner .env labels
                            </span>
                          )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {onUpdateRunnerToken && !isEditing && (
                          <button
                            type="button"
                            onClick={() => startEditingLabels(tok)}
                            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                          >
                            <Tag className="h-3 w-3 text-indigo-400" />
                            Edit overrides
                          </button>
                        )}
                        {onDeleteRunnerToken && (
                          <button
                            type="button"
                            disabled={revokingTokenId === tok.id}
                            onClick={() => void handleRevokeToken(tok.id)}
                            className="inline-flex items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[11px] font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                          >
                            {revokingTokenId === tok.id ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Trash2 className="h-3 w-3" />
                            )}
                            Revoke
                          </button>
                        )}
                      </div>
                    </div>

                    {isEditing && (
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
                                className="inline-flex items-center gap-1 rounded-md border border-indigo-500/35 bg-indigo-500/15 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300"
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
                            Agent execution
                            <select
                              value={
                                draftAgentExecution === null
                                  ? 'inherit'
                                  : draftAgentExecution
                                    ? 'on'
                                    : 'off'
                              }
                              onChange={(e) =>
                                setDraftAgentExecution(
                                  e.target.value === 'inherit'
                                    ? null
                                    : e.target.value === 'on',
                                )
                              }
                              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
                              title="Override whether runners authenticated with this token may execute agent turns. Strata-only runners never receive dispatches."
                            >
                              <option value="inherit">Inherit</option>
                              <option value="on">Agent execution</option>
                              <option value="off">Strata-only</option>
                            </select>
                          </label>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1 text-[10px] text-[var(--text-muted)]">
                            <span>Quick add:</span>
                            {SUGGESTED_TOKEN_LABELS.filter((s) => !draftLabels.includes(s)).map(
                              (s) => (
                                <button
                                  key={s}
                                  type="button"
                                  onClick={() => addDraftLabels(s)}
                                  className="rounded border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:border-indigo-500/40 hover:text-[var(--text-primary)]"
                                >
                                  + {s}
                                </button>
                              ),
                            )}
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
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
