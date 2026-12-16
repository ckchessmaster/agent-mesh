import { useState } from 'react';
import { ArrowLeft, ArrowUpCircle, FileText, Loader2, MemoryStick, RefreshCw, Trash2 } from 'lucide-react';
import { apiClient } from '../api/client';
import type {
  ClearMemoryMode,
  ClearMemoryResult,
  StrataControlAction,
  StrataInstallJobStatus,
  StrataInstanceDto,
  StrataRequestRecord,
  StrataTelemetrySample,
  UpdateRunnerStrataConfigInput,
} from '../api/types';
import { formatStrataStatePill, isStrataBusyError } from './StrataFleetOverview';
import { StrataModelsPanel } from './StrataModelsPanel';
import { StrataSettingsForm } from './StrataSettingsForm';

export interface StrataMonitorDetailProps {
  instance: StrataInstanceDto;
  allInstances?: StrataInstanceDto[];
  samples: StrataTelemetrySample[];
  requests: StrataRequestRecord[];
  activeJob?: StrataInstallJobStatus | null;
  onControl: (
    runnerId: string,
    instanceId: string,
    action: StrataControlAction,
    opts?: { model?: string; force?: boolean },
  ) => Promise<void>;
  onUpdateConfig: (
    runnerId: string,
    instanceId: string,
    input: UpdateRunnerStrataConfigInput,
  ) => Promise<void>;
  onBack: () => void;
  onRefresh: () => Promise<void>;
  onClearMemory?: (runnerId: string, mode: ClearMemoryMode) => Promise<ClearMemoryResult | void>;
}

function Sparkline({
  values,
  color,
}: {
  values: Array<number | null | undefined>;
  color: string;
}) {
  const nums = values.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) {
    return <div className="h-8 text-[10px] text-[var(--text-muted)]">collecting…</div>;
  }
  const latest = nums[nums.length - 1] ?? 0;
  if (nums.length === 1) {
    return (
      <div className="flex h-8 items-end justify-between gap-2">
        <span className="text-[10px] text-[var(--text-muted)]">collecting…</span>
        <span className="shrink-0 font-mono text-[11px] font-semibold text-[var(--text-primary)]">
          {latest >= 100 ? Math.round(latest) : latest.toFixed(1)}
        </span>
      </div>
    );
  }
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const span = max - min || 1;
  const width = 120;
  const height = 32;
  const points = values
    .map((v, idx) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) return null;
      const x = (idx / Math.max(1, values.length - 1)) * width;
      const y = height - ((v - min) / span) * (height - 4) - 2;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .filter((p): p is string => p !== null)
    .join(' ');
  return (
    <div className="flex items-end gap-2">
      <svg viewBox={`0 0 ${width} ${height}`} className="h-8 w-full" preserveAspectRatio="none">
        <polyline
          points={points}
          fill="none"
          className={color}
          strokeWidth="1.5"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </svg>
      <span className="shrink-0 font-mono text-[11px] font-semibold text-[var(--text-primary)]">
        {latest >= 100 ? Math.round(latest) : latest.toFixed(1)}
      </span>
    </div>
  );
}

function MetricCard({
  title,
  unit,
  values,
  color,
}: {
  title: string;
  unit: string;
  values: Array<number | null | undefined>;
  color: string;
}) {
  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
      <div className="mb-1 flex items-baseline justify-between">
        <span className="text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
          {title}
        </span>
        <span className="text-[10px] text-[var(--text-muted)]">{unit}</span>
      </div>
      <Sparkline values={values} color={color} />
    </div>
  );
}

function ContextDonut({ used, total }: { used: number | null; total: number | null }) {
  if (total == null || total <= 0) {
    return (
      <div className="flex h-24 items-center justify-center text-[10px] text-[var(--text-muted)]">
        no context data
      </div>
    );
  }
  const effectiveUsed = used ?? 0;
  const pct = Math.min(1, effectiveUsed / total);
  const radius = 36;
  const circumference = 2 * Math.PI * radius;
  return (
    <div className="flex flex-col items-center">
      <svg viewBox="0 0 96 96" className="h-24 w-24">
        <circle cx="48" cy="48" r={radius} fill="none" stroke="var(--bg-elevated)" strokeWidth="8" />
        <circle
          cx="48"
          cy="48"
          r={radius}
          fill="none"
          className={
            pct > 0.9
              ? 'stroke-rose-600 dark:stroke-rose-500'
              : pct > 0.7
                ? 'stroke-amber-600 dark:stroke-amber-500'
                : 'stroke-emerald-600 dark:stroke-emerald-500'
          }
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={`${(pct * circumference).toFixed(1)} ${circumference.toFixed(1)}`}
          transform="rotate(-90 48 48)"
        />
        <text
          x="48"
          y="46"
          textAnchor="middle"
          className="fill-[var(--text-primary)]"
          fontSize="16"
          fontWeight="700"
        >
          {Math.round(pct * 100)}%
        </text>
        <text x="48" y="62" textAnchor="middle" className="fill-[var(--text-muted)]" fontSize="9">
          {(effectiveUsed / 1024).toFixed(0)}k / {(total / 1024).toFixed(0)}k
        </text>
      </svg>
      <span className="mt-1 text-[10px] text-[var(--text-muted)]">Context Fill</span>
    </div>
  );
}

export function StrataMonitorDetail({
  instance,
  allInstances = [],
  samples,
  requests,
  activeJob,
  onControl,
  onUpdateConfig,
  onBack,
  onRefresh,
  onClearMemory,
}: StrataMonitorDetailProps) {
  const pill = formatStrataStatePill(instance);
  const latest = samples.length > 0 ? samples[samples.length - 1] : undefined;
  const recent = [...requests].slice(-25).reverse();

  const series = (pick: (sample: StrataTelemetrySample) => number | null | undefined) =>
    samples.slice(-90).map(pick);

  const [actionError, setActionError] = useState<string | null>(null);
  const [clearingMemory, setClearingMemory] = useState(false);
  const [confirmDeepClear, setConfirmDeepClear] = useState(false);
  const [confirmForceStop, setConfirmForceStop] = useState(false);
  const [clearFeedback, setClearFeedback] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState<string | null>(null);
  const [logsContent, setLogsContent] = useState<string>('');
  const [logsPath, setLogsPath] = useState<string | null>(null);
  const [logsTruncated, setLogsTruncated] = useState(false);

  const loadLogs = async () => {
    setLogsLoading(true);
    setLogsError(null);
    try {
      const res = await apiClient.getStrataLogs(instance.runnerId, instance.instanceId, 200);
      setLogsPath(res.logPath);
      setLogsContent(res.content);
      setLogsTruncated(res.truncated);
      if (!res.ok && res.error) {
        setLogsError(res.error);
      }
    } catch (err) {
      setLogsError(err instanceof Error ? err.message : String(err));
    } finally {
      setLogsLoading(false);
    }
  };

  const runAction = async (
    action: StrataControlAction,
    opts?: { model?: string; force?: boolean },
  ) => {
    setActionError(null);
    setConfirmForceStop(false);
    try {
      await onControl(instance.runnerId, instance.instanceId, action, opts);
      await onRefresh();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (action === 'stop' && !opts?.force && isStrataBusyError(msg)) {
        setConfirmForceStop(true);
      }
      setActionError(msg);
      await onRefresh().catch(() => undefined);
    }
  };

  const forceStop = async (disableAutoStart: boolean) => {
    setConfirmForceStop(false);
    if (disableAutoStart && instance.autoStartEnabled) {
      await onUpdateConfig(instance.runnerId, instance.instanceId, {
        instanceId: instance.instanceId,
        autoStartEnabled: false,
      });
    }
    await runAction('stop', { force: true });
  };

  const runClearMemory = async (mode: ClearMemoryMode) => {
    setClearingMemory(true);
    setConfirmDeepClear(false);
    setActionError(null);
    setClearFeedback(null);
    try {
      const res = onClearMemory
        ? await onClearMemory(instance.runnerId, mode)
        : (await apiClient.clearRunnerMemory(instance.runnerId, { mode })).result;
      if (res) {
        const freedLabel =
          res.freedMb >= 1024
            ? `${(res.freedMb / 1024).toFixed(1)} GB`
            : `${Math.max(0, Math.round(res.freedMb))} MB`;
        const afterLabel =
          res.afterFreeMb >= 1024
            ? `${(res.afterFreeMb / 1024).toFixed(1)} GB`
            : `${Math.round(res.afterFreeMb)} MB`;
        setClearFeedback(
          `Freed ${freedLabel} (${afterLabel} free)${res.warnings.length > 0 ? ` · ${res.warnings[0]}` : ''}`,
        );
      }
      await onRefresh();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearingMemory(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> Fleet Overview
        </button>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)]">
            <button
              type="button"
              disabled={clearingMemory}
              onClick={() => void runClearMemory('safe')}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-primary)] disabled:opacity-40"
            >
              {clearingMemory ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <MemoryStick className="h-3 w-3 text-cyan-600 dark:text-cyan-400" />
              )}
              Clear RAM
            </button>
            <button
              type="button"
              disabled={clearingMemory}
              onClick={() => setConfirmDeepClear((prev) => !prev)}
              className="border-l border-[var(--border-strong)] px-2 py-1 text-[10px] font-semibold text-amber-700 dark:text-amber-300 transition hover:bg-amber-500/10 disabled:opacity-40"
            >
              Deep
            </button>
          </div>
          <button
            type="button"
            onClick={() => void runAction('update')}
            className="inline-flex items-center gap-1 rounded-lg border border-indigo-600/40 bg-indigo-500/10 px-2.5 py-1 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 transition hover:bg-indigo-500/20"
          >
            <ArrowUpCircle className="h-3 w-3" /> Update PolyStrata
          </button>
          <button
            type="button"
            onClick={() => void runAction('unload')}
            disabled={instance.state !== 'running'}
            className="inline-flex items-center gap-1 rounded-lg border border-amber-600/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-semibold text-amber-800 dark:text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-40"
          >
            <Trash2 className="h-3 w-3" /> Unload
          </button>
          <button
            type="button"
            onClick={() => void runAction('restart')}
            disabled={instance.state !== 'running'}
            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-semibold text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            Restart
          </button>
          <button
            type="button"
            onClick={() => void runAction('stop')}
            disabled={instance.state === 'stopped'}
            className="rounded-lg border border-rose-600/40 dark:border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] font-semibold text-rose-700 dark:text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-40"
          >
            Stop
          </button>
        </div>
      </div>

      {confirmDeepClear && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-600/40 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-300">
          <span>
            Deep clear will close idle apps (browsers, Discord, Slack, WSL) and unload running Strata instances, then purge standby RAM.
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void runClearMemory('aggressive')}
              className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-500"
            >
              Confirm Deep Clear
            </button>
            <button
              type="button"
              onClick={() => setConfirmDeepClear(false)}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)]"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {confirmForceStop && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-600/40 bg-rose-500/10 px-3.5 py-2 text-xs text-rose-800 dark:text-rose-200">
          <span>
            PolyStrata is busy with an active inference request. Force Stop will immediately abort active request(s) and terminate the server.
            {instance.autoStartEnabled
              ? ' Auto-start is ON — new turns routed here may restart it.'
              : ''}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void forceStop(false)}
              className="rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-500"
            >
              Force Stop
            </button>
            {instance.autoStartEnabled && (
              <button
                type="button"
                onClick={() => void forceStop(true)}
                className="rounded-lg border border-rose-600/50 bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-semibold text-rose-700 dark:text-rose-200 hover:bg-rose-500/15"
              >
                Force Stop &amp; Turn Auto-start Off
              </button>
            )}
            <button
              type="button"
              onClick={() => setConfirmForceStop(false)}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)]"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {clearFeedback && (
        <div className="rounded-xl border border-cyan-600/30 bg-cyan-500/10 px-3.5 py-2 text-xs text-cyan-800 dark:text-cyan-200">
          {clearFeedback}
        </div>
      )}

      {/* State bar */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-xs">
        <span
          className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${pill.className}`}
        >
          {pill.spinning && <Loader2 className="h-3 w-3 animate-spin" />}
          {pill.label}
        </span>
        <span className="font-semibold text-[var(--text-primary)]">
          {instance.displayName ?? instance.instanceId}
        </span>
        <span className="text-[var(--text-secondary)]">{instance.hostname}</span>
        {instance.runtimeVersion && (
          <span className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
            {instance.runtimeVersion}
          </span>
        )}
        <span className="text-[var(--text-muted)]">127.0.0.1:{instance.port}</span>
        <span className="text-[var(--text-secondary)]">{instance.modelId ?? 'no model'}</span>
        <span className="text-[var(--text-muted)]">
          bind: {instance.bindStatus.replace('_', ' ')}
        </span>
        {instance.endpoints.length > 0 && (
          <span className="text-[var(--text-muted)]">{instance.endpoints[0]}</span>
        )}
        {instance.freeMemoryMb != null && (
          <span className="font-mono text-[var(--text-secondary)]">
            RAM:{' '}
            {instance.freeMemoryMb >= 1024
              ? `${(instance.freeMemoryMb / 1024).toFixed(1)} GB`
              : `${Math.round(instance.freeMemoryMb)} MB`}{' '}
            free
          </span>
        )}
      </div>

      <StrataModelsPanel
        instance={instance}
        allInstances={allInstances}
        activeJob={activeJob ?? instance.activeJob}
        onSwitchModel={(model) => runAction('switch_model', { model })}
        onRefresh={onRefresh}
      />

      <StrataSettingsForm
        instance={instance}
        onUpdateConfig={onUpdateConfig}
        onControl={onControl}
        onRefresh={onRefresh}
      />

      {/* Metric sparklines */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
        <MetricCard
          title="Decode Speed"
          unit="t/s"
          color="stroke-cyan-700 dark:stroke-cyan-400"
          values={series((s) => s.decodeTokensPerSec)}
        />
        <MetricCard
          title="Prefill Speed"
          unit="t/s"
          color="stroke-indigo-700 dark:stroke-indigo-400"
          values={series((s) => s.prefillTokensPerSec)}
        />
        <MetricCard
          title="GPU Load"
          unit="%"
          color="stroke-cyan-700 dark:stroke-cyan-400"
          values={series((s) => s.gpu?.loadPct)}
        />
        <MetricCard
          title="VRAM Used"
          unit="MiB"
          color="stroke-violet-700 dark:stroke-violet-400"
          values={series((s) => s.gpu?.vramUsedMb)}
        />
        <MetricCard
          title="GPU Temp"
          unit="°C"
          color="stroke-orange-700 dark:stroke-orange-400"
          values={series((s) => s.gpu?.tempC)}
        />
        <MetricCard
          title="Power"
          unit="W"
          color="stroke-pink-700 dark:stroke-pink-400"
          values={series((s) => s.gpu?.powerW)}
        />
        <MetricCard
          title="CPU Load"
          unit="%"
          color="stroke-emerald-700 dark:stroke-emerald-400"
          values={series((s) => s.cpuLoadPct)}
        />
        <MetricCard
          title="Memory Used"
          unit="MiB"
          color="stroke-sky-700 dark:stroke-sky-400"
          values={series((s) => s.memoryUsedMb)}
        />
      </div>

      <div className="grid grid-cols-1 gap-2 lg:grid-cols-3">
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
          <ContextDonut
            used={latest?.contextTokens ?? null}
            total={
              latest?.contextWindowTokens ??
              instance.contextTokens ??
              instance.expectedContextTokens ??
              null
            }
          />
        </div>
        <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3 lg:col-span-2">
          <div className="mb-2 text-[10px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
            Recent Requests
          </div>
          {recent.length === 0 ? (
            <p className="text-[11px] text-[var(--text-muted)]">
              No tunneled inference requests recorded yet.
            </p>
          ) : (
            <div className="max-h-56 overflow-y-auto">
              <table className="w-full text-left text-[11px]">
                <thead className="sticky top-0 bg-[var(--bg-surface)] text-[10px] uppercase text-[var(--text-muted)]">
                  <tr>
                    <th className="py-1 pr-2 font-medium">Time</th>
                    <th className="py-1 pr-2 font-medium">Path</th>
                    <th className="py-1 pr-2 font-medium">Status</th>
                    <th className="py-1 pr-2 text-right font-medium">Dur</th>
                    <th className="py-1 pr-2 text-right font-medium">In</th>
                    <th className="py-1 pr-2 text-right font-medium">Out</th>
                    <th className="py-1 text-right font-medium">Dec t/s</th>
                  </tr>
                </thead>
                <tbody className="text-[var(--text-secondary)]">
                  {recent.map((record) => (
                    <tr key={record.requestId} className="border-t border-[var(--border-subtle)]">
                      <td className="py-1 pr-2 font-mono text-[10px]">
                        {new Date(record.startedAt).toLocaleTimeString()}
                      </td>
                      <td className="max-w-32 truncate py-1 pr-2 font-mono text-[10px]">
                        {record.path}
                      </td>
                      <td className="py-1 pr-2">
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                            record.httpStatus != null && record.httpStatus < 400
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                          }`}
                        >
                          {record.error ? 'ERR' : (record.httpStatus ?? '—')}
                        </span>
                      </td>
                      <td className="py-1 pr-2 text-right font-mono text-[10px]">
                        {(record.durationMs / 1000).toFixed(1)}s
                      </td>
                      <td className="py-1 pr-2 text-right font-mono text-[10px]">
                        {record.promptTokens ?? '—'}
                      </td>
                      <td className="py-1 pr-2 text-right font-mono text-[10px]">
                        {record.outputTokens ?? '—'}
                      </td>
                      <td className="py-1 text-right font-mono text-[10px]">
                        {record.decodeTokensPerSec?.toFixed(1) ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {(instance.warnings.length > 0 || instance.lastError || actionError) && (
        <div className="space-y-1.5">
          {instance.warnings.map((warning) => (
            <div
              key={warning}
              className="rounded-lg border border-amber-600/35 dark:border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-[11px] text-amber-800 dark:text-amber-300"
            >
              {warning}
            </div>
          ))}
          {instance.lastError && (
            <div className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-rose-600/35 dark:border-rose-500/30 bg-rose-500/10 px-3 py-1.5 font-mono text-[11px] text-rose-700 dark:text-rose-300">
              {instance.lastError}
            </div>
          )}
          {actionError && actionError !== instance.lastError && (
            <div className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-rose-600/35 dark:border-rose-500/30 bg-rose-500/10 px-3 py-1.5 font-mono text-[11px] text-rose-700 dark:text-rose-300">
              {actionError}
            </div>
          )}
        </div>
      )}

      <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
            <FileText className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            <span>Server Logs</span>
            {logsPath && (
              <span className="truncate font-mono text-[10px] font-normal text-[var(--text-muted)]">
                {logsPath}
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            {logsOpen && (
              <button
                type="button"
                onClick={() => void loadLogs()}
                disabled={logsLoading}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${logsLoading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                const next = !logsOpen;
                setLogsOpen(next);
                if (next && !logsContent && !logsLoading) {
                  void loadLogs();
                }
              }}
              className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              {logsOpen ? 'Hide Logs' : 'View Server Logs'}
            </button>
          </div>
        </div>
        {logsOpen && (
          <div className="mt-2 space-y-1.5">
            {logsError && (
              <div className="rounded-lg border border-rose-600/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-700 dark:text-rose-300">
                {logsError}
              </div>
            )}
            {logsTruncated && (
              <p className="text-[10px] text-[var(--text-muted)]">
                Showing last 200 lines of the server log.
              </p>
            )}
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 font-mono text-[10px] leading-relaxed text-[var(--text-secondary)]">
              {logsLoading && !logsContent
                ? 'Loading server logs…'
                : logsContent || 'No server log output recorded yet.'}
            </pre>
          </div>
        )}
      </div>
    </div>
  );
}
