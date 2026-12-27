import { describe, expect, it } from 'vitest';
import type { RunnerStrataStatus } from '@agentmesh/shared';
import { StrataFleetManager } from './strata-fleet.js';
import type { StrataManager } from './strata-manager.js';

/**
 * Regression tests for StrataFleetManager instance identity (PR #281 review
 * blocking issue 3): StrataManager.probeStatus() returns a bare
 * RunnerStrataStatus without instanceId/displayName, so control()/updateConfig()
 * outcomes for secondary fleet instances used to flow through unchanged and
 * consumers (tray controller, web UI) defaulted every entry to 'default'.
 * enrichStatus() now attaches instanceId + displayName at the fleet boundary.
 *
 * Also covers review blocking issue 2 at the fleet layer: updateConfig() must
 * pass explicit null values (clear) through to the manager untouched instead
 * of dropping or coercing them.
 */

function makeBareStatus(overrides: Partial<RunnerStrataStatus> = {}): RunnerStrataStatus {
  return {
    installed: true,
    managed: true,
    gpuEligible: true,
    state: 'stopped',
    preset: null,
    availablePresets: [],
    expectedAccess: 'local',
    configuredAccess: null,
    port: 8080,
    lanAddresses: [],
    endpoints: [],
    bindStatus: 'not_listening',
    bindOk: false,
    listenAddresses: [],
    healthOk: false,
    modelsOk: false,
    modelId: null,
    availableModels: [],
    installedModels: [],
    contextTokens: null,
    expectedContextTokens: null,
    freeMemoryMb: null,
    firewallRuleOk: null,
    autoStartEnabled: false,
    idleStopMinutes: 0,
    warnings: [],
    lastError: null,
    checkedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeFakeManager(status: RunnerStrataStatus) {
  const calls: Array<{ method: 'control' | 'updateConfig'; args: unknown[] }> = [];
  const manager = {
    control: async (action: unknown, options: unknown = {}) => {
      calls.push({ method: 'control', args: [action, options] });
      return { ok: true, action, status, error: null, durationMs: 1 };
    },
    updateConfig: async (input: unknown) => {
      calls.push({ method: 'updateConfig', args: [input] });
      return { ok: true, action: 'config_update', status, error: null, durationMs: 1 };
    },
  };
  return { manager: manager as unknown as StrataManager, calls };
}

function makeFleet(
  primary: StrataManager,
  extra?: { instanceId: string; manager: StrataManager; displayName?: string },
): StrataFleetManager {
  const fleet = new StrataFleetManager({
    config: { stateRoot: 'C:\\AgentMesh\\.state' } as never,
    primaryManager: primary,
    platform: 'win32',
    readFileImpl: async () =>
      JSON.stringify({
        instances: extra
          ? [{ instanceId: extra.instanceId, ...(extra.displayName ? { displayName: extra.displayName } : {}) }]
          : [],
      }),
  });
  if (extra) {
    (fleet as unknown as { extraManagers: Map<string, StrataManager> }).extraManagers.set(
      extra.instanceId,
      extra.manager,
    );
  }
  return fleet;
}

describe('StrataFleetManager instance identity', () => {
  it('attaches instanceId "default" to control() outcomes for the primary manager', async () => {
    const { manager: primary } = makeFakeManager(makeBareStatus());
    const fleet = makeFleet(primary);

    const outcome = await fleet.control(undefined, 'start');
    expect(outcome.ok).toBe(true);
    expect(outcome.status.instanceId).toBe('default');
    expect(outcome.status.displayName).toBeUndefined();
  });

  it('attaches instanceId and displayName to control() outcomes for secondary instances', async () => {
    // Regression: before enrichStatus(), the bare status flowed through and
    // the tray controller keyed it as 'default', clobbering the default
    // instance's entry and losing the displayName.
    const { manager: primary } = makeFakeManager(makeBareStatus());
    const { manager: extraMgr, calls } = makeFakeManager(makeBareStatus({ port: 8081 }));
    const fleet = makeFleet(primary, {
      instanceId: 'qwen-35b',
      manager: extraMgr,
      displayName: 'Qwen 35B Lab',
    });

    const outcome = await fleet.control('qwen-35b', 'switch_model', { model: 'qwen36' });
    expect(outcome.ok).toBe(true);
    expect(calls[0]?.args[0]).toBe('switch_model');
    expect(outcome.status.instanceId).toBe('qwen-35b');
    expect(outcome.status.displayName).toBe('Qwen 35B Lab');
    expect(outcome.status.port).toBe(8081);
  });

  it('attaches fleet identity to updateConfig() outcomes for secondary instances', async () => {
    const { manager: primary } = makeFakeManager(makeBareStatus());
    const { manager: extraMgr } = makeFakeManager(makeBareStatus({ port: 8081 }));
    const fleet = makeFleet(primary, {
      instanceId: 'gemma-26b',
      manager: extraMgr,
      displayName: 'Gemma 26B',
    });

    const outcome = await fleet.updateConfig('gemma-26b', { autoStartEnabled: true });
    expect(outcome.ok).toBe(true);
    expect(outcome.status.instanceId).toBe('gemma-26b');
    expect(outcome.status.displayName).toBe('Gemma 26B');
  });

  it('omits displayName for instances without a configured display name', async () => {
    const { manager: primary } = makeFakeManager(makeBareStatus());
    const { manager: extraMgr } = makeFakeManager(makeBareStatus());
    const fleet = makeFleet(primary, { instanceId: 'plain', manager: extraMgr });

    const outcome = await fleet.control('plain', 'start');
    expect(outcome.status.instanceId).toBe('plain');
    expect('displayName' in outcome.status).toBe(false);
  });
});

describe('StrataFleetManager updateConfig null passthrough', () => {
  it('forwards explicit nulls (clear) to the underlying manager untouched', async () => {
    const { manager: primary } = makeFakeManager(makeBareStatus());
    const { manager: extraMgr, calls } = makeFakeManager(makeBareStatus({ port: 8081 }));
    const fleet = makeFleet(primary, { instanceId: 'qwen-35b', manager: extraMgr });

    await fleet.updateConfig('qwen-35b', {
      model: null,
      contextTokens: null,
      dataDir: null,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe('updateConfig');
    // null must survive as null ("clear this setting"); only omitted fields
    // should be absent/undefined ("leave unchanged").
    expect(calls[0]?.args[0]).toEqual({
      model: null,
      contextTokens: null,
      dataDir: null,
    });
  });

  it('preserves null vs undefined distinction for the primary manager too', async () => {
    const { manager: primary, calls } = makeFakeManager(makeBareStatus());
    const fleet = makeFleet(primary);

    await fleet.updateConfig(undefined, { model: null });
    expect(calls[0]?.args[0]).toEqual({ model: null });

    await fleet.updateConfig(undefined, { model: 'qwen36' });
    expect(calls[1]?.args[0]).toEqual({ model: 'qwen36' });
  });
});