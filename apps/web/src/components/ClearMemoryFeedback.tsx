import { AlertTriangle, X } from 'lucide-react';
import type { ClearMemoryResult } from '../api/types';

export function formatFreedMb(freedMb: number): string {
  return freedMb >= 1024
    ? `${(freedMb / 1024).toFixed(1)} GB`
    : `${Math.max(0, Math.round(freedMb))} MB`;
}

export function formatFreeMb(afterFreeMb: number, totalMemoryMb?: number | null): string {
  const free = afterFreeMb >= 1024 ? `${(afterFreeMb / 1024).toFixed(1)} GB` : `${Math.round(afterFreeMb)} MB`;
  return totalMemoryMb != null && totalMemoryMb > 0
    ? `${free} of ${(totalMemoryMb / 1024).toFixed(0)} GB free`
    : `${free} free`;
}

const STANDBY_SKIP_MARKER = 'SeProfileSingleProcessPrivilege';
const STANDBY_PURGED_MARKER = 'Purged Windows Standby Page List';

function formatMbCompact(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/**
 * Compact feedback banner for the unified Clear RAM action: freed memory,
 * commit/standby diagnostics, protected-process explanation when freed is
 * near zero, and an amber note when Windows standby purge lacked elevation.
 */
export function ClearMemoryFeedback({
  result,
  totalMemoryMb,
  onDismiss,
  compact = false,
}: {
  result: ClearMemoryResult;
  totalMemoryMb?: number | null;
  onDismiss?: () => void;
  compact?: boolean;
}) {
  const standbySkipped = result.warnings.find((w) => w.includes(STANDBY_SKIP_MARKER));
  const otherWarnings = result.warnings.filter((w) => w !== standbySkipped);
  const summaryParts = result.actions.filter((a) => !a.startsWith('Trimmed working sets'));
  const summary = summaryParts.slice(0, 3).join(' · ');
  const standbyPurgeRan = result.actions.some((a) => a.includes(STANDBY_PURGED_MARKER));
  const showStandbyPurgedNote =
    standbyPurgeRan && result.standbyPurgedMb != null && result.standbyPurgedMb >= 64;
  const showCommitFreed = result.commitFreedMb != null && result.commitFreedMb >= 64;
  const commitPct =
    result.commitUsedAfterMb != null &&
    result.commitLimitMb != null &&
    result.commitLimitMb > 0
      ? Math.round((result.commitUsedAfterMb / result.commitLimitMb) * 100)
      : null;
  const showCommitUsage = commitPct != null && commitPct >= 85;
  const topProtected = result.freedMb < 64 ? result.topProtectedProcess : null;
  const padding = compact ? 'px-2.5 py-1 text-[10px]' : 'px-3 py-1.5 text-[11px]';

  return (
    <div
      className={`rounded-xl border border-cyan-600/30 bg-cyan-500/10 ${padding} text-cyan-800 dark:text-cyan-200`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <span className="font-semibold">
            {formatFreedMb(result.freedMb)} freed
          </span>{' '}
          · {formatFreeMb(result.afterFreeMb, result.totalMemoryMb ?? totalMemoryMb)}
          {showCommitFreed && (
            <span className="text-cyan-700 dark:text-cyan-300">
              {' '}
              · {formatMbCompact(result.commitFreedMb!)} commit freed
            </span>
          )}
          {summary && <span className="text-cyan-700 dark:text-cyan-300"> · {summary}</span>}
          {showStandbyPurgedNote && (
            <span className="block text-cyan-700/90 dark:text-cyan-300/90">
              Standby cache purged: {formatMbCompact(result.standbyPurgedMb!)} (already counted in Windows Available RAM)
            </span>
          )}
          {topProtected && (
            <span className="block text-cyan-700/90 dark:text-cyan-300/90">
              Protected: {topProtected.name} holding {formatMbCompact(topProtected.memoryMb)}
              {topProtected.privateMemoryMb != null &&
                topProtected.privateMemoryMb > topProtected.memoryMb + 512 &&
                ` (${formatMbCompact(topProtected.privateMemoryMb)} committed)`}
            </span>
          )}
          {showCommitUsage && (
            <span className="block text-cyan-700/90 dark:text-cyan-300/90">
              Commit: {(result.commitUsedAfterMb! / 1024).toFixed(1)} / {(result.commitLimitMb! / 1024).toFixed(1)} GB ({commitPct}%)
            </span>
          )}
          {otherWarnings.length > 0 && (
            <span className="block text-cyan-700 dark:text-cyan-300" title={otherWarnings.join('\n')}>
              {otherWarnings[0]}
            </span>
          )}
          {standbySkipped && (
            <span
              className="mt-0.5 flex items-start gap-1 text-amber-700 dark:text-amber-300"
              title={`${standbySkipped}\n\nTip: run the runner executable once in an elevated PowerShell with --install-ram-helper to enable standby RAM purging.`}
            >
              <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
              <span>
                Standby RAM purge skipped (needs admin) — run{' '}
                <code className="font-mono">--install-ram-helper</code> once in an elevated
                PowerShell to enable it.
              </span>
            </span>
          )}
        </div>
        {onDismiss && (
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss memory clear result"
            className="rounded p-0.5 hover:bg-cyan-500/20"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
    </div>
  );
}