/**
 * Central per-provider-account concurrency limiter.
 *
 * Enforces an optional `maxConcurrentTurns` cap on how many in-flight turns a
 * single provider account may serve at once (e.g. a friend's self-hosted Qwen
 * server with limited GPU capacity). Concurrency state is in-memory on the
 * control plane (single server replica model, matching `RunnerHub` and
 * `SessionOrchestrator.activeRuns`); orphaned sessions are reset by
 * `reconcileOrphanedSessions()` after a restart.
 */

export interface ProviderConcurrencyLease {
  /** Idempotent: releases the slot and wakes queued waiters. */
  release(): void;
}

export interface ProviderConcurrencySnapshot {
  activeTurns: number;
  maxConcurrentTurns: number | null;
  queuedTurns: number;
}

export interface SlotGrant {
  providerId: string;
  release: () => void;
}

export interface WaitForSlotOptions {
  turnId: string;
  sessionId: string;
  abortSignal?: AbortSignal;
  /**
   * Optional synchronous cap resolver. When omitted, the limiter uses the
   * last-known limit from {@link syncLimits} / {@link onLimitUpdated}, which
   * keeps queued waiters correct when a cap is raised or cleared mid-wait.
   */
  getMax?: (providerId: string) => number | null | undefined;
}

export class ProviderConcurrencyAbortedError extends Error {
  readonly code = 'provider_concurrency_aborted';
  constructor(message = 'Provider concurrency wait was cancelled') {
    super(message);
    this.name = 'ProviderConcurrencyAbortedError';
  }
}

interface SlotWaiter {
  turnId: string;
  sessionId: string;
  /** One (pinned) or many (all-at-capacity tier) providers this waiter accepts. */
  providerIds: string[];
  getMax?: WaitForSlotOptions['getMax'];
  /** Resolves the originating `waitForSlot` promise with a granted slot. */
  grant: (slotGrant: SlotGrant) => void;
  settled: boolean;
}

export class ProviderConcurrencyLimiter {
  private readonly active = new Map<string, Set<string>>();
  private readonly limits = new Map<string, number | null>();
  private readonly waiters: SlotWaiter[] = [];

  /**
   * Attempts to immediately acquire a slot. Returns `null` when the provider
   * is at capacity; otherwise a lease whose `release()` must be called exactly
   * once when the turn finishes (idempotent).
   */
  tryAcquire(
    providerId: string,
    maxConcurrentTurns: number | null | undefined,
    turnId: string,
  ): ProviderConcurrencyLease | null {
    const current = this.active.get(providerId);
    if (maxConcurrentTurns != null && (current?.size ?? 0) >= maxConcurrentTurns) {
      return null;
    }
    const turnIds = current ?? new Set<string>();
    turnIds.add(turnId);
    this.active.set(providerId, turnIds);

    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const tracked = this.active.get(providerId);
        if (tracked) {
          tracked.delete(turnId);
          if (tracked.size === 0) {
            this.active.delete(providerId);
          }
        }
        this.pumpWaiters(providerId);
      },
    };
  }

  /**
   * Registers a FIFO waiter across one or more providers and resolves with a
   * grant as soon as any accepted provider has capacity, or rejects with
   * {@link ProviderConcurrencyAbortedError} when `abortSignal` fires.
   * There is no queue timeout: callers wait until granted or cancelled.
   */
  waitForSlot(
    providerIds: string[],
    options: WaitForSlotOptions,
  ): Promise<SlotGrant> {
    const uniqueIds = Array.from(new Set(providerIds));
    if (uniqueIds.length === 0) {
      return Promise.reject(new Error('waitForSlot requires at least one provider id'));
    }

    return new Promise<SlotGrant>((resolve, reject) => {
      if (options.abortSignal?.aborted) {
        reject(new ProviderConcurrencyAbortedError());
        return;
      }

      const waiter: SlotWaiter = {
        turnId: options.turnId,
        sessionId: options.sessionId,
        providerIds: uniqueIds,
        ...(options.getMax ? { getMax: options.getMax } : {}),
        grant: () => {},
        settled: false,
      };

      const removeFromQueue = () => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
        }
      };

      const detachAbort = () => {
        if (options.abortSignal) {
          options.abortSignal.removeEventListener('abort', onAbort);
        }
      };

      const settle = (slotGrant: SlotGrant) => {
        if (waiter.settled) return;
        waiter.settled = true;
        removeFromQueue();
        detachAbort();
        resolve(slotGrant);
      };

      const onAbort = () => {
        if (waiter.settled) return;
        waiter.settled = true;
        removeFromQueue();
        detachAbort();
        reject(new ProviderConcurrencyAbortedError());
      };

      waiter.grant = settle;

      if (options.abortSignal) {
        options.abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      if (this.tryGrant(waiter)) {
        detachAbort();
        return;
      }

      this.waiters.push(waiter);
    });
  }

  /** Live `{ activeTurns, maxConcurrentTurns, queuedTurns }` for the status API. */
  getSnapshot(providerId: string, maxConcurrentTurns: number | null): ProviderConcurrencySnapshot {
    return {
      activeTurns: this.active.get(providerId)?.size ?? 0,
      maxConcurrentTurns,
      queuedTurns: this.waiters.filter(
        (waiter) => !waiter.settled && waiter.providerIds.includes(providerId),
      ).length,
    };
  }

  /** Active turn counts per provider for `selectProvider()` capacity spillover. */
  getActiveCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const [providerId, turnIds] of this.active) {
      counts.set(providerId, turnIds.size);
    }
    return counts;
  }

  /**
   * Seeds/refreshes the known per-provider caps from provider DTOs so queued
   * waiters re-evaluate against fresh limits on every pump.
   */
  syncLimits(
    providers: Iterable<{ id: string; maxConcurrentTurns: number | null | undefined }>,
  ): void {
    for (const provider of providers) {
      this.limits.set(provider.id, provider.maxConcurrentTurns ?? null);
    }
  }

  /**
   * Called after `maxConcurrentTurns` is raised or cleared on a provider so
   * queued FIFO waiters for that provider are re-evaluated immediately.
   */
  onLimitUpdated(providerId: string, newMax: number | null): void {
    this.limits.set(providerId, newMax);
    this.pumpWaiters(providerId);
  }

  /** True when `turnId` is currently registered as a queued waiter. */
  isQueued(turnId: string): boolean {
    return this.waiters.some((waiter) => !waiter.settled && waiter.turnId === turnId);
  }

  /** 0-based position of a waiter among queued waiters for `providerId`. */
  getWaitPosition(providerId: string, turnId: string): number {
    const idx = this.waiters.findIndex((waiter) => !waiter.settled && waiter.turnId === turnId);
    if (idx < 0) return 0;
    let position = 0;
    for (let i = 0; i < idx; i += 1) {
      const waiter = this.waiters[i]!;
      if (!waiter.settled && waiter.providerIds.includes(providerId)) {
        position += 1;
      }
    }
    return position;
  }

  private resolveMax(waiter: SlotWaiter, providerId: string): number | null {
    const explicit = waiter.getMax?.(providerId);
    if (explicit !== undefined) {
      return explicit ?? null;
    }
    return this.limits.get(providerId) ?? null;
  }

  private tryGrant(waiter: SlotWaiter): boolean {
    for (const providerId of waiter.providerIds) {
      const max = this.resolveMax(waiter, providerId);
      const lease = this.tryAcquire(providerId, max, waiter.turnId);
      if (lease) {
        // `settle` (the waiter's grant closure) marks the waiter settled and
        // removes it from the queue, so re-entrant pumps cannot double-grant.
        waiter.grant({ providerId, release: lease.release });
        return true;
      }
    }
    return false;
  }

  private pumpWaiters(changedProviderId?: string): void {
    for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
      if (this.waiters[i]!.settled) {
        this.waiters.splice(i, 1);
      }
    }

    let grantedAny = true;
    while (grantedAny) {
      grantedAny = false;
      for (const waiter of [...this.waiters]) {
        if (waiter.settled) continue;
        if (
          changedProviderId !== undefined &&
          !waiter.providerIds.includes(changedProviderId)
        ) {
          continue;
        }
        if (this.tryGrant(waiter)) {
          grantedAny = true;
          break;
        }
      }
    }
  }
}