import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRunnerConfig } from './config.js';

describe('loadRunnerConfig', () => {
  it('loads sensible defaults when env is empty', () => {
    const config = loadRunnerConfig({});
    expect(config.serverWsUrl).toBe('ws://127.0.0.1:3001/ws/runner');
    expect(config.runnerSharedSecret).toBe('dev-runner-secret');
    expect(config.runnerId).toBe(os.hostname() || 'runner-local');
    expect(config.workspacesRoot).toBe('/workspaces');
    expect(config.stateRoot).toBe('/workspaces/.state');
    expect(config.maxConcurrentTurns).toBe(4);
    expect(config.worktreeTtlHours).toBe(72);
    expect(config.heartbeatIntervalMs).toBe(15_000);
    expect(config.allowDbCompanions).toBe(true);
    expect(config.allowedWrapperBinaries).toEqual([]);
  });

  it('parses and coerces explicit env variables', () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: 'wss://mesh.example.com/ws/runner',
      RUNNER_SHARED_SECRET: 'super-secret-token',
      RUNNER_ID: 'runner-gpu-01',
      WORKSPACES_ROOT: '/var/agentmesh',
      MAX_CONCURRENT_TURNS: '8',
      WORKTREE_TTL_HOURS: '24',
      HEARTBEAT_INTERVAL_MS: '5000',
      ALLOW_DB_COMPANIONS: 'false',
      ALLOWED_WRAPPER_BINARIES: 'aip, custom-cli',
    });

    expect(config.serverWsUrl).toBe('wss://mesh.example.com/ws/runner');
    expect(config.runnerSharedSecret).toBe('super-secret-token');
    expect(config.runnerId).toBe('runner-gpu-01');
    expect(config.workspacesRoot).toBe('/var/agentmesh');
    expect(config.stateRoot).toBe(path.join('/var/agentmesh', '.state'));
    expect(config.maxConcurrentTurns).toBe(8);
    expect(config.worktreeTtlHours).toBe(24);
    expect(config.heartbeatIntervalMs).toBe(5_000);
    expect(config.allowDbCompanions).toBe(false);
    expect(config.allowedWrapperBinaries).toEqual(['aip', 'custom-cli']);
  });

  it('rejects non-WebSocket SERVER_WS_URL protocols', () => {
    expect(() =>
      loadRunnerConfig({
        SERVER_WS_URL: 'https://mesh.example.com/ws/runner',
      }),
    ).toThrow(/ws:\/\/ or wss:\/\//);
  });
});
