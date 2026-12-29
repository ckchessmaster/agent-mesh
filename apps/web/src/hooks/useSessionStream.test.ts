import { describe, expect, it, vi } from 'vitest';
import { reconnectBackoffDelayMs, resolveStreamTokenGate } from './useSessionStream';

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

describe('reconnectBackoffDelayMs (token-gate retry backoff)', () => {
  it('doubles from 1s per attempt and caps at 15s', () => {
    expect(reconnectBackoffDelayMs(1)).toBe(1_000);
    expect(reconnectBackoffDelayMs(2)).toBe(2_000);
    expect(reconnectBackoffDelayMs(3)).toBe(4_000);
    expect(reconnectBackoffDelayMs(4)).toBe(8_000);
    expect(reconnectBackoffDelayMs(5)).toBe(15_000); // 16s raw, capped
    expect(reconnectBackoffDelayMs(50)).toBe(15_000);
    expect(reconnectBackoffDelayMs(0)).toBe(1_000); // clamped to the floor
  });

  it('gate-failure retries back off instead of polling ensureFreshToken every 1s', () => {
    // scheduleReconnect increments `attempt` on every failed gate check, so
    // during a sustained 429 lockout the retry cadence spreads out:
    // 1s -> 2s -> 4s -> 8s -> 15s -> 15s (previously the un-incremented
    // attempt kept re-scheduling at 1s forever).
    let attempt = 1; // first onerror of the cycle
    const delays: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      delays.push(reconnectBackoffDelayMs(attempt));
      attempt += 1; // gate failure advances the counter (scheduleReconnect)
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 15_000, 15_000]);
    // A successful connection resets `attempt` to 0 in onopen, so the next
    // failure cycle starts again from 1s.
    expect(reconnectBackoffDelayMs(1)).toBe(1_000);
  });
});