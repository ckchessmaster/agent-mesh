import { describe, expect, it } from 'vitest';
import type { RunnerInfo, RunnerStrataStatus } from './schemas/runner-rpc.js';
import { matchProviderToStrataRunner } from './strata-match.js';

const NOW = '2026-12-10T00:00:00.000Z';

function makeStrataStatus(overrides: Partial<RunnerStrataStatus> = {}): RunnerStrataStatus {
  return {
    installed: true,
    state: 'stopped',
    preset: 'qwen4-lan',
    availablePresets: ['qwen4-lan'],
    expectedAccess: 'lan',
    configuredAccess: 'lan',
    port: 8080,
    lanAddresses: ['192.168.20.159'],
    endpoints: ['http://192.168.20.159:8080'],
    bindStatus: 'not_listening',
    bindOk: false,
    listenAddresses: [],
    healthOk: false,
    modelsOk: false,
    modelId: 'Qwen4-35B-A3B',
    contextTokens: 262144,
    expectedContextTokens: 262144,
    freeMemoryMb: 40000,
    firewallRuleOk: true,
    autoStartEnabled: false,
    idleStopMinutes: 0,
    warnings: [],
    lastError: null,
    checkedAt: NOW,
    ...overrides,
  };
}

function makeRunner(overrides: Partial<RunnerInfo> = {}): RunnerInfo {
  return {
    runnerId: 'chris-desktop',
    hostname: 'CHRIS-DESKTOP',
    platform: 'win32',
    version: '3.14.0',
    role: 'local',
    labels: [],
    priority: 10,
    dedicated: false,
    acceptingWork: true,
    capabilities: [],
    activeTurnIds: [],
    connectedAt: NOW,
    lastHeartbeatAt: NOW,
    strata: makeStrataStatus(),
    ...overrides,
  };
}

describe('matchProviderToStrataRunner', () => {
  it('matches LAN IP with /v1 path and explicit port', () => {
    const runner = makeRunner();
    expect(matchProviderToStrataRunner('http://192.168.20.159:8080/v1', [runner])?.runnerId).toBe(
      'chris-desktop',
    );
    expect(matchProviderToStrataRunner('http://192.168.20.159:8080', [runner])?.runnerId).toBe(
      'chris-desktop',
    );
  });

  it('matches runner hostname case-insensitively and .local / FQDN aliases', () => {
    const runner = makeRunner({ hostname: 'CHRIS-DESKTOP' });
    expect(matchProviderToStrataRunner('http://chris-desktop:8080/v1', [runner])?.runnerId).toBe(
      'chris-desktop',
    );
    expect(
      matchProviderToStrataRunner('http://chris-desktop.local:8080/v1', [runner])?.runnerId,
    ).toBe('chris-desktop');
    expect(
      matchProviderToStrataRunner('http://chris-desktop.lan:8080/v1', [runner])?.runnerId,
    ).toBe('chris-desktop');

    const fqdnRunner = makeRunner({ hostname: 'workstation.home.arpa' });
    expect(matchProviderToStrataRunner('http://workstation:8080/v1', [fqdnRunner])?.runnerId).toBe(
      'chris-desktop',
    );
  });

  it('matches public host aliases in lanAddresses or endpoints', () => {
    const runner = makeRunner({
      strata: makeStrataStatus({
        lanAddresses: ['192.168.20.159', 'chris-pc.ts.net'],
        endpoints: ['http://192.168.20.159:8080', 'http://strata-box:8080'],
      }),
    });
    expect(matchProviderToStrataRunner('https://chris-pc.ts.net:8080/v1', [runner])?.runnerId).toBe(
      'chris-desktop',
    );
    expect(matchProviderToStrataRunner('http://strata-box:8080/v1', [runner])?.runnerId).toBe(
      'chris-desktop',
    );
  });

  it('rejects port mismatches, uninstalled strata, and invalid URLs', () => {
    const runner = makeRunner();
    expect(matchProviderToStrataRunner('http://192.168.20.159:11434/v1', [runner])).toBeNull();
    expect(matchProviderToStrataRunner('http://192.168.20.159/v1', [runner])).toBeNull();
    expect(matchProviderToStrataRunner('not-a-url', [runner])).toBeNull();
    expect(matchProviderToStrataRunner(null, [runner])).toBeNull();

    const defaultPortRunner = makeRunner({
      strata: makeStrataStatus({ port: 80, endpoints: ['http://192.168.20.159'] }),
    });
    expect(
      matchProviderToStrataRunner('http://192.168.20.159/v1', [defaultPortRunner])?.runnerId,
    ).toBe('chris-desktop');

    const uninstalledRunner = makeRunner({
      strata: makeStrataStatus({ installed: false }),
    });
    expect(
      matchProviderToStrataRunner('http://192.168.20.159:8080/v1', [uninstalledRunner]),
    ).toBeNull();
  });
});
