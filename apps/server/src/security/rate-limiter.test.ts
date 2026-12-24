import { describe, expect, it } from 'vitest';
import { RateLimiter } from './rate-limiter.js';

describe('RateLimiter', () => {
  it('enforces max hits per window and resets after windowMs', () => {
    const limiter = new RateLimiter({ windowMs: 1000, max: 3 });

    expect(limiter.consume('ip1', 0)).toMatchObject({ allowed: true, remaining: 2 });
    expect(limiter.consume('ip1', 100)).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.consume('ip1', 200)).toMatchObject({ allowed: true, remaining: 0 });

    const blocked = limiter.consume('ip1', 300);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.resetAfterSec).toBe(1);

    // Other keys remain unaffected.
    expect(limiter.consume('ip2', 300)).toMatchObject({ allowed: true, remaining: 2 });

    // Resets once window expires.
    expect(limiter.consume('ip1', 1001)).toMatchObject({ allowed: true, remaining: 2 });
  });

  it('check() does not increment counter', () => {
    const limiter = new RateLimiter({ windowMs: 1000, max: 2 });

    expect(limiter.check('ip1', 0)).toMatchObject({ allowed: true, remaining: 2 });
    expect(limiter.check('ip1', 0)).toMatchObject({ allowed: true, remaining: 2 });
    expect(limiter.consume('ip1', 0)).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.check('ip1', 100)).toMatchObject({ allowed: true, remaining: 1 });
    expect(limiter.consume('ip1', 100)).toMatchObject({ allowed: true, remaining: 0 });
    expect(limiter.check('ip1', 200).allowed).toBe(false);
  });

  it('evicts expired and oldest entries to stay bounded at maxEntries', () => {
    const limiter = new RateLimiter({ windowMs: 1000, max: 5, maxEntries: 3 });

    limiter.consume('a', 0);
    limiter.consume('b', 10);
    limiter.consume('c', 20);
    expect(limiter.size).toBe(3);

    // Touching 'a' refreshes recency so 'b' becomes LRU head.
    limiter.consume('a', 30);
    limiter.consume('d', 40);
    expect(limiter.size).toBe(3);

    // After expiration, expired entries are purged before adding new ones.
    limiter.consume('e', 2000);
    expect(limiter.size).toBe(1);
  });
});
