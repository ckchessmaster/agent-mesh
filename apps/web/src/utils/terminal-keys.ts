/**
 * Standard VT/ANSI terminal key sequences for interactive CLI/TUI support.
 */
export const TERMINAL_KEY_SEQUENCES = {
  // Arrow keys
  ArrowUp: '\x1b[A',
  ArrowDown: '\x1b[B',
  ArrowRight: '\x1b[C',
  ArrowLeft: '\x1b[D',

  // Control keys
  Esc: '\x1b',
  Tab: '\t',
  ShiftTab: '\x1b[Z',
  Enter: '\r',
  Space: ' ',

  // Editing keys
  Backspace: '\x7f',
  Delete: '\x1b[3~',
  Home: '\x1b[H',
  End: '\x1b[F',
  PgUp: '\x1b[5~',
  PgDn: '\x1b[6~',

  // Ctrl sequences
  CtrlC: '\x03',
  CtrlD: '\x04',
  CtrlZ: '\x1a',
  CtrlL: '\x0c',
} as const;

/**
 * Converts a single character to its ASCII control sequence when Ctrl is held.
 * Supports letters (a-z, A-Z) and special characters that have control equivalents.
 *
 * @param input - Single character to convert
 * @returns The control sequence string, or null if the input is not convertible
 *
 * @example
 * toControlSequence('c') // '\x03' (Ctrl+C)
 * toControlSequence('C') // '\x03' (Ctrl+C, case-insensitive)
 * toControlSequence('[') // '\x1b' (Ctrl+[ = Esc)
 * toControlSequence('x') // null (not a valid control char)
 */
export function toControlSequence(input: string): string | null {
  if (input.length !== 1) return null;

  const char = input;

  // Letters a-z and A-Z map to control sequences 0x01-0x1a
  if (char >= 'a' && char <= 'z') {
    return String.fromCharCode(char.charCodeAt(0) - 'a'.charCodeAt(0) + 1);
  }
  if (char >= 'A' && char <= 'Z') {
    return String.fromCharCode(char.charCodeAt(0) - 'A'.charCodeAt(0) + 1);
  }

  // Special characters with control equivalents
  const specialChars: Record<string, string> = {
    '[': '\x1b', // Ctrl+[ = Esc
    '\\': '\x1c', // Ctrl+\ = FS (file separator)
    ']': '\x1d', // Ctrl+] = GS (group separator)
    '^': '\x1e', // Ctrl+^ = RS (record separator)
    _: '\x1f', // Ctrl+_ = US (unit separator)
    '?': '\x7f', // Ctrl+? = DEL (backspace alternative)
  };

  return specialChars[char] ?? null;
}

/**
 * Marks a keyboard event as fully consumed and returns `false` (the xterm
 * "do not process this key" signal). Both `preventDefault` and
 * `stopPropagation` are required: returning `false` alone does not stop the
 * browser's default action, so Shift+Tab would move focus out of the terminal
 * and Ctrl+L/R/W/P/S/F would still trigger browser shortcuts (address bar,
 * close tab, find, save).
 */
function consumeEvent(event: KeyboardEvent): false {
  event.preventDefault();
  event.stopPropagation();
  return false;
}

/**
 * Attaches a custom key event handler to an xterm terminal instance so that
 * terminal shortcuts (Shift+Tab, Esc, Ctrl+<key>) are forwarded cleanly to the
 * PTY while browser clipboard behavior (copy with an active selection, paste)
 * is preserved.
 *
 * Returning `true` from the handler lets xterm.js process the key itself
 * (which covers printable characters, arrows, Enter, Backspace, and Ctrl+C
 * copy-when-selected). Returning `false` means the event was fully handled
 * here (including `preventDefault`) and nothing should be sent by xterm.
 *
 * @param term - The xterm Terminal instance (or a compatible subset)
 * @param onSendInput - Callback used to deliver synthesized sequences to the PTY
 * @returns A dispose function that detaches the handler
 */
export function attachTerminalKeyHandler(
  term: {
    attachCustomKeyEventHandler: (handler: (event: KeyboardEvent) => boolean) => void;
    hasSelection?: () => boolean;
  },
  onSendInput: (data: string) => void,
): () => void {
  const handler = (event: KeyboardEvent): boolean => {
    if (event.type !== 'keydown') return true;

    // Never intercept browser/OS-level shortcuts (Cmd on macOS, AltGr combos).
    if (event.metaKey || event.altKey) return true;

    // With an active selection, let xterm handle Ctrl+C (copy selection) and
    // all other modified keys natively.
    if (term.hasSelection?.() && (event.ctrlKey || event.shiftKey)) {
      return true;
    }

    // Shift+Tab: xterm.js does not emit ESC [ Z by default in every setup.
    // The event must be consumed so the browser does not move focus out of
    // the terminal.
    if (event.key === 'Tab' && event.shiftKey) {
      onSendInput(TERMINAL_KEY_SEQUENCES.ShiftTab);
      return consumeEvent(event);
    }

    // Escape: synthesize a bare ESC byte.
    if (event.key === 'Escape' && !event.ctrlKey && !event.shiftKey) {
      onSendInput(TERMINAL_KEY_SEQUENCES.Esc);
      return consumeEvent(event);
    }

    // Ctrl+V is paste: let the browser/xterm paste path run (it writes the
    // clipboard contents through the data handler) instead of sending the
    // SYN control byte 0x16 that Ctrl+V maps to at the PTY level.
    if (event.ctrlKey && (event.key === 'v' || event.key === 'V')) {
      return true;
    }

    // Native Ctrl+<printable> combos: normalize to their control byte so the
    // PTY always receives the canonical sequence (e.g. Ctrl+C -> 0x03,
    // Ctrl+L -> 0x0c). Consuming the event also suppresses the matching
    // browser shortcut (address bar, close tab, find, save).
    if (event.ctrlKey && !event.shiftKey && event.key.length === 1) {
      const controlSeq = toControlSequence(event.key);
      if (controlSeq) {
        onSendInput(controlSeq);
        return consumeEvent(event);
      }
    }

    // Everything else (printable chars, arrows, Enter, Backspace, etc.) is
    // handled by xterm.js itself.
    return true;
  };

  term.attachCustomKeyEventHandler(handler);

  // xterm.js has no detach API; attach a pass-through handler that always
  // lets xterm process keys itself to effectively disable this handler.
  return () => {
    term.attachCustomKeyEventHandler(() => true);
  };
}