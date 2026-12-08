import { describe, expect, it } from 'vitest';
import {
  ProviderConcurrencyAbortedError,
  ProviderConcurrencyLimiter,
} from './provider-concurrency.js';

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('ProviderConcurrencyLimiter', () => {
  it('acquires and releases slots up to the configured cap', () => {
    const limiter = new ProviderConcurrencyLimiter();
    const lease1 = limiter.tryAcquire('p1', 1, 'turn-1');
    const lease2 = limiter.tryAcquire('p1', 1, 'turn-2');

    expect(lease1).not.toBeNull();
    expect(lease2).toBeNull();
    expect(limiter.getActiveCounts().get('p1')).toBe(1);

    lease1!.release();
    expect(limiter.getActiveCounts().get('p1')).toBeUndefined();

    const lease3 = limiter.tryAcquire('p1', 1, 'turn-3');
    expect(lease3).not.toBeNull();
  });

  it('treats a null max as unlimited but still tracks active turns', () => {
    const limiter = new ProviderConcurrencyLimiter();
    const leases = Array.from({ length: 5 }, (_, i) =>
      limiter.tryAcquire('p1', null, `turn-${i}`),
    );
    expect(leases.every((lease) => lease !== null)).toBe(true);
    expect(limiter.getActiveCounts().get('p1')).toBe(5);
    expect(limiter.getSnapshot('p1', null)).toEqual({
      activeTurns: 5,
      maxConcurrentTurns: null,
      queuedTurns: 0,
    });
  });

  it('release is idempotent and only frees one slot per acquisition', () => {
    const limiter = new ProviderConcurrencyLimiter();
    const lease = limiter.tryAcquire('p1', 1, 'turn-1');
    lease!.release();
    lease!.release();
    expect(limiter.getActiveCounts().get('p1')).toBeUndefined();
    expect(limiter.tryAcquire('p1', 1, 'turn-2')).not.toBeNull();
  });

  it('queues waiters FIFO and grants slots in order on release', async () => {
    const limiter = new ProviderConcurrencyLimiter();
    limiter.syncLimits([{ id: 'p1', maxConcurrentTurns: 1 }]);
    const lease = limiter.tryAcquire('p1', 1, 'turn-0');
    expect(lease).not.toBeNull();

    const order: string[] = [];
    const wait1 = limiter
      .waitForSlot(['p1'], { turnId: 'turn-1', sessionId: 's1' })
      .then((grant) => {
        order.push('turn-1');
        return grant;
      });
    const wait2 = limiter
      .waitForSlot(['p1'], { turnId: 'turn-2', sessionId: 's2' })
      .then((grant) => {
        order.push('turn-2');
        return grant;
      });

    await tick();
    expect(limiter.getSnapshot('p1', 1)).toEqual({
      activeTurns: 1,
      maxConcurrentTurns: 1,
      queuedTurns: 2,
    });
    expect(limiter.getWaitPosition('p1', 'turn-1')).toBe(0);
    expect(limiter.getWaitPosition('p1', 'turn-2')).toBe(1);

    lease!.release();
    const grant1 = await wait1;
    expect(order).toEqual(['turn-1']);
    expect(grant1.providerId).toBe('p1');

    // turn-1 still holds the slot; turn-2 must keep waiting
    await tick();
    expect(order).toEqual(['turn-1']);
    grant1.release();
    await wait2;
    expect(order).toEqual(['turn-1', 'turn-2']);
  });

  it('waits across multiple providers and grants on the first one with capacity', async () => {
    const limiter = new ProviderConcurrencyLimiter();
    limiter.syncLimits([
      { id: 'pa', maxConcurrentTurns: 1 },
      { id: 'pb', maxConcurrentTurns: 1 },
    ]);
    const leaseA = limiter.tryAcquire('pa', 1, 'turn-a');
    const leaseB = limiter.tryAcquire('pb', 1, 'turn-b');
    expect(leaseA).not.toBeNull();
    expect(leaseB).not.toBeNull();

    const wait = limiter.waitForSlot(['pa', 'pb'], { turnId: 'turn-w', sessionId: 's1' });

    await tick();
    expect(limiter.getSnapshot('pa', 1).queuedTurns).toBe(1);
    expect(limiter.getSnapshot('pb', 1).queuedTurns).toBe(1);

    // Freeing `pb` grants the waiter on `pb` (pa is tried first but is full)
    leaseB!.release();
    const grant = await wait;
    expect(grant.providerId).toBe('pb');
    grant.release();
    leaseA!.release();
  });

  it('rejects with an abort error when the signal fires while queued', async () => {
    const limiter = new ProviderConcurrencyLimiter();
    limiter.syncLimits([{ id: 'p1', maxConcurrentTurns: 1 }]);
    const lease = limiter.tryAcquire('p1', 1, 'turn-0');
    const controller = new AbortController();

    const wait = limiter.waitForSlot(['p1'], {
      turnId: 'turn-1',
      sessionId: 's1',
      abortSignal: controller.signal,
    });

    await tick();
    expect(limiter.getSnapshot('p1', 1).queuedTurns).toBe(1);

    controller.abort();
    await expect(wait).rejects.toBeInstanceOf(ProviderConcurrencyAbortedError);
    expect(limiter.getSnapshot('p1', 1).queuedTurns).toBe(0);

    lease!.release();
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const limiter = new ProviderConcurrencyLimiter();
    const controller = new AbortController();
    controller.abort();

    await expect(
      limiter.waitForSlot(['p1'], {
        turnId: 'turn-1',
        sessionId: 's1',
        abortSignal: controller.signal,
      }),
    ).rejects.toBeInstanceOf(ProviderConcurrencyAbortedError);
  });

  it('wakes queued waiters when the limit is raised or cleared via onLimitUpdated', async () => {
    const limiter = new ProviderConcurrencyLimiter();
    limiter.syncLimits([{ id: 'p1', maxConcurrentTurns: 1 }]);
    const lease = limiter.tryAcquire('p1', 1, 'turn-0');
    expect(lease).not.toBeNull();

    const wait = limiter.waitForSlot(['p1'], { turnId: 'turn-1', sessionId: 's1' });

    await tick();
    expect(limiter.getSnapshot('p1', 1).queuedTurns).toBe(1);

    // Raise the cap from 1 to 2 while a turn is active: slot becomes available
    limiter.onLimitUpdated('p1', 2);
    const grant = await wait;
    expect(grant.providerId).toBe('p1');
    grant.release();

    // Clearing the limit also wakes waiters
    limiter.tryAcquire('p1', null, 'turn-2');
    const wait2 = limiter.waitForSlot(['p1'], { turnId: 'turn-3', sessionId: 's3' });
    limiter.onLimitUpdated('p1', null);
    const grant2 = await wait2;
    expect(grant2.providerId).toBe('p1');
    grant2.release();
    lease!.release();
  });

  it('does not grant past capacity when the synced max shrinks below active turns', async () => {
    const limiter = new ProviderConcurrencyLimiter();
    limiter.syncLimits([{ id: 'p1', maxConcurrentTurns: 2 }]);
    const lease = limiter.tryAcquire('p1', 2, 'turn-0');
    limiter.tryAcquire('p1', 2, 'turn-1');
    expect(lease).not.toBeNull();

    const wait = limiter.waitForSlot(['p1'], { turnId: 'turn-2', sessionId: 's2' });

    await tick();
    // Lower the cap to 1 while two turns are active: releasing one slot must
    // NOT grant because active (1) is still >= max (1)
    limiter.onLimitUpdated('p1', 1);
    lease!.release();
    await tick();
    expect(limiter.getSnapshot('p1', 1).queuedTurns).toBe(1);

    limiter.onLimitUpdated('p1', 2);
    const grant = await wait;
    expect(grant.providerId).toBe('p1');
    grant.release();
  });

  it('prefers an explicit getMax resolver over synced limits', async () => {
    const limiter = new ProviderConcurrencyLimiter();
    limiter.syncLimits([{ id: 'p1', maxConcurrentTurns: 5 }]);
    const lease = limiter.tryAcquire('p1', 1, 'turn-0');
    expect(lease).not.toBeNull();

    // Explicit resolver says cap is 1 even though synced limit is 5
    const wait = limiter.waitForSlot(['p1'], {
      turnId: 'turn-1',
      sessionId: 's1',
      getMax: () => 1,
    });
    await tick();
    expect(limiter.getSnapshot('p1', 1).queuedTurns).toBe(1);

    lease!.release();
    const grant = await wait;
    grant.release();
  });

  it('reports snapshots for providers with no state', () => {
    const limiter = new ProviderConcurrencyLimiter();
    expect(limiter.getSnapshot('unknown', null)).toEqual({
      activeTurns: 0,
      maxConcurrentTurns: null,
      queuedTurns: 0,
    });
    expect(limiter.getActiveCounts().size).toBe(0);
  });
});