import { RUNNER_TARGET_POOLED, formatRunnerTarget, parseRunnerTarget } from '@agentmesh/shared';
import type { RunnerDto, RunnerTokenDto } from '../api/types';

/**
 * Single source of truth for the four "which runner executes this?" surfaces
 * (project modal, project settings, new-session modal, Composer chip, SideDrawer
 * card). Everything here is pure so the option list, chip labels, and warnings
 * stay consistent no matter which surface renders them.
 */

/** Label the server implicitly adds when computer use is enabled. */
export const COMPUTER_USE_LABEL = 'computer-use';

/** Runner identity shown in lists: hostname when we have one, else the runner id. */
export function runnerDisplayName(runner: Pick<RunnerDto, 'runnerId' | 'hostname'>): string {
  return runner.hostname?.trim() || runner.runnerId;
}

export type RunnerTargetOptionGroup =
  /** Default priority / load / label routing. */
  | 'auto'
  /** Any online runner with `role === 'pooled'`. */
  | 'pooled'
  /** A runner currently connected. */
  | 'online'
  /** A device we know about (via its runner token) that is not connected. */
  | 'offline'
  /** A saved pin whose runner we have never seen — kept so the pin survives a re-render. */
  | 'unknown';

export interface RunnerTargetOption {
  /** `<select>` value: `''` (Auto), `'role:pooled'`, or `'runner:<runnerId>'`. */
  value: string;
  /** Primary text. */
  label: string;
  /** Secondary text (online counts, `dedicated` / `strata-only` tags, token name). */
  hint?: string;
  group: RunnerTargetOptionGroup;
  /** Whether this target can dispatch right now. */
  online: boolean;
  runnerId?: string;
  dedicated?: boolean;
  /** `agentExecution === false` — inference-only host, cannot run agent turns. */
  strataOnly?: boolean;
}

export interface BuildRunnerTargetOptionsInput {
  runners?: RunnerDto[];
  runnerTokens?: RunnerTokenDto[];
  /** Currently saved target; a `runner:<id>` pin is always represented even if unknown. */
  currentTarget?: string | null;
}

function compareRunners(a: RunnerDto, b: RunnerDto): number {
  const roleDiff = (a.role === 'pooled' ? 0 : 1) - (b.role === 'pooled' ? 0 : 1);
  if (roleDiff !== 0) return roleDiff;
  return (
    runnerDisplayName(a).localeCompare(runnerDisplayName(b)) || a.runnerId.localeCompare(b.runnerId)
  );
}

/**
 * Ordered `<select>` options: Auto, Pooled, online runners (pooled first), then
 * offline devices remembered by their runner tokens. A saved pin that matches
 * none of those is appended as an "Offline / unknown" entry so a dropdown never
 * silently resets it.
 */
export function buildRunnerTargetOptions({
  runners = [],
  runnerTokens = [],
  currentTarget = null,
}: BuildRunnerTargetOptionsInput): RunnerTargetOption[] {
  const onlineIds = new Set(runners.map((r) => r.runnerId));
  const pooledOnline = runners.filter((r) => r.role === 'pooled').length;

  const options: RunnerTargetOption[] = [
    {
      value: '',
      label: 'Auto',
      hint: 'Priority, load & labels',
      group: 'auto',
      online: true,
    },
    {
      value: RUNNER_TARGET_POOLED,
      label: 'Pooled (any cluster runner)',
      hint: `${pooledOnline} online`,
      group: 'pooled',
      online: pooledOnline > 0,
    },
  ];

  for (const runner of [...runners].sort(compareRunners)) {
    const tags: string[] = [];
    if (runner.dedicated) tags.push('dedicated');
    if (runner.agentExecution === false) tags.push('strata-only');
    options.push({
      value: formatRunnerTarget(runner.runnerId),
      label: runnerDisplayName(runner),
      hint: tags.length > 0 ? tags.join(' · ') : undefined,
      group: 'online',
      online: true,
      runnerId: runner.runnerId,
      dedicated: Boolean(runner.dedicated),
      strataOnly: runner.agentExecution === false,
    });
  }

  const represented = new Set(options.map((o) => o.value));

  // Devices seen before but not connected now, remembered by their token.
  for (const token of runnerTokens) {
    const lastRunnerId = token.lastRunnerId?.trim();
    if (!lastRunnerId || onlineIds.has(lastRunnerId)) continue;
    const value = formatRunnerTarget(lastRunnerId);
    if (represented.has(value)) continue;
    represented.add(value);
    options.push({
      value,
      label: lastRunnerId,
      hint: `Offline · ${token.name}`,
      group: 'offline',
      online: false,
      runnerId: lastRunnerId,
    });
  }

  // A saved pin we know nothing about still needs an entry, or the <select>
  // would fall back to Auto and quietly drop the pin on the next render.
  const parsed = parseRunnerTarget(currentTarget);
  if (parsed.kind === 'runner') {
    const value = formatRunnerTarget(parsed.runnerId);
    if (!represented.has(value)) {
      options.push({
        value,
        label: parsed.runnerId,
        hint: 'Offline / unknown',
        group: 'unknown',
        online: false,
        runnerId: parsed.runnerId,
      });
    }
  }

  return options;
}

/** Short chip label: `Auto`, `Pooled`, or the runner's hostname / runnerId. */
export function getRunnerTargetLabel(
  target: string | null | undefined,
  runners: RunnerDto[] = [],
): string {
  const parsed = parseRunnerTarget(target);
  if (parsed.kind === 'role') return 'Pooled';
  if (parsed.kind === 'runner') {
    const runner = runners.find((r) => r.runnerId === parsed.runnerId);
    return runner ? runnerDisplayName(runner) : parsed.runnerId;
  }
  return 'Auto';
}

/** The online runner a `runner:<id>` target points at, if it is connected. */
export function findRunnerForTarget(
  target: string | null | undefined,
  runners: RunnerDto[] = [],
): RunnerDto | undefined {
  const parsed = parseRunnerTarget(target);
  if (parsed.kind !== 'runner') return undefined;
  return runners.find((r) => r.runnerId === parsed.runnerId);
}

/** Whether the target can dispatch right now (Auto always can; routing decides). */
export function isRunnerTargetOnline(
  target: string | null | undefined,
  runners: RunnerDto[] = [],
): boolean {
  const parsed = parseRunnerTarget(target);
  if (parsed.kind === 'auto') return true;
  if (parsed.kind === 'role') return runners.some((r) => r.role === 'pooled');
  return runners.some((r) => r.runnerId === parsed.runnerId);
}

export type RunnerTargetWarningTone = 'error' | 'warn' | 'info';

/** Typed warning so callers can style by tone and tests can assert by kind. */
export type RunnerTargetWarning =
  | { kind: 'target-offline'; tone: 'error'; message: string; runnerId: string }
  | { kind: 'no-pooled-runners'; tone: 'error'; message: string }
  | { kind: 'strata-only'; tone: 'warn'; message: string; runnerId: string }
  | { kind: 'draining'; tone: 'warn'; message: string; runnerId: string }
  | { kind: 'missing-labels'; tone: 'warn'; message: string; labels: string[] }
  | { kind: 'dedicated-override'; tone: 'info'; message: string; runnerId: string }
  | { kind: 'worktree-switch'; tone: 'warn'; message: string; runnerId: string };

export interface RunnerTargetWarningsInput {
  target?: string | null;
  runners?: RunnerDto[];
  /** Labels the dispatch must match (project ∪ session, plus `computer-use` when enabled). */
  effectiveRequiredLabels?: string[];
  /** Adds the implicit `computer-use` label to the check above. */
  computerUse?: boolean;
  /** Runner that last ran a turn here — drives the worktree-switch warning. */
  lastRunnerId?: string | null;
}

/**
 * Everything worth telling the user about a runner target before they commit to
 * it: unreachable targets, runners that cannot execute agent work, labels no
 * eligible runner advertises, the dedicated-mode override note, and the
 * worktree-switch hazard when the target moves away from the last runner.
 */
export function getRunnerTargetWarnings({
  target = null,
  runners = [],
  effectiveRequiredLabels = [],
  computerUse = false,
  lastRunnerId = null,
}: RunnerTargetWarningsInput): RunnerTargetWarning[] {
  const warnings: RunnerTargetWarning[] = [];
  const parsed = parseRunnerTarget(target);

  const requiredLabels =
    computerUse && !effectiveRequiredLabels.includes(COMPUTER_USE_LABEL)
      ? [...effectiveRequiredLabels, COMPUTER_USE_LABEL]
      : [...effectiveRequiredLabels];

  // Runners this target could actually dispatch to right now.
  let eligible: RunnerDto[];
  let pinned: RunnerDto | undefined;

  if (parsed.kind === 'runner') {
    pinned = runners.find((r) => r.runnerId === parsed.runnerId);
    if (pinned) {
      eligible = [pinned];
    } else {
      eligible = [];
      warnings.push({
        kind: 'target-offline',
        tone: 'error',
        runnerId: parsed.runnerId,
        message: `Runner ${parsed.runnerId} is offline — this is a hard pin, so work waits for it instead of falling back to another machine.`,
      });
    }
  } else if (parsed.kind === 'role') {
    eligible = runners.filter((r) => r.role === 'pooled');
    if (eligible.length === 0) {
      warnings.push({
        kind: 'no-pooled-runners',
        tone: 'error',
        message: 'No pooled runners are online — Pooled routing has nowhere to dispatch.',
      });
    }
  } else {
    eligible = runners;
  }

  if (pinned) {
    if (pinned.agentExecution === false) {
      warnings.push({
        kind: 'strata-only',
        tone: 'warn',
        runnerId: pinned.runnerId,
        message: `${runnerDisplayName(pinned)} is a Strata-only inference host (agent execution disabled) — agent turns will not run there.`,
      });
    } else if (pinned.updateStatus?.state === 'draining') {
      warnings.push({
        kind: 'draining',
        tone: 'warn',
        runnerId: pinned.runnerId,
        message: `${runnerDisplayName(pinned)} is draining turns for an update — new work may wait until it restarts.`,
      });
    }
    if (pinned.dedicated) {
      warnings.push({
        kind: 'dedicated-override',
        tone: 'info',
        runnerId: pinned.runnerId,
        message: 'Dedicated runner — allowed via explicit selection.',
      });
    }
  }

  // Only meaningful when there is something to match labels against; an empty
  // fleet is already covered by the offline / no-pooled warnings above.
  if (requiredLabels.length > 0 && eligible.length > 0) {
    const missing = requiredLabels.filter(
      (label) => !eligible.some((r) => r.labels.includes(label)),
    );
    if (missing.length > 0) {
      warnings.push({
        kind: 'missing-labels',
        tone: 'warn',
        labels: missing,
        message: `No eligible runner advertises ${missing.map((l) => `\`${l}\``).join(', ')} — turns will queue until one does.`,
      });
    }
  }

  const lastRunner = lastRunnerId?.trim();
  // Auto routing may still land on the last runner, so it never warns here.
  if (lastRunner && parsed.kind !== 'auto') {
    const lastOnline = runners.find((r) => r.runnerId === lastRunner);
    const excluded =
      parsed.kind === 'runner'
        ? parsed.runnerId !== lastRunner
        : // Pooled excludes the last runner unless we know it is a pooled runner.
          lastOnline ? lastOnline.role !== 'pooled' : true;
    if (excluded) {
      warnings.push({
        kind: 'worktree-switch',
        tone: 'warn',
        runnerId: lastRunner,
        message: `Last turn ran on ${lastOnline ? runnerDisplayName(lastOnline) : lastRunner}. Uncommitted changes in its worktree do not move with you — the next turn starts from a fresh checkout elsewhere.`,
      });
    }
  }

  return warnings;
}

/** Tailwind tone classes for warning rows, keyed by tone. */
export function runnerTargetWarningToneClasses(tone: RunnerTargetWarningTone): string {
  switch (tone) {
    case 'error':
      return 'border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-400';
    case 'info':
      return 'border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 text-indigo-700 dark:text-indigo-300';
    case 'warn':
    default:
      return 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-300';
  }
}