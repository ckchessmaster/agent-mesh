import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnvFileIfPresent, loadRunnerConfig } from './config.js';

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
    expect(config.role).toBe('pooled');
    expect(config.labels).toEqual([]);
    expect(config.runnerToken).toBeUndefined();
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

  it('parses local role, deduplicated labels, runner token, and RUNNER_* aliases', () => {
    const config = loadRunnerConfig({
      RUNNER_SERVER_URL: 'wss://mesh.example.com/ws/runner',
      RUNNER_TOKEN: 'per-runner-token',
      RUNNER_ROLE: 'local',
      RUNNER_LABELS: 'godot, windows, godot, gpu:rtx4080',
      RUNNER_WORKSPACES_ROOT: 'C:\\AgentMesh\\workspaces',
    });

    expect(config.serverWsUrl).toBe('wss://mesh.example.com/ws/runner');
    expect(config.runnerToken).toBe('per-runner-token');
    expect(config.role).toBe('local');
    expect(config.labels).toEqual(['godot', 'windows', 'gpu:rtx4080']);
    expect(config.workspacesRoot).toBe('C:\\AgentMesh\\workspaces');
    expect(config.stateRoot).toBe(path.join('C:\\AgentMesh\\workspaces', '.state'));
  });

  it('rejects invalid RUNNER_LABELS tokens', () => {
    expect(() =>
      loadRunnerConfig({
        RUNNER_LABELS: 'godot, bad label',
      }),
    ).toThrow(/Invalid RUNNER_LABELS/);

    expect(() =>
      loadRunnerConfig({
        RUNNER_LABELS: '../escape',
      }),
    ).toThrow(/Invalid RUNNER_LABELS/);
  });

  it('loads .env file values without overwriting already-set env vars', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-env-test-'));
    try {
      const envPath = path.join(tmpDir, '.env');
      fs.writeFileSync(
        envPath,
        [
          '# Local runner settings',
          'RUNNER_ROLE=local',
          'RUNNER_LABELS="godot,windows"',
          'RUNNER_SERVER_URL=wss://from-dotenv.example.com/ws/runner',
        ].join('\n'),
      );

      const targetEnv: NodeJS.ProcessEnv = {
        RUNNER_SERVER_URL: 'wss://already-set.example.com/ws/runner',
      };
      const loaded = loadEnvFileIfPresent([path.join(tmpDir, 'missing.env'), envPath], targetEnv);
      expect(loaded).toBe(envPath);
      expect(targetEnv.RUNNER_ROLE).toBe('local');
      expect(targetEnv.RUNNER_LABELS).toBe('godot,windows');
      expect(targetEnv.RUNNER_SERVER_URL).toBe('wss://already-set.example.com/ws/runner');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses RUNNER_KEEP_AWAKE policy and RUNNER_UPDATE_ALLOWED_HOSTS', () => {
    const explicit = loadRunnerConfig({
      RUNNER_KEEP_AWAKE: 'computer_use',
      RUNNER_UPDATE_ALLOWED_HOSTS: 'github.com, mirror.internal',
    });
    expect(explicit.keepAwakePolicy).toBe('computer_use');
    expect(explicit.updateAllowedHosts).toEqual(['github.com', 'mirror.internal']);

    const localDefault = loadRunnerConfig({
      RUNNER_ROLE: 'local',
    });
    expect(localDefault.keepAwakePolicy).toBe(
      process.platform === 'win32' ? 'accepting_work' : 'off',
    );
  });
});
