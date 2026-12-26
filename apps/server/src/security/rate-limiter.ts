export interface RateLimiterOptions {
  /** Window duration in milliseconds. */
  windowMs: number;
  /** Maximum number of allowed hits per key within a window. */
  max: number;
  /** Maximum tracked keys before evicting expired/oldest entries (default 10_000). */
  maxEntries?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  /** Seconds until the current window resets (always >= 1 when limited). */
  resetAfterSec: number;
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

/**
 * Lightweight, zero-dependency, memory-bounded fixed-window rate limiter.
 *
 * Uses a Map with insertion-order eviction (`maxEntries`) plus lazy expiration
 * so high-cardinality / randomized-IP floods cannot exhaust process heap.
 */
export class RateLimiter {
  private readonly windowMs: number;
  private max: number;
  private readonly maxEntries: number;
  private readonly buckets = new Map<string, BucketEntry>();

  constructor(options: RateLimiterOptions) {
    this.windowMs = Math.max(1, Math.trunc(options.windowMs));
    this.max = Math.max(1, Math.trunc(options.max));
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? 10_000));
  }

  /**
   * Adjusts the per-key quota live (e.g. from the system settings store).
   * Existing window counters are preserved so in-flight buckets are not reset.
   */
  setMax(max: number): void {
    this.max = Math.max(1, Math.trunc(max));
  }

  /** Current per-key quota (for diagnostics/tests). */
  getMax(): number {
    return this.max;
  }

  /**
   * Checks whether `key` is currently within its quota without incrementing the counter.
   * Useful for failed-auth lockout buckets where only failures call `consume()`.
   */
  check(key: string, nowMs: number = Date.now()): RateLimitResult {
    const entry = this.buckets.get(key);
    if (!entry || entry.resetAt <= nowMs) {
      if (entry) {
        this.buckets.delete(key);
      }
      return {
        allowed: true,
        remaining: this.max,
        resetAfterSec: Math.ceil(this.windowMs / 1000),
      };
    }

    const resetAfterSec = Math.max(1, Math.ceil((entry.resetAt - nowMs) / 1000));
    if (entry.count >= this.max) {
      return { allowed: false, remaining: 0, resetAfterSec };
    }
    return {
      allowed: true,
      remaining: Math.max(0, this.max - entry.count),
      resetAfterSec,
    };
  }

  /**
   * Consumes one hit against `key`'s quota and returns whether the hit is allowed.
   */
  consume(key: string, nowMs: number = Date.now()): RateLimitResult {
    let entry = this.buckets.get(key);
    if (!entry || entry.resetAt <= nowMs) {
      if (entry) {
        this.buckets.delete(key);
      } else if (this.buckets.size >= this.maxEntries) {
        this.evict(nowMs);
      }
      entry = { count: 0, resetAt: nowMs + this.windowMs };
      this.buckets.set(key, entry);
    } else {
      // Refresh recency for LRU eviction on active keys.
      this.buckets.delete(key);
      this.buckets.set(key, entry);
    }

    const resetAfterSec = Math.max(1, Math.ceil((entry.resetAt - nowMs) / 1000));
    if (entry.count >= this.max) {
      return { allowed: false, remaining: 0, resetAfterSec };
    }

    entry.count += 1;
    return {
      allowed: true,
      remaining: Math.max(0, this.max - entry.count),
      resetAfterSec,
    };
  }

  /** Removes all tracked keys. */
  clear(): void {
    this.buckets.clear();
  }

  /** Current number of tracked entries (for diagnostics/tests). */
  get size(): number {
    return this.buckets.size;
  }

  private evict(nowMs: number): void {
    // First pass: drop expired entries.
    for (const [k, v] of this.buckets) {
      if (v.resetAt <= nowMs) {
        this.buckets.delete(k);
      }
    }
    // Second pass: if still at capacity, drop oldest (LRU head).
    while (this.buckets.size >= this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
    }
  }
}
