import { useState } from 'react';
import {
  ArrowUp,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  Square,
} from 'lucide-react';
import { TERMINAL_KEY_SEQUENCES, toControlSequence } from '../utils/terminal-keys';

export interface TerminalKeyBarProps {
  /** Callback invoked when a key sequence should be sent to the terminal */
  onSendInput: (sequence: string) => void;
  /** Whether the terminal session is currently running and can receive input */
  disabled?: boolean;
  /** Optional callback to refocus the terminal after a key press */
  onFocus?: () => void;
}

/**
 * Shared terminal key bar component with mobile-friendly touch targets.
 * Provides essential navigation keys, editing keys, and Ctrl sequences
 * for interactive CLI/TUI applications.
 */
export function TerminalKeyBar({ onSendInput, disabled = false, onFocus }: TerminalKeyBarProps) {
  const [showMore, setShowMore] = useState(false);
  const [ctrlSticky, setCtrlSticky] = useState(false);

  const handleKey = (sequence: string, stickyChar?: string) => {
    // When sticky Ctrl is armed, a single stickyChar (e.g. "y" for "Yes (y)")
    // is converted to its control byte (Ctrl+Y -> 0x19). Multi-character
    // sequences (arrows, Esc, Tab, ...) are sent as-is since they already are
    // control sequences.
    const finalSequence =
      ctrlSticky && stickyChar ? (toControlSequence(stickyChar) ?? sequence) : sequence;

    onSendInput(finalSequence);

    // Unstick Ctrl after one use
    if (ctrlSticky) {
      setCtrlSticky(false);
    }

    // Refocus terminal after key press
    onFocus?.();
  };

  const buttonClass =
    'inline-flex items-center justify-center rounded-lg border border-[var(--border-strong)] bg-[var(--bg-elevated)] px-2 py-1.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-40 disabled:cursor-not-allowed min-w-[2.25rem] min-h-[2.25rem]';

  const primaryButtonClass = `${buttonClass} active:bg-indigo-500/20 active:border-indigo-500/50`;

  return (
    <div className="space-y-2">
      {/* Primary key row */}
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[11px] text-[var(--text-muted)]">Keys:</span>

        {/* Arrow keys */}
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.ArrowUp)}
          aria-label="Arrow Up"
          className={primaryButtonClass}
        >
          <ArrowUp className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.ArrowDown)}
          aria-label="Arrow Down"
          className={primaryButtonClass}
        >
          <ArrowDown className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.ArrowLeft)}
          aria-label="Arrow Left"
          className={primaryButtonClass}
        >
          <ArrowLeft className="h-3.5 w-3.5" />
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.ArrowRight)}
          aria-label="Arrow Right"
          className={primaryButtonClass}
        >
          <ArrowRight className="h-3.5 w-3.5" />
        </button>

        {/* Control keys */}
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.Esc)}
          className={primaryButtonClass}
        >
          Esc
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.Tab)}
          className={primaryButtonClass}
        >
          Tab
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.ShiftTab)}
          className={primaryButtonClass}
        >
          Shift+Tab
        </button>

        {/* Input keys */}
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.Space)}
          className={primaryButtonClass}
        >
          Space
        </button>
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.Enter)}
          aria-label="Enter"
          className={primaryButtonClass}
        >
          <CornerDownLeft className="h-3.5 w-3.5" />
        </button>

        {/* Sticky Ctrl toggle */}
        <button
          type="button"
          disabled={disabled}
          onClick={() => setCtrlSticky((prev) => !prev)}
          aria-pressed={ctrlSticky}
          className={`${buttonClass} ${
            ctrlSticky
              ? 'border-indigo-600/50 bg-indigo-500/20 text-indigo-700 dark:text-indigo-300'
              : ''
          }`}
        >
          Ctrl
        </button>

        {/* Ctrl+C (interrupt) */}
        <button
          type="button"
          disabled={disabled}
          onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.CtrlC)}
          className="inline-flex items-center gap-1 rounded-lg border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-[11px] font-medium text-rose-700 dark:text-rose-400 transition hover:bg-rose-500/20 disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <Square className="h-2.5 w-2.5 fill-current" />
          Ctrl+C
        </button>

        {/* More toggle */}
        <button
          type="button"
          onClick={() => setShowMore((prev) => !prev)}
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-elevated)]"
        >
          {showMore ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          More
        </button>
      </div>

      {/* Expandable "More" row */}
      {showMore && (
        <div className="flex flex-wrap items-center gap-1.5 pl-8">
          {/* Editing keys */}
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.Backspace)}
            className={primaryButtonClass}
          >
            ⌫
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.Delete)}
            className={primaryButtonClass}
          >
            Del
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.Home)}
            className={primaryButtonClass}
          >
            Home
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.End)}
            className={primaryButtonClass}
          >
            End
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.PgUp)}
            className={primaryButtonClass}
          >
            PgUp
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.PgDn)}
            className={primaryButtonClass}
          >
            PgDn
          </button>

          {/* Additional Ctrl sequences */}
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.CtrlD)}
            className={primaryButtonClass}
          >
            ^D
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.CtrlZ)}
            className={primaryButtonClass}
          >
            ^Z
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey(TERMINAL_KEY_SEQUENCES.CtrlL)}
            className={primaryButtonClass}
          >
            ^L
          </button>

          {/* Quick yes/no — sticky Ctrl converts these to Ctrl+Y / Ctrl+N */}
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey('y', 'y')}
            className={primaryButtonClass}
          >
            Yes (y)
          </button>
          <button
            type="button"
            disabled={disabled}
            onClick={() => handleKey('n', 'n')}
            className={primaryButtonClass}
          >
            No (n)
          </button>
        </div>
      )}
    </div>
  );
}