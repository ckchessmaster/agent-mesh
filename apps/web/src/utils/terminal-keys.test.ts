import { describe, expect, it, vi } from 'vitest';
import {
  TERMINAL_KEY_SEQUENCES,
  attachTerminalKeyHandler,
  toControlSequence,
} from './terminal-keys';

type KeyEventLike = KeyboardEvent & {
  preventDefault: ReturnType<typeof vi.fn>;
  stopPropagation: ReturnType<typeof vi.fn>;
};

interface KeyEventProps {
  key?: string;
  type?: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

function makeEvent(props: KeyEventProps = {}): KeyEventLike {
  return {
    type: 'keydown',
    key: '',
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...props,
  } as unknown as KeyEventLike;
}

interface FakeTerm {
  handlers: ((event: KeyboardEvent) => boolean)[];
  attachCustomKeyEventHandler: (handler: (event: KeyboardEvent) => boolean) => void;
  hasSelection: () => boolean;
}

function makeTerm(hasSelection = false): FakeTerm {
  const term: FakeTerm = {
    handlers: [],
    attachCustomKeyEventHandler(handler) {
      term.handlers.push(handler);
    },
    hasSelection: () => hasSelection,
  };
  return term;
}

/** Runs the most recently attached handler (attachCustomKeyEventHandler replaces). */
function latestHandler(term: FakeTerm): (event: KeyboardEvent) => boolean {
  const handler = term.handlers.at(-1);
  expect(handler).toBeDefined();
  return handler as (event: KeyboardEvent) => boolean;
}

describe('TERMINAL_KEY_SEQUENCES', () => {
  it('has standard VT/ANSI escape sequences', () => {
    expect(TERMINAL_KEY_SEQUENCES.ArrowUp).toBe('\x1b[A');
    expect(TERMINAL_KEY_SEQUENCES.ArrowDown).toBe('\x1b[B');
    expect(TERMINAL_KEY_SEQUENCES.ArrowRight).toBe('\x1b[C');
    expect(TERMINAL_KEY_SEQUENCES.ArrowLeft).toBe('\x1b[D');
    expect(TERMINAL_KEY_SEQUENCES.Esc).toBe('\x1b');
    expect(TERMINAL_KEY_SEQUENCES.Tab).toBe('\t');
    expect(TERMINAL_KEY_SEQUENCES.ShiftTab).toBe('\x1b[Z');
    expect(TERMINAL_KEY_SEQUENCES.Enter).toBe('\r');
    expect(TERMINAL_KEY_SEQUENCES.Space).toBe(' ');
    expect(TERMINAL_KEY_SEQUENCES.Backspace).toBe('\x7f');
    expect(TERMINAL_KEY_SEQUENCES.Delete).toBe('\x1b[3~');
    expect(TERMINAL_KEY_SEQUENCES.Home).toBe('\x1b[H');
    expect(TERMINAL_KEY_SEQUENCES.End).toBe('\x1b[F');
    expect(TERMINAL_KEY_SEQUENCES.PgUp).toBe('\x1b[5~');
    expect(TERMINAL_KEY_SEQUENCES.PgDn).toBe('\x1b[6~');
    expect(TERMINAL_KEY_SEQUENCES.CtrlC).toBe('\x03');
    expect(TERMINAL_KEY_SEQUENCES.CtrlD).toBe('\x04');
    expect(TERMINAL_KEY_SEQUENCES.CtrlZ).toBe('\x1a');
    expect(TERMINAL_KEY_SEQUENCES.CtrlL).toBe('\x0c');
  });
});

describe('toControlSequence', () => {
  it('converts lowercase letters to control bytes', () => {
    expect(toControlSequence('a')).toBe('\x01');
    expect(toControlSequence('c')).toBe('\x03');
    expect(toControlSequence('d')).toBe('\x04');
    expect(toControlSequence('l')).toBe('\x0c');
    expect(toControlSequence('y')).toBe('\x19');
    expect(toControlSequence('z')).toBe('\x1a');
  });

  it('converts uppercase letters case-insensitively', () => {
    expect(toControlSequence('C')).toBe('\x03');
    expect(toControlSequence('Z')).toBe('\x1a');
  });

  it('converts special characters with control equivalents', () => {
    expect(toControlSequence('[')).toBe('\x1b');
    expect(toControlSequence('\\')).toBe('\x1c');
    expect(toControlSequence(']')).toBe('\x1d');
    expect(toControlSequence('^')).toBe('\x1e');
    expect(toControlSequence('_')).toBe('\x1f');
    expect(toControlSequence('?')).toBe('\x7f');
  });

  it('returns null for non-convertible input', () => {
    expect(toControlSequence('')).toBeNull();
    expect(toControlSequence('ab')).toBeNull();
    expect(toControlSequence('1')).toBeNull();
    expect(toControlSequence(' ')).toBeNull();
    expect(toControlSequence('\n')).toBeNull();
  });
});

describe('attachTerminalKeyHandler', () => {
  it('forwards Shift+Tab as ESC [ Z and consumes the event', () => {
    const term = makeTerm();
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    const event = makeEvent({ key: 'Tab', shiftKey: true });
    const result = latestHandler(term)(event);

    expect(result).toBe(false);
    expect(onSendInput).toHaveBeenCalledWith('\x1b[Z');
    // Regression: returning false alone does not stop the browser default, so
    // preventDefault must be called or focus moves out of the terminal.
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
  });

  it('forwards bare Escape as an ESC byte and consumes the event', () => {
    const term = makeTerm();
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    const event = makeEvent({ key: 'Escape' });
    const result = latestHandler(term)(event);

    expect(result).toBe(false);
    expect(onSendInput).toHaveBeenCalledWith('\x1b');
    expect(event.preventDefault).toHaveBeenCalledOnce();
  });

  it.each([
    ['l', '\x0c'],
    ['r', '\x12'],
    ['w', '\x17'],
    ['p', '\x10'],
    ['s', '\x13'],
    ['f', '\x06'],
    ['c', '\x03'],
    ['d', '\x04'],
    ['z', '\x1a'],
  ])('sends Ctrl+%s as %j and prevents the browser shortcut', (key, expected) => {
    const term = makeTerm();
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    const event = makeEvent({ key, ctrlKey: true });
    const result = latestHandler(term)(event);

    expect(result).toBe(false);
    expect(onSendInput).toHaveBeenCalledWith(expected);
    // Regression: Ctrl+L/R/W/P/S/F previously returned false without
    // preventDefault, so browser shortcuts (address bar, close tab, find,
    // save) still fired.
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(event.stopPropagation).toHaveBeenCalledOnce();
  });

  it('normalizes Ctrl+[ to ESC', () => {
    const term = makeTerm();
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    const event = makeEvent({ key: '[', ctrlKey: true });
    expect(latestHandler(term)(event)).toBe(false);
    expect(onSendInput).toHaveBeenCalledWith('\x1b');
  });

  it('preserves browser paste for Ctrl+V instead of sending SYN (0x16)', () => {
    const term = makeTerm();
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    for (const key of ['v', 'V']) {
      const event = makeEvent({ key, ctrlKey: true });
      const result = latestHandler(term)(event);

      expect(result).toBe(true);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it('preserves browser copy when there is an active selection', () => {
    const term = makeTerm(true);
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    const event = makeEvent({ key: 'c', ctrlKey: true });
    const result = latestHandler(term)(event);

    expect(result).toBe(true);
    expect(onSendInput).not.toHaveBeenCalled();
    expect(event.preventDefault).not.toHaveBeenCalled();
  });

  it('lets xterm handle modified keys natively when there is an active selection', () => {
    const term = makeTerm(true);
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    // Shift+Tab with a selection: xterm/browser handles it (e.g. extend selection).
    const shiftTab = makeEvent({ key: 'Tab', shiftKey: true });
    expect(latestHandler(term)(shiftTab)).toBe(true);
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it('never intercepts Cmd (meta) or Alt combos', () => {
    const term = makeTerm();
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    for (const props of [
      { key: 'c', metaKey: true },
      { key: 'Tab', metaKey: true },
      { key: 'c', altKey: true },
      { key: 'Tab', shiftKey: true, altKey: true },
    ]) {
      const event = makeEvent(props);
      expect(latestHandler(term)(event)).toBe(true);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it('lets xterm handle unmodified printable keys and arrows', () => {
    const term = makeTerm();
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    for (const key of ['a', '1', 'ArrowUp', 'Enter', 'Backspace']) {
      const event = makeEvent({ key });
      expect(latestHandler(term)(event)).toBe(true);
      expect(event.preventDefault).not.toHaveBeenCalled();
    }
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it('lets Shift+modified combos fall through to xterm', () => {
    const term = makeTerm();
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    const event = makeEvent({ key: 'c', ctrlKey: true, shiftKey: true });
    expect(latestHandler(term)(event)).toBe(true);
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it('ignores non-keydown events', () => {
    const term = makeTerm();
    const onSendInput = vi.fn();
    attachTerminalKeyHandler(term, onSendInput);

    for (const type of ['keyup', 'keypress']) {
      const event = makeEvent({ type, key: 'Tab', shiftKey: true });
      expect(latestHandler(term)(event)).toBe(true);
    }
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it('dispose swaps in a pass-through handler', () => {
    const term = makeTerm();
    const onSendInput = vi.fn();
    const dispose = attachTerminalKeyHandler(term, onSendInput);

    dispose();

    // The latest (pass-through) handler is in effect: no interception, no sending.
    const event = makeEvent({ key: 'Tab', shiftKey: true });
    expect(latestHandler(term)(event)).toBe(true);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(onSendInput).not.toHaveBeenCalled();
  });
});