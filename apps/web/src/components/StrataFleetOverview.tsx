import { useState } from 'react';
import {
  Loader2,
  MemoryStick,
  Play,
  Power,
  RefreshCw,
  Settings,
  Square,
  Trash2,
  Zap,
} from 'lucide-react';
import type {
  RunnerStrataStatus,
  StrataControlAction,
  StrataInstanceDto,
  StrataRequestRecord,
  StrataTelemetrySample,
  UpdateRunnerStrataConfigInput,
} from '../api/types';
import { StrataSettingsForm } from './StrataSettingsForm';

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
            className: 'border-emerald-600/40 dark:border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
          }
        : {
            label: 'Running (Local)',
            className: 'border-amber-600/40 dark:border-amber-500/40 bg-amber-500/15 text-amber-800 dark:text-amber-300',
          };
    case 'starting':
      return {
        label: 'Starting…',
        className: 'border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300',
        spinning: true,
      };
    case 'stopping':
      return {
        label: 'Stopping…',
        className: 'border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300',
        spinning: true,
      };
    case 'misconfigured':
      return {
        label:
          strata.bindStatus === 'loopback_only' ? 'Misconfigured (Loopback only)' : 'Misconfigured',
        className: 'border-rose-600/40 dark:border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300',
      };
    case 'error':
      return {
        label: 'Error',
        className: 'border-rose-600/40 dark:border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-300',
      };
    case 'stopped':
    default:
      return {
        label: 'Stopped',
        className: 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-muted)]',
      };
  }
}

export interface StrataFleetOverviewProps {
  instances: StrataInstanceDto[];
  loading: boolean;
  error: string | null;
  latestSampleFor: (runnerId: string, instanceId: string) => StrataTelemetrySample | undefined;
  latestRequestFor: (runnerId: string, instanceId: string) => StrataRequestRecord | undefined;
  onControl: (
    runnerId: string,
    instanceId: string,
    action: StrataControlAction,
  ) => Promise<void>;
  onUpdateConfig: (
    runnerId: string,
    instanceId: string,
    input: UpdateRunnerStrataConfigInput,
  ) => Promise<void>;
  onSelect: (instance: StrataInstanceDto) => void;
  onRefresh: () => Promise<void>;
}

function MetricBar({
  label,
  valueText,
  pct,
  className,
}: {
  label: string;
  valueText: string;
  pct: number | null;
  className: string;
}) {
  return (
    <div>
      <div className="flex items-center justify-between text-[10px] text-[var(--text-muted)]">
        <span>{label}</span>
        <span className="font-mono text-[var(--text-secondary)]">{valueText}</span>
      </div>
      <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-elevated)]">
        <div
          className={`h-full rounded-full ${className}`}
          style={{ width: `${pct !== null ? Math.min(100, Math.max(0, pct)) : 0}%` }}
        />
      </div>
    </div>
  );
}

export function StrataFleetOverview({
  instances,
  loading,
  error,
  latestSampleFor,
  latestRequestFor,
  onControl,
  onUpdateConfig,
  onSelect,
  onRefresh,
}: StrataFleetOverviewProps) {
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [openSettingsKey, setOpenSettingsKey] = useState<string | null>(null);

  const runAction = async (
    instance: StrataInstanceDto,
    action: StrataControlAction,
  ) => {
    const key = `${instance.runnerId}:${instance.instanceId}:${action}`;
    setBusyKey(key);
    try {
      await onControl(instance.runnerId, instance.instanceId, action);
      await onRefresh();
    } finally {
      setBusyKey(null);
    }
  };

  const toggleAutoStart = async (instance: StrataInstanceDto) => {
    const key = `${instance.runnerId}:${instance.instanceId}:autoStart`;
    setBusyKey(key);
    try {
      await onUpdateConfig(instance.runnerId, instance.instanceId, {
        instanceId: instance.instanceId,
        autoStartEnabled: !instance.autoStartEnabled,
      });
      await onRefresh();
    } finally {
      setBusyKey(null);
    }
  };

  const changeIdleStop = async (instance: StrataInstanceDto, minutes: number) => {
    const key = `${instance.runnerId}:${instance.instanceId}:idle`;
    setBusyKey(key);
    try {
      await onUpdateConfig(instance.runnerId, instance.instanceId, {
        instanceId: instance.instanceId,
        idleStopMinutes: minutes,
      });
      await onRefresh();
    } finally {
      setBusyKey(null);
    }
  };

  if (error) {
    return (
      <div className="rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-400">
        {error}
      </div>
    );
  }

  if (instances.length === 0) {
    return null;
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-[var(--text-secondary)]">
          {instances.length} instance{instances.length === 1 ? '' : 's'} across{' '}
          {new Set(instances.map((i) => i.runnerId)).size} machine
          {new Set(instances.map((i) => i.runnerId)).size === 1 ? '' : 's'}
        </p>
        <button
          type="button"
          onClick={() => void onRefresh()}
          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)]"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {instances.map((instance) => {
          const pill = formatStrataStatePill(instance);
          const sample = latestSampleFor(instance.runnerId, instance.instanceId);
          const lastRequest = latestRequestFor(instance.runnerId, instance.instanceId);
          const decodeTps =
            sample?.decodeTokensPerSec != null && sample.decodeTokensPerSec > 0
              ? sample.decodeTokensPerSec
              : (lastRequest?.decodeTokensPerSec ?? sample?.decodeTokensPerSec ?? null);
          const prefillTps =
            sample?.prefillTokensPerSec != null && sample.prefillTokensPerSec > 0
              ? sample.prefillTokensPerSec
              : (lastRequest?.prefillTokensPerSec ?? sample?.prefillTokensPerSec ?? null);
          const gpu = sample?.gpu;
          const vramPct =
            gpu?.vramUsedMb != null && gpu?.vramTotalMb
              ? (gpu.vramUsedMb / gpu.vramTotalMb) * 100
              : null;
          const contextTokens = sample?.contextTokens ?? null;
          const contextWindow =
            sample?.contextWindowTokens ??
            instance.contextTokens ??
            instance.expectedContextTokens ??
            null;
          const contextPct =
            contextTokens != null && contextWindow ? (contextTokens / contextWindow) * 100 : null;
          const busy = busyKey?.startsWith(`${instance.runnerId}:${instance.instanceId}`) ?? false;
          const running = instance.state === 'running';

          return (
            <div
              key={`${instance.runnerId}:${instance.instanceId}`}
              role="button"
              tabIndex={0}
              onClick={() => onSelect(instance)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelect(instance);
                }
              }}
              className="cursor-pointer rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 transition hover:border-cyan-600/40 dark:hover:border-cyan-500/40 focus:outline-none focus:ring-1 focus:ring-cyan-500/50"
            >
              <div className="flex w-full items-start justify-between gap-2 text-left">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-semibold text-[var(--text-primary)]">
                      {instance.displayName ?? instance.instanceId}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${pill.className}`}
                    >
                      {pill.spinning && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
                      {pill.label}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    {instance.hostname} · port {instance.port} ·{' '}
                    {instance.preset ?? 'default preset'}
                  </div>
                </div>
                <div className="text-right">
                  <div className="font-mono text-sm font-semibold text-cyan-700 dark:text-cyan-400">
                    {decodeTps != null ? `${decodeTps.toFixed(1)} t/s` : '—'}
                  </div>
                  <div className="text-[10px] text-[var(--text-muted)]">decode</div>
                </div>
              </div>

              <div className="mt-2 truncate text-[11px] text-[var(--text-secondary)]">
                {instance.modelId ?? 'no model loaded'}
                {prefillTps != null && (
                  <span className="ml-2 font-mono text-[10px] text-[var(--text-muted)]">
                    prefill {prefillTps.toFixed(0)} t/s
                  </span>
                )}
              </div>

              <div className="mt-3 space-y-2">
                <MetricBar
                  label={gpu?.name ? `GPU · ${gpu.name}` : 'GPU'}
                  valueText={
                    gpu?.loadPct != null ? `${Math.round(gpu.loadPct)}%` : '—'
                  }
                  pct={gpu?.loadPct ?? null}
                  className="bg-cyan-500"
                />
                <MetricBar
                  label="VRAM"
                  valueText={
                    gpu?.vramUsedMb != null && gpu?.vramTotalMb != null
                      ? `${(gpu.vramUsedMb / 1024).toFixed(1)}/${(gpu.vramTotalMb / 1024).toFixed(1)} GiB`
                      : '—'
                  }
                  pct={vramPct}
                  className="bg-violet-500"
                />
                <MetricBar
                  label="Context"
                  valueText={
                    contextWindow != null
                      ? `${contextTokens != null ? `${(contextTokens / 1024).toFixed(0)}k` : '0k'} / ${(contextWindow / 1024).toFixed(0)}k`
                      : '—'
                  }
                  pct={contextPct}
                  className="bg-emerald-500"
                />
              </div>

              <div
                className="mt-3 flex flex-wrap items-center gap-1.5"
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  disabled={busy || running}
                  onClick={() => void runAction(instance, 'start')}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-600/40 dark:border-emerald-500/40 bg-emerald-500/10 px-2 py-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 transition hover:bg-emerald-500/20 disabled:opacity-40"
                >
                  <Play className="h-3 w-3" /> Start
                </button>
                <button
                  type="button"
                  disabled={busy || !running}
                  onClick={() => void runAction(instance, 'restart')}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1 text-[10px] font-semibold text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  <RefreshCw className="h-3 w-3" /> Restart
                </button>
                <button
                  type="button"
                  disabled={busy || !running}
                  onClick={() => void runAction(instance, 'stop')}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-600/40 dark:border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[10px] font-semibold text-rose-700 dark:text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-40"
                >
                  <Square className="h-3 w-3" /> Stop
                </button>
                <button
                  type="button"
                  disabled={busy || !running}
                  onClick={() => void runAction(instance, 'unload')}
                  title="Unload model from memory"
                  className="inline-flex items-center gap-1 rounded-lg border border-amber-600/40 dark:border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[10px] font-semibold text-amber-800 dark:text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-40"
                >
                  <Trash2 className="h-3 w-3" /> Unload
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void toggleAutoStart(instance)}
                  title="Auto-start on demand"
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[10px] font-semibold transition disabled:opacity-40 ${
                    instance.autoStartEnabled
                      ? 'border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300'
                      : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-muted)]'
                  }`}
                >
                  <Zap className="h-3 w-3" /> Auto-start {instance.autoStartEnabled ? 'on' : 'off'}
                </button>
                <label className="ml-auto inline-flex items-center gap-1 text-[10px] text-[var(--text-muted)]">
                  <Power className="h-3 w-3" />
                  idle
                  <select
                    value={String(instance.idleStopMinutes)}
                    disabled={busy}
                    onChange={(e) => void changeIdleStop(instance, Number(e.target.value))}
                    className="rounded-md border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-1 py-0.5 text-[10px] text-[var(--text-secondary)]"
                  >
                    {[0, 5, 10, 15, 30, 60, 120].map((minutes) => (
                      <option key={minutes} value={minutes}>
                        {minutes === 0 ? 'off' : `${minutes}m`}
                      </option>
                    ))}
                  </select>
                </label>
                <button
                  type="button"
                  aria-label={`Settings for ${instance.displayName ?? instance.instanceId}`}
                  aria-expanded={openSettingsKey === `${instance.runnerId}:${instance.instanceId}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    const key = `${instance.runnerId}:${instance.instanceId}`;
                    setOpenSettingsKey((prev) => (prev === key ? null : key));
                  }}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[10px] font-semibold transition ${
                    openSettingsKey === `${instance.runnerId}:${instance.instanceId}`
                      ? 'border-cyan-500/50 bg-cyan-500/15 text-cyan-700 dark:text-cyan-300'
                      : 'border-[var(--border-strong)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <Settings className="h-3 w-3" />
                  Settings
                </button>
              </div>

              {openSettingsKey === `${instance.runnerId}:${instance.instanceId}` && (
                <StrataSettingsForm
                  instance={instance}
                  onUpdateConfig={onUpdateConfig}
                  onControl={onControl}
                  onRefresh={onRefresh}
                  onClose={() => setOpenSettingsKey(null)}
                  compact
                />
              )}

              {instance.warnings.length > 0 && (
                <div className="mt-2 rounded-lg border border-amber-600/35 dark:border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-800 dark:text-amber-300">
                  {instance.warnings[0]}
                </div>
              )}
              {instance.lastError && (
                <div className="mt-2 rounded-lg border border-rose-600/35 dark:border-rose-500/30 bg-rose-500/10 px-2 py-1 text-[10px] text-rose-700 dark:text-rose-300">
                  {instance.lastError}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <p className="flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
        <MemoryStick className="h-3 w-3" />
        Live speed / VRAM / context metrics stream while this page is open. Click a card for the
        full Strata Monitor.
      </p>
    </div>
  );
}
