import { describe, expect, it } from 'vitest';
import type { RunnerDto, RunnerTokenDto } from '../api/types';
import {
  buildRunnerTargetOptions,
  findRunnerForTarget,
  getRunnerTargetLabel,
  getRunnerTargetWarnings,
  isRunnerTargetOnline,
  runnerDisplayName,
  runnerTargetWarningToneClasses,
} from './runner-target';

function makeRunner(overrides: Partial<RunnerDto> & { runnerId: string }): RunnerDto {
  return {
    hostname: overrides.runnerId,
    platform: 'linux',
    version: '3.6.4',
    role: 'pooled',
    labels: [],
    priority: 100,
    dedicated: false,
    capabilities: [],
    activeTurnIds: [],
    connectedAt: '2026-12-01T00:00:00.000Z',
    lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
    agentExecution: true,
    gpuInference: false,
    gpus: [],
    strataInstances: [],
    ...overrides,
  };
}

function makeToken(
  overrides: Partial<RunnerTokenDto> & { id: string; name: string },
): RunnerTokenDto {
  return {
    tokenPrefix: 'amr_test',
    createdAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('runnerDisplayName', () => {
  it('prefers the hostname and falls back to the runner id', () => {
    expect(runnerDisplayName(makeRunner({ runnerId: 'r1', hostname: 'CHRIS-DESKTOP' }))).toBe(
      'CHRIS-DESKTOP',
    );
    expect(runnerDisplayName(makeRunner({ runnerId: 'r1', hostname: '   ' }))).toBe('r1');
    expect(runnerDisplayName(makeRunner({ runnerId: 'r1' }))).toBe('r1');
  });
});

describe('buildRunnerTargetOptions', () => {
  it('leads with Auto and Pooled, then lists online runners pooled-first', () => {
    const local = makeRunner({ runnerId: 'local-1', hostname: 'chris-desktop', role: 'local' });
    const pooledA = makeRunner({ runnerId: 'pooled-a', hostname: 'zeta-box' });
    const pooledB = makeRunner({ runnerId: 'pooled-b', hostname: 'alpha-box' });

    const options = buildRunnerTargetOptions({ runners: [local, pooledA, pooledB] });

    expect(options.map((o) => o.value)).toEqual([
      '',
      'role:pooled',
      'runner:pooled-b',
      'runner:pooled-a',
      'runner:local-1',
    ]);
    expect(options[0]).toMatchObject({ label: 'Auto', group: 'auto', online: true });
    expect(options[1]).toMatchObject({
      label: 'Pooled (any cluster runner)',
      group: 'pooled',
      hint: '2 online',
      online: true,
    });
    // Local runner is listed last even when its hostname sorts first.
    expect(options[4]?.label).toBe('chris-desktop');
    expect(options[4]?.group).toBe('online');
  });

  it('tags dedicated and strata-only runners in the hint', () => {
    const options = buildRunnerTargetOptions({
      runners: [
        makeRunner({ runnerId: 'ded', dedicated: true }),
        makeRunner({ runnerId: 'strata', agentExecution: false }),
        makeRunner({ runnerId: 'plain' }),
      ],
    });
    expect(options.find((o) => o.value === 'runner:ded')?.hint).toBe('dedicated');
    expect(options.find((o) => o.value === 'runner:strata')?.hint).toBe('strata-only');
    expect(options.find((o) => o.value === 'runner:plain')?.hint).toBeUndefined();
  });

  it('adds offline devices from runner tokens, skipping ones already online', () => {
    const online = makeRunner({ runnerId: 'online-1' });
    const options = buildRunnerTargetOptions({
      runners: [online],
      runnerTokens: [
        makeToken({ id: 't1', name: 'chris-desktop', lastRunnerId: 'offline-chris' }),
        makeToken({ id: 't2', name: 'stale', lastRunnerId: 'online-1' }),
        makeToken({ id: 't3', name: 'no-runner' }),
        makeToken({ id: 't4', name: 'dupe', lastRunnerId: 'offline-chris' }),
      ],
    });
    const offline = options.filter((o) => o.group === 'offline');
    expect(offline).toHaveLength(1);
    expect(offline[0]).toMatchObject({
      value: 'runner:offline-chris',
      label: 'offline-chris',
      hint: 'Offline · chris-desktop',
      online: false,
    });
    // Nothing for the currently-online device or a token without lastRunnerId.
    expect(options.some((o) => o.value === 'runner:online-1' && o.group === 'offline')).toBe(
      false,
    );
  });

  it('keeps an unknown saved pin represented so the dropdown never resets it', () => {
    const options = buildRunnerTargetOptions({
      runners: [],
      currentTarget: 'runner:gone-forever',
    });
    const unknown = options.find((o) => o.group === 'unknown');
    expect(unknown).toMatchObject({
      value: 'runner:gone-forever',
      label: 'gone-forever',
      hint: 'Offline / unknown',
      online: false,
    });

    // A represented pin (online or token-known) does not duplicate.
    const represented = buildRunnerTargetOptions({
      runners: [makeRunner({ runnerId: 'here' })],
      currentTarget: 'runner:here',
    });
    expect(represented.filter((o) => o.value === 'runner:here')).toHaveLength(1);

    // Pooled/Auto current targets never add an unknown entry.
    expect(
      buildRunnerTargetOptions({ runners: [], currentTarget: 'role:pooled' }).some(
        (o) => o.group === 'unknown',
      ),
    ).toBe(false);
    expect(
      buildRunnerTargetOptions({ runners: [], currentTarget: null }).some(
        (o) => o.group === 'unknown',
      ),
    ).toBe(false);
  });
});

describe('getRunnerTargetLabel / findRunnerForTarget / isRunnerTargetOnline', () => {
  const runners = [
    makeRunner({ runnerId: 'p1', hostname: 'pool-one' }),
    makeRunner({ runnerId: 'l1', hostname: 'chris-desktop', role: 'local' }),
  ];

  it('renders short chip labels for Auto, Pooled, and devices', () => {
    expect(getRunnerTargetLabel(null, runners)).toBe('Auto');
    expect(getRunnerTargetLabel('', runners)).toBe('Auto');
    expect(getRunnerTargetLabel('role:pooled', runners)).toBe('Pooled');
    expect(getRunnerTargetLabel('runner:l1', runners)).toBe('chris-desktop');
    expect(getRunnerTargetLabel('runner:unknown-1', runners)).toBe('unknown-1');
    expect(getRunnerTargetLabel(undefined)).toBe('Auto');
  });

  it('finds the online runner behind a runner:<id> target', () => {
    expect(findRunnerForTarget('runner:l1', runners)?.runnerId).toBe('l1');
    expect(findRunnerForTarget('role:pooled', runners)).toBeUndefined();
    expect(findRunnerForTarget(null, runners)).toBeUndefined();
    expect(findRunnerForTarget('runner:nope', runners)).toBeUndefined();
  });

  it('reports target reachability', () => {
    expect(isRunnerTargetOnline(null, runners)).toBe(true);
    expect(isRunnerTargetOnline('role:pooled', runners)).toBe(true);
    expect(isRunnerTargetOnline('role:pooled', [runners[1]!])).toBe(false);
    expect(isRunnerTargetOnline('runner:l1', runners)).toBe(true);
    expect(isRunnerTargetOnline('runner:offline', runners)).toBe(false);
  });
});

describe('getRunnerTargetWarnings', () => {
  const online = makeRunner({ runnerId: 'online-1', hostname: 'online-one', labels: ['linux'] });
  const pooledOfflineBox = makeRunner({
    runnerId: 'pooled-off',
    hostname: 'pooled-off-box',
    role: 'local',
  });

  it('warns when a pinned runner is offline (hard pin, no fallback)', () => {
    const warnings = getRunnerTargetWarnings({ target: 'runner:ghost', runners: [online] });
    expect(warnings.map((w) => w.kind)).toContain('target-offline');
    const offline = warnings.find((w) => w.kind === 'target-offline');
    expect(offline?.tone).toBe('error');
    expect(offline?.message).toContain('hard pin');
  });

  it('warns when role:pooled has no online pooled runners', () => {
    const warnings = getRunnerTargetWarnings({
      target: 'role:pooled',
      runners: [pooledOfflineBox],
    });
    expect(warnings.map((w) => w.kind)).toContain('no-pooled-runners');
    expect(
      getRunnerTargetWarnings({ target: 'role:pooled', runners: [online] }).some(
        (w) => w.kind === 'no-pooled-runners',
      ),
    ).toBe(false);
  });

  it('flags Strata-only and draining pinned runners', () => {
    const strata = makeRunner({ runnerId: 's1', agentExecution: false });
    const draining = makeRunner({
      runnerId: 'd1',
      updateStatus: {
        state: 'draining',
        targetVersion: '3.7.0',
        message: 'updating',
        progressPct: 40,
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    });
    expect(
      getRunnerTargetWarnings({ target: 'runner:s1', runners: [strata] }).map((w) => w.kind),
    ).toContain('strata-only');
    expect(
      getRunnerTargetWarnings({ target: 'runner:d1', runners: [draining] }).map((w) => w.kind),
    ).toContain('draining');
  });

  it('notes dedicated runners as allowed via explicit selection', () => {
    const dedicated = makeRunner({ runnerId: 'desk', dedicated: true, hostname: 'chris-desktop' });
    const warnings = getRunnerTargetWarnings({
      target: 'runner:desk',
      runners: [dedicated],
    });
    const note = warnings.find((w) => w.kind === 'dedicated-override');
    expect(note?.tone).toBe('info');
    expect(note?.message).toContain('allowed via explicit selection');
  });

  it('warns about labels no eligible runner advertises, including implicit computer-use', () => {
    const warnings = getRunnerTargetWarnings({
      target: 'runner:online-1',
      runners: [online],
      effectiveRequiredLabels: ['godot'],
      computerUse: true,
    });
    const missing = warnings.find((w) => w.kind === 'missing-labels');
    expect(missing).toMatchObject({ tone: 'warn' });
    expect(missing && 'labels' in missing ? missing.labels : []).toEqual([
      'godot',
      'computer-use',
    ]);

    // No warning when eligible runners cover everything.
    const labelled = makeRunner({ runnerId: 'ok', labels: ['godot', 'computer-use'] });
    expect(
      getRunnerTargetWarnings({
        target: 'runner:ok',
        runners: [labelled],
        effectiveRequiredLabels: ['godot'],
        computerUse: true,
      }).some((w) => w.kind === 'missing-labels'),
    ).toBe(false);
  });

  it('warns on worktree switch away from the last runner, never for Auto', () => {
    const lastRan = makeRunner({ runnerId: 'last-box', hostname: 'last-box', role: 'local' });
    const runners = [online, lastRan];

    // Switching to a different device warns.
    const switched = getRunnerTargetWarnings({
      target: 'runner:online-1',
      runners,
      lastRunnerId: 'last-box',
    });
    const warning = switched.find((w) => w.kind === 'worktree-switch');
    expect(warning?.tone).toBe('warn');
    expect(warning?.message).toContain('last-box');

    // Staying on the same runner does not warn.
    expect(
      getRunnerTargetWarnings({
        target: 'runner:last-box',
        runners,
        lastRunnerId: 'last-box',
      }).some((w) => w.kind === 'worktree-switch'),
    ).toBe(false);

    // Pooled excludes a local last runner, so it warns.
    expect(
      getRunnerTargetWarnings({
        target: 'role:pooled',
        runners,
        lastRunnerId: 'last-box',
      }).some((w) => w.kind === 'worktree-switch'),
    ).toBe(true);

    // Pooled with a pooled last runner does not warn.
    const pooledLast = makeRunner({ runnerId: 'pooled-last' });
    expect(
      getRunnerTargetWarnings({
        target: 'role:pooled',
        runners: [...runners, pooledLast],
        lastRunnerId: 'pooled-last',
      }).some((w) => w.kind === 'worktree-switch'),
    ).toBe(false);

    // Auto routing may land on the last runner, so it never warns.
    expect(
      getRunnerTargetWarnings({
        target: null,
        runners,
        lastRunnerId: 'last-box',
      }).some((w) => w.kind === 'worktree-switch'),
    ).toBe(false);
  });
});

describe('runnerTargetWarningToneClasses', () => {
  it('maps each tone to distinct Tailwind classes', () => {
    expect(runnerTargetWarningToneClasses('error')).toContain('border-rose');
    expect(runnerTargetWarningToneClasses('warn')).toContain('border-amber');
    expect(runnerTargetWarningToneClasses('info')).toContain('border-indigo');
  });
});