import { RefreshCw, X } from 'lucide-react';

export interface UpdateToastProps {
  /** Semver of the detected deployment, shown as a tooltip when available. */
  version?: string | null;
  onReload: () => void;
  onDismiss: () => void;
}

/**
 * Floating "New version available" card.
 *
 * Placement: top-center just below the TopBar on mobile (never covering the
 * chat composer), bottom-right corner on `sm:` and up. `z-[45]` sits above the
 * TopBar (z-20), Composer popovers (z-30), and mobile drawers (z-40) while
 * yielding to blocking modals (z-50 / z-[60]).
 */
export function UpdateToast({ version, onReload, onDismiss }: UpdateToastProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      className="am-toast-in fixed z-[45] top-[calc(3.5rem+env(safe-area-inset-top,0px)+0.5rem)] left-1/2 w-[calc(100vw-1.5rem)] max-w-sm -translate-x-1/2 rounded-2xl border border-[var(--border-strong)] bg-[var(--bg-surface)]/95 px-4 py-3 shadow-2xl backdrop-blur-md sm:top-auto sm:bottom-5 sm:left-auto sm:right-5 sm:w-auto sm:max-w-md sm:translate-x-0 dark:bg-[var(--bg-elevated)]/95"
    >
      <div className="flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-[var(--text-primary)]">
            New version available
          </p>
          <p
            className="truncate text-xs text-[var(--text-secondary)]"
            title={version ? `Version ${version}` : undefined}
          >
            Reload to apply the latest AgentMesh update.
          </p>
        </div>
        <button
          type="button"
          onClick={onReload}
          className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-[var(--accent)] px-3.5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[var(--accent-hover)]"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Reload
        </button>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss update notification"
          className="shrink-0 rounded-lg p-1.5 text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}