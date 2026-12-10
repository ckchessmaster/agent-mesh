import { useEffect, useState } from 'react';
import { Loader2, RotateCcw, Save, X } from 'lucide-react';
import type {
  StrataControlAction,
  StrataInstanceDto,
  UpdateRunnerStrataConfigInput,
} from '../api/types';

export interface StrataSettingsFormProps {
  instance: StrataInstanceDto;
  onUpdateConfig: (
    runnerId: string,
    instanceId: string,
    input: UpdateRunnerStrataConfigInput,
  ) => Promise<void>;
  onControl: (
    runnerId: string,
    instanceId: string,
    action: StrataControlAction,
  ) => Promise<void>;
  onRefresh: () => Promise<void>;
  onClose?: () => void;
  compact?: boolean;
}

const CONTEXT_CHIPS: Array<{ label: string; tokens: number | null }> = [
  { label: 'Preset default', tokens: null },
  { label: '64k', tokens: 65_536 },
  { label: '128k', tokens: 131_072 },
  { label: '256k', tokens: 262_144 },
  { label: '512k', tokens: 524_288 },
];

const IDLE_STOP_OPTIONS = [0, 5, 10, 15, 30, 60, 120] as const;

function parseContextInput(raw: string): number | null | 'invalid' {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  const suffixMatch = /^(\d+(?:\.\d+)?)\s*([km])$/.exec(trimmed);
  if (suffixMatch) {
    const num = Number.parseFloat(suffixMatch[1]!);
    const mult = suffixMatch[2] === 'm' ? 1024 * 1024 : 1024;
    const val = Math.round(num * mult);
    return val >= 1024 && val <= 2_097_152 ? val : 'invalid';
  }
  if (/^\d+$/.test(trimmed)) {
    const val = Number.parseInt(trimmed, 10);
    return val >= 1024 && val <= 2_097_152 ? val : 'invalid';
  }
  return 'invalid';
}

function formatContextInput(tokens: number | null | undefined): string {
  if (tokens == null) return '';
  if (tokens % 1024 === 0) {
    return `${tokens / 1024}k`;
  }
  return String(tokens);
}

export function StrataSettingsForm({
  instance,
  onUpdateConfig,
  onControl,
  onRefresh,
  onClose,
  compact = false,
}: StrataSettingsFormProps) {
  const availableModels = instance.availableModels ?? [];
  const availablePresets = instance.availablePresets ?? [];

  const [preset, setPreset] = useState<string>(instance.preset ?? '');
  const [modelSelect, setModelSelect] = useState<string>(() => {
    const cur = instance.configuredModel ?? null;
    if (!cur) return '';
    return availableModels.includes(cur) ? cur : '__custom__';
  });
  const [customModel, setCustomModel] = useState<string>(() => {
    const cur = instance.configuredModel ?? null;
    return cur && !availableModels.includes(cur) ? cur : '';
  });
  const [contextInput, setContextInput] = useState<string>(() =>
    formatContextInput(instance.configuredContextTokens),
  );
  const [autoStartEnabled, setAutoStartEnabled] = useState<boolean>(instance.autoStartEnabled);
  const [idleStopMinutes, setIdleStopMinutes] = useState<number>(instance.idleStopMinutes);
  const [busy, setBusy] = useState<'save' | 'restart' | 'reset' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setPreset(instance.preset ?? '');
    const curModel = instance.configuredModel ?? null;
    const models = instance.availableModels ?? [];
    if (!curModel) {
      setModelSelect('');
      setCustomModel('');
    } else if (models.includes(curModel)) {
      setModelSelect(curModel);
      setCustomModel('');
    } else {
      setModelSelect('__custom__');
      setCustomModel(curModel);
    }
    setContextInput(formatContextInput(instance.configuredContextTokens));
    setAutoStartEnabled(instance.autoStartEnabled);
    setIdleStopMinutes(instance.idleStopMinutes);
  }, [
    instance.preset,
    instance.configuredModel,
    instance.configuredContextTokens,
    instance.autoStartEnabled,
    instance.idleStopMinutes,
    instance.availableModels,
  ]);

  const buildPayload = (): UpdateRunnerStrataConfigInput | null => {
    const parsedContext = parseContextInput(contextInput);
    if (parsedContext === 'invalid') {
      setError('Context window must be between 1024 and 2097152 (e.g. 128k, 256k, or 131072).');
      return null;
    }

    let resolvedModel: string | null = null;
    if (modelSelect === '__custom__') {
      const trimmed = customModel.trim();
      if (!trimmed) {
        setError('Enter a custom model ID or choose "Preset default".');
        return null;
      }
      resolvedModel = trimmed;
    } else if (modelSelect) {
      resolvedModel = modelSelect;
    }

    return {
      instanceId: instance.instanceId,
      ...(preset ? { preset } : {}),
      model: resolvedModel,
      contextTokens: parsedContext,
      autoStartEnabled,
      idleStopMinutes,
    };
  };

  const handleSave = async (restartAfter: boolean) => {
    setError(null);
    const payload = buildPayload();
    if (!payload) return;
    setBusy(restartAfter ? 'restart' : 'save');
    try {
      await onUpdateConfig(instance.runnerId, instance.instanceId, payload);
      if (restartAfter && instance.state === 'running') {
        await onControl(instance.runnerId, instance.instanceId, 'restart');
      }
      await onRefresh();
      onClose?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save Strata settings');
    } finally {
      setBusy(null);
    }
  };

  const handleReset = async () => {
    setError(null);
    setBusy('reset');
    try {
      await onUpdateConfig(instance.runnerId, instance.instanceId, {
        instanceId: instance.instanceId,
        model: null,
        contextTokens: null,
      });
      setModelSelect('');
      setCustomModel('');
      setContextInput('');
      await onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to reset Strata settings');
    } finally {
      setBusy(null);
    }
  };

  const parsedContextPreview = parseContextInput(contextInput);
  const presetOptions =
    instance.preset && !availablePresets.includes(instance.preset)
      ? [instance.preset, ...availablePresets]
      : availablePresets;
  const hasOverrides =
    instance.configuredModel != null ||
    instance.configuredContextTokens != null ||
    modelSelect !== '' ||
    contextInput.trim() !== '';

  return (
    <div
      className={
        compact
          ? 'mt-3 space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-3'
          : 'space-y-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4'
      }
      onClick={(e) => e.stopPropagation()}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-muted)]">
          Instance Settings
        </span>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="Close settings"
            className="rounded-md p-0.5 text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        {presetOptions.length > 0 && (
          <label className="block space-y-1 text-[11px]">
            <span className="font-medium text-[var(--text-secondary)]">Preset</span>
            <select
              value={preset}
              disabled={busy !== null}
              onChange={(e) => setPreset(e.target.value)}
              className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            >
              {presetOptions.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
        )}

        <label className="block space-y-1 text-[11px]">
          <span className="font-medium text-[var(--text-secondary)]">Default Model</span>
          <select
            value={modelSelect}
            disabled={busy !== null}
            onChange={(e) => setModelSelect(e.target.value)}
            className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
          >
            <option value="">Preset default</option>
            {availableModels.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
            <option value="__custom__">Custom…</option>
          </select>
        </label>

        {modelSelect === '__custom__' && (
          <label className="block space-y-1 text-[11px] sm:col-span-2">
            <span className="font-medium text-[var(--text-secondary)]">Custom Model ID</span>
            <input
              type="text"
              value={customModel}
              disabled={busy !== null}
              onChange={(e) => setCustomModel(e.target.value)}
              placeholder="e.g. Qwen4-35B-A3B-IQ2_S"
              className="w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
            />
          </label>
        )}
      </div>

      <div className="space-y-1.5 text-[11px]">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <span className="font-medium text-[var(--text-secondary)]">Default Context Window</span>
          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            {parsedContextPreview !== 'invalid' && parsedContextPreview != null
              ? `${parsedContextPreview.toLocaleString()} tokens`
              : 'preset default'}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {CONTEXT_CHIPS.map((chip) => {
            const active =
              chip.tokens === null
                ? contextInput.trim() === ''
                : parsedContextPreview === chip.tokens;
            return (
              <button
                key={chip.label}
                type="button"
                disabled={busy !== null}
                onClick={() => setContextInput(chip.tokens === null ? '' : formatContextInput(chip.tokens))}
                className={`rounded-lg border px-2 py-1 text-[10px] font-semibold transition ${
                  active
                    ? 'border-cyan-500/50 bg-cyan-500/15 text-cyan-300'
                    : 'border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {chip.label}
              </button>
            );
          })}
          <input
            type="text"
            aria-label="Custom context window"
            value={contextInput}
            disabled={busy !== null}
            onChange={(e) => setContextInput(e.target.value)}
            placeholder="Custom (e.g. 128k)"
            className="min-w-28 flex-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)]"
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-[11px]">
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
          <input
            type="checkbox"
            checked={autoStartEnabled}
            disabled={busy !== null}
            onChange={(e) => setAutoStartEnabled(e.target.checked)}
            className="rounded border-[var(--border-strong)]"
          />
          Auto-start on demand
        </label>
        <label className="inline-flex items-center gap-1.5 text-[var(--text-secondary)]">
          Idle auto-stop
          <select
            value={String(idleStopMinutes)}
            disabled={busy !== null}
            onChange={(e) => setIdleStopMinutes(Number(e.target.value))}
            className="rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-primary)]"
          >
            {IDLE_STOP_OPTIONS.map((minutes) => (
              <option key={minutes} value={minutes}>
                {minutes === 0 ? 'Off' : `${minutes}m`}
              </option>
            ))}
          </select>
        </label>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300">
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void handleSave(false)}
          className="inline-flex items-center gap-1 rounded-lg border border-cyan-500/50 bg-cyan-500/15 px-2.5 py-1 text-[11px] font-semibold text-cyan-300 transition hover:bg-cyan-500/25 disabled:opacity-40"
        >
          {busy === 'save' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Save className="h-3 w-3" />}
          Save
        </button>
        {instance.state === 'running' && (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleSave(true)}
            className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 transition hover:bg-emerald-500/25 disabled:opacity-40"
          >
            {busy === 'restart' ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <RotateCcw className="h-3 w-3" />
            )}
            Save &amp; Restart
          </button>
        )}
        {hasOverrides && (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void handleReset()}
            className="ml-auto inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            {busy === 'reset' && <Loader2 className="h-3 w-3 animate-spin" />}
            Reset to preset defaults
          </button>
        )}
      </div>
    </div>
  );
}
