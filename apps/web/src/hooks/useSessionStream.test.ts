import { describe, expect, it, vi } from 'vitest';
import { resolveStreamTokenGate } from './useSessionStream';

describe('resolveStreamTokenGate (wake/reconnect token gate)', () => {
  it('connects with the current token when no freshness gate is wired', async () => {
    const result = await resolveStreamTokenGate(undefined, 'prop-token');
    expect(result).toEqual({ connect: true, token: 'prop-token' });
  });

  it('awaits the gate and adopts the freshly refreshed token', async () => {
    const ensureFreshToken = vi.fn(async () => 'fresh-token');
    const result = await resolveStreamTokenGate(ensureFreshToken, 'stale-token');
    expect(ensureFreshToken).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ connect: true, token: 'fresh-token' });
  });

  it('skips the EventSource (re)connect when the gate reports no usable token', async () => {
    const ensureFreshToken = vi.fn(async () => null);
    const result = await resolveStreamTokenGate(ensureFreshToken, 'expired-token');
    expect(ensureFreshToken).toHaveBeenCalledTimes(1);
    expect(result.connect).toBe(false);
  });

  it('keeps the current token when the gate resolves without a replacement', async () => {
    // Gate resolves with `undefined`-ish empty string semantics: a falsy but
    // non-null result means "no change requested".
    const ensureFreshToken = vi.fn(async () => '' as string | null);
    const result = await resolveStreamTokenGate(ensureFreshToken, 'current');
    expect(result).toEqual({ connect: true, token: 'current' });
  });
});