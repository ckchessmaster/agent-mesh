import { describe, expect, it } from 'vitest';
import { TERMINAL_KEY_SEQUENCES, toControlSequence } from './terminal-keys';

describe('terminal-keys', () => {
  describe('TERMINAL_KEY_SEQUENCES', () => {
    it('defines standard VT/ANSI sequences', () => {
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
    });

    it('defines Ctrl sequences', () => {
      expect(TERMINAL_KEY_SEQUENCES.CtrlC).toBe('\x03');
      expect(TERMINAL_KEY_SEQUENCES.CtrlD).toBe('\x04');
      expect(TERMINAL_KEY_SEQUENCES.CtrlZ).toBe('\x1a');
      expect(TERMINAL_KEY_SEQUENCES.CtrlL).toBe('\x0c');
    });
  });

  describe('toControlSequence', () => {
    it('converts lowercase letters to control sequences', () => {
      expect(toControlSequence('a')).toBe('\x01');
      expect(toControlSequence('b')).toBe('\x02');
      expect(toControlSequence('c')).toBe('\x03');
      expect(toControlSequence('d')).toBe('\x04');
      expect(toControlSequence('z')).toBe('\x1a');
    });

    it('converts uppercase letters to control sequences (case-insensitive)', () => {
      expect(toControlSequence('A')).toBe('\x01');
      expect(toControlSequence('B')).toBe('\x02');
      expect(toControlSequence('C')).toBe('\x03');
      expect(toControlSequence('D')).toBe('\x04');
      expect(toControlSequence('Z')).toBe('\x1a');
    });

    it('converts special characters to control sequences', () => {
      expect(toControlSequence('[')).toBe('\x1b'); // Ctrl+[ = Esc
      expect(toControlSequence('\\')).toBe('\x1c'); // Ctrl+\ = FS
      expect(toControlSequence(']')).toBe('\x1d'); // Ctrl+] = GS
      expect(toControlSequence('^')).toBe('\x1e'); // Ctrl+^ = RS
      expect(toControlSequence('_')).toBe('\x1f'); // Ctrl+_ = US
      expect(toControlSequence('?')).toBe('\x7f'); // Ctrl+? = DEL
    });

    it('returns null for invalid inputs', () => {
      expect(toControlSequence('')).toBeNull();
      expect(toControlSequence('ab')).toBeNull(); // Multiple chars
      expect(toControlSequence('1')).toBeNull(); // Numbers don't map
      expect(toControlSequence('!')).toBeNull(); // Unmapped special char
      expect(toControlSequence(' ')).toBeNull(); // Space doesn't map
    });

    it('handles boundary values correctly', () => {
      // 'a' should map to 0x01, 'z' to 0x1a
      expect(toControlSequence('a')!.charCodeAt(0)).toBe(0x01);
      expect(toControlSequence('z')!.charCodeAt(0)).toBe(0x1a);
      // 'A' should map to 0x01, 'Z' to 0x1a
      expect(toControlSequence('A')!.charCodeAt(0)).toBe(0x01);
      expect(toControlSequence('Z')!.charCodeAt(0)).toBe(0x1a);
    });
  });
});