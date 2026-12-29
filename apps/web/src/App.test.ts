import type { RunnerTurnEvent } from '@agentmesh/shared';
import { describe, expect, it } from 'vitest';
import { applyShipUpdatedEvent, shouldRefetchOnShipUpdated, withUpdatedShipRun } from './App';
import type { ShipRunDto, ShipStatusResponse } from './api/types';

type ShipUpdatedEvent = Extract<RunnerTurnEvent, { type: 'ship_updated' }>;

function sampleRun(overrides: Partial<ShipRunDto> = {}): ShipRunDto {
  return {
    id: 'ship-1',
    sessionId: 'sess-1',
    branchName: 'agentmesh/test',
    ciStatus: 'passing',
    ciFixAttempts: 0,
    status: 'ci_running',
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

function shipEvent(overrides: Partial<ShipUpdatedEvent> = {}): ShipUpdatedEvent {
  return {
    type: 'ship_updated',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    timestamp: '2026-12-16T00:01:00.000Z',
    shipRunId: 'ship-1',
    status: 'ci_running',
    ...overrides,
  };
}

describe('ship status state merging (App.tsx)', () => {
  it('applyShipUpdatedEvent preserves the server-resolved effectivePolicy across SSE updates', () => {
    const prev: ShipStatusResponse = {
      shipRun: sampleRun({ ciFixAttempts: 1 }),
      history: [sampleRun()],
      effectivePolicy: { maxCiFixAttempts: 5, maxReviewFixAttempts: 4 },
    };

    const next = applyShipUpdatedEvent(
      prev,
      shipEvent({ status: 'ci_fixing', ciFixAttempts: 1 }),
    );

    expect(next.effectivePolicy).toEqual({ maxCiFixAttempts: 5, maxReviewFixAttempts: 4 });
    expect(next.shipRun?.status).toBe('ci_fixing');
    expect(next.shipRun?.ciFixAttempts).toBe(1);
    expect(next.shipRun?.updatedAt).toBe('2026-12-16T00:01:00.000Z');
  });

  it('applyShipUpdatedEvent tolerates a null previous state (no effectivePolicy yet)', () => {
    const next = applyShipUpdatedEvent(null, shipEvent({ status: 'pr_review_fixing' }));
    expect(next.effectivePolicy).toBeUndefined();
    expect(next.shipRun?.status).toBe('pr_review_fixing');
    expect(next.history).toEqual([]);
    expect(next.shipRun?.reviewFixAttempts).toBe(0);
  });

  it('applyShipUpdatedEvent carries reviewFixAttempts across SSE updates without resetting to 0', () => {
    const prev: ShipStatusResponse = {
      shipRun: sampleRun({ status: 'pr_reviewing', reviewFixAttempts: 1 }),
      history: [],
      effectivePolicy: { maxCiFixAttempts: 5, maxReviewFixAttempts: 4 },
    };

    // Event carries the incremented counter -> updated live
    const fixing = applyShipUpdatedEvent(
      prev,
      shipEvent({ status: 'pr_review_fixing', reviewFixAttempts: 2 }),
    );
    expect(fixing.shipRun?.status).toBe('pr_review_fixing');
    expect(fixing.shipRun?.reviewFixAttempts).toBe(2);

    // Subsequent event omits reviewFixAttempts -> preserve the prior numerator
    const subsequent = applyShipUpdatedEvent(
      fixing,
      shipEvent({ status: 'ci_running', ciStatus: 'pending' }),
    );
    expect(subsequent.shipRun?.reviewFixAttempts).toBe(2);
  });

  it('withUpdatedShipRun preserves effectivePolicy and dedupes history (start/retry/skip mutations)', () => {
    const prev: ShipStatusResponse = {
      shipRun: sampleRun({ id: 'ship-old' }),
      history: [sampleRun({ id: 'ship-old' }), sampleRun({ id: 'ship-2' })],
      effectivePolicy: { maxCiFixAttempts: 6, maxReviewFixAttempts: 3 },
    };
    const run = sampleRun({ id: 'ship-old', status: 'pr_review_fixing' });

    const next = withUpdatedShipRun(prev, run);

    expect(next.effectivePolicy).toEqual({ maxCiFixAttempts: 6, maxReviewFixAttempts: 3 });
    expect(next.shipRun?.id).toBe('ship-old');
    expect(next.shipRun?.status).toBe('pr_review_fixing');
    // The refreshed run replaces its stale history entry in place, keeping order.
    expect(next.history.map((h) => h.id)).toEqual(['ship-old', 'ship-2']);
  });

  it('withUpdatedShipRun tolerates a null previous state', () => {
    const run = sampleRun({ id: 'ship-new' });
    const next = withUpdatedShipRun(null, run);
    expect(next.effectivePolicy).toBeUndefined();
    expect(next.shipRun?.id).toBe('ship-new');
    expect(next.history).toEqual([run]);
  });
});

describe('shouldRefetchOnShipUpdated (App.tsx coalescing gate)', () => {
  it('refetches once on transition into a milestone status', () => {
    expect(shouldRefetchOnShipUpdated(null, { shipRunId: 'ship-1', status: 'releasing' })).toBe(
      true,
    );
    expect(
      shouldRefetchOnShipUpdated(
        { shipRunId: 'ship-1', status: 'pr_reviewing' },
        { shipRunId: 'ship-1', status: 'releasing' },
      ),
    ).toBe(true);
    expect(
      shouldRefetchOnShipUpdated(
        { shipRunId: 'ship-1', status: 'releasing' },
        { shipRunId: 'ship-1', status: 'completed' },
      ),
    ).toBe(true);
  });

  it('never re-triggers on repeated same-status progress events', () => {
    const releasing = { shipRunId: 'ship-1', status: 'releasing' } as const;
    // A release-workflow burst keeps emitting the same (shipRunId, status).
    expect(shouldRefetchOnShipUpdated(releasing, { ...releasing })).toBe(false);
    expect(
      shouldRefetchOnShipUpdated(
        { shipRunId: 'ship-1', status: 'completed' },
        { shipRunId: 'ship-1', status: 'completed' },
      ),
    ).toBe(false);
  });

  it('ignores non-milestone statuses entirely', () => {
    expect(
      shouldRefetchOnShipUpdated(null, { shipRunId: 'ship-1', status: 'ci_running' }),
    ).toBe(false);
    expect(
      shouldRefetchOnShipUpdated(
        { shipRunId: 'ship-1', status: 'ci_running' },
        { shipRunId: 'ship-1', status: 'releasing' },
      ),
    ).toBe(true);
    expect(
      shouldRefetchOnShipUpdated(
        { shipRunId: 'ship-1', status: 'releasing' },
        { shipRunId: 'ship-1', status: 'ci_running' },
      ),
    ).toBe(false);
  });

  it('refetches when a brand-new ship run starts releasing', () => {
    expect(
      shouldRefetchOnShipUpdated(
        { shipRunId: 'ship-1', status: 'completed' },
        { shipRunId: 'ship-2', status: 'releasing' },
      ),
    ).toBe(true);
  });
});