import { useId, useState } from 'react';
import { GitBranch, Plus, Server, Tag, X } from 'lucide-react';
import type { RunnerDto, RunnerTokenDto } from '../api/types';
import {
  buildRunnerTargetOptions,
  getRunnerTargetWarnings,
  runnerTargetWarningToneClasses,
} from '../utils/runner-target';

export interface RunnerSettingsFieldsProps {
  requiredLabels: string[];
  onChangeRequiredLabels: (labels: string[]) => void;
  useWorktrees: boolean;
  onChangeUseWorktrees: (useWorktrees: boolean) => void;
  availableRunnerLabels?: string[];
  /** Explicit runner target inherited by new sessions (`null` = Auto routing). */
  preferredRunner?: string | null;
  onChangePreferredRunner?: (target: string | null) => void;
  runners?: RunnerDto[];
  runnerTokens?: RunnerTokenDto[];
}

export function RunnerSettingsFields({
  requiredLabels,
  onChangeRequiredLabels,
  useWorktrees,
  onChangeUseWorktrees,
  availableRunnerLabels = [],
  preferredRunner = null,
  onChangePreferredRunner,
  runners = [],
  runnerTokens = [],
}: RunnerSettingsFieldsProps) {
  const [labelInput, setLabelInput] = useState('');
  const datalistId = useId();

  const addLabels = (raw: string) => {
    const parts = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    const next = [...requiredLabels];
    for (const part of parts) {
      if (!next.includes(part)) {
        next.push(part);
      }
    }
    onChangeRequiredLabels(next);
    setLabelInput('');
  };

  const removeLabel = (label: string) => {
    onChangeRequiredLabels(requiredLabels.filter((item) => item !== label));
  };

  const suggestedLabels = availableRunnerLabels.filter((l) => !requiredLabels.includes(l));

  const runnerOptions = onChangePreferredRunner
    ? buildRunnerTargetOptions({ runners, runnerTokens, currentTarget: preferredRunner })
    : [];
  const targetWarnings = onChangePreferredRunner
    ? getRunnerTargetWarnings({
        target: preferredRunner,
        runners,
        effectiveRequiredLabels: requiredLabels,
      })
    : [];

  return (
    <div className="space-y-3">
      {onChangePreferredRunner && (
        <div>
          <label className="block">
            <span className="mb-1 block font-medium text-[var(--text-secondary)]">
              <Server className="mr-1 inline h-3 w-3 text-indigo-700 dark:text-indigo-400" />
              Default Runner
            </span>
            <select
              value={preferredRunner ?? ''}
              onChange={(e) => onChangePreferredRunner(e.target.value || null)}
              className="w-full rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
            >
              {runnerOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.hint ? `${opt.label} — ${opt.hint}` : opt.label}
                </option>
              ))}
            </select>
          </label>
          <p className="mt-1 text-[10px] text-[var(--text-muted)]">
            Applied to new sessions in this project. Individual sessions can override it.
          </p>
          {targetWarnings.length > 0 && (
            <div className="mt-1.5 space-y-1.5">
              {targetWarnings.map((warning) => (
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

      <div>
        <label className="block">
          <span className="mb-1 block font-medium text-[var(--text-secondary)]">
            <Tag className="mr-1 inline h-3 w-3 text-indigo-700 dark:text-indigo-400" />
            Required runner labels
          </span>
          <div className="flex gap-1.5">
            <input
              type="text"
              list={suggestedLabels.length > 0 ? datalistId : undefined}
              value={labelInput}
              onChange={(e) => setLabelInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ',') {
                  e.preventDefault();
                  addLabels(labelInput);
                }
              }}
              placeholder="e.g. godot, windows"
              className="min-w-0 flex-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-indigo-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={() => addLabels(labelInput)}
              disabled={!labelInput.trim()}
              className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-surface)] disabled:opacity-45"
            >
              <Plus className="h-3 w-3" />
              Add
            </button>
          </div>
          {suggestedLabels.length > 0 && (
            <datalist id={datalistId}>
              {suggestedLabels.map((label) => (
                <option key={label} value={label} />
              ))}
            </datalist>
          )}
        </label>

        {requiredLabels.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {requiredLabels.map((label) => (
              <span
                key={label}
                className="inline-flex items-center gap-1 rounded-lg border border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/15 px-2 py-0.5 font-mono text-[11px] text-indigo-700 dark:text-indigo-300"
              >
                {label}
                <button
                  type="button"
                  onClick={() => removeLabel(label)}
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
                onClick={() => addLabels(label)}
                className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:border-indigo-600/40 dark:hover:border-indigo-500/40 hover:text-[var(--text-primary)]"
              >
                + {label}
              </button>
            ))}
          </div>
        )}
      </div>

      <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/40 px-3 py-2">
        <input
          type="checkbox"
          checked={useWorktrees}
          onChange={(e) => onChangeUseWorktrees(e.target.checked)}
          className="mt-0.5 accent-indigo-600"
        />
        <span className="min-w-0">
          <span className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
            <GitBranch className="h-3.5 w-3.5 text-indigo-700 dark:text-indigo-400" />
            Use git worktrees
          </span>
          <span className="mt-0.5 block text-[11px] text-[var(--text-muted)]">
            Off = agents work directly in one persistent checkout; good for game projects opened in an editor
          </span>
        </span>
      </label>
    </div>
  );
}
