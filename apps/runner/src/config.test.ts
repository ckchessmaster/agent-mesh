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
    expect(config.maxConcurrentTurns).toBe(8);
    expect(config.worktreeTtlHours).toBe(72);
    expect(config.worktreeGcIntervalMs).toBe(900_000);
    expect(config.worktreeMinFreeDiskMb).toBe(4096);
    expect(config.heartbeatIntervalMs).toBe(15_000);
    expect(config.allowDbCompanions).toBe(true);
    expect(config.allowedWrapperBinaries).toEqual([]);
    expect(config.role).toBe('pooled');
    expect(config.labels).toEqual([]);
    expect(config.runnerToken).toBeUndefined();
    expect(config.priority).toBe(100);
    expect(config.dedicated).toBe(false);
  });

  it('parses and coerces explicit env variables', () => {
    const config = loadRunnerConfig({
      SERVER_WS_URL: 'wss://mesh.example.com/ws/runner',
      RUNNER_SHARED_SECRET: 'super-secret-token',
      RUNNER_ID: 'runner-gpu-01',
      WORKSPACES_ROOT: '/var/agentmesh',
      MAX_CONCURRENT_TURNS: '8',
      WORKTREE_TTL_HOURS: '24',
      WORKTREE_GC_INTERVAL_MS: '60000',
      WORKTREE_MIN_FREE_DISK_MB: '8192',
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
    expect(config.worktreeGcIntervalMs).toBe(60_000);
    expect(config.worktreeMinFreeDiskMb).toBe(8192);
    expect(config.heartbeatIntervalMs).toBe(5_000);
    expect(config.allowDbCompanions).toBe(false);
    expect(config.allowedWrapperBinaries).toEqual(['aip', 'custom-cli']);
  });

  it('parses RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS and treats blank/whitespace values as unset', () => {
    expect(loadRunnerConfig({ RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS: '120000' }).playwrightIdleTimeoutMs).toBe(
      120_000,
    );
    expect(loadRunnerConfig({}).playwrightIdleTimeoutMs).toBeUndefined();
    expect(loadRunnerConfig({ RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS: '' }).playwrightIdleTimeoutMs).toBeUndefined();
    // Regression: a whitespace-only value used to coerce to 0 and fail .positive().
    expect(
      loadRunnerConfig({ RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS: '   ' }).playwrightIdleTimeoutMs,
    ).toBeUndefined();
    expect(() => loadRunnerConfig({ RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS: '0' })).toThrow();
    expect(() => loadRunnerConfig({ RUNNER_PLAYWRIGHT_IDLE_TIMEOUT_MS: 'abc' })).toThrow();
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

  it('parses RUNNER_PRIORITY and RUNNER_DEDICATED with role-based defaults', () => {
    expect(loadRunnerConfig({ RUNNER_ROLE: 'pooled' }).priority).toBe(100);
    expect(loadRunnerConfig({ RUNNER_ROLE: 'local' }).priority).toBe(10);

    const explicit = loadRunnerConfig({
      RUNNER_ROLE: 'local',
      RUNNER_PRIORITY: '900',
      RUNNER_DEDICATED: 'true',
    });
    expect(explicit.priority).toBe(900);
    expect(explicit.dedicated).toBe(true);

    const notDedicated = loadRunnerConfig({
      RUNNER_ROLE: 'local',
      RUNNER_PRIORITY: '0',
      RUNNER_DEDICATED: 'false',
    });
    expect(notDedicated.priority).toBe(0);
    expect(notDedicated.dedicated).toBe(false);

    expect(() => loadRunnerConfig({ RUNNER_PRIORITY: 'abc' })).toThrow();
    expect(() => loadRunnerConfig({ RUNNER_PRIORITY: '-1' })).toThrow();
    expect(() => loadRunnerConfig({ RUNNER_PRIORITY: '1001' })).toThrow();
    expect(() => loadRunnerConfig({ RUNNER_DEDICATED: 'maybe' })).toThrow();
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
      process.platform === 'win32' ? 'always' : 'off',
    );
    const legacy = loadRunnerConfig({
      RUNNER_KEEP_AWAKE: 'accepting_work',
    });
    expect(legacy.keepAwakePolicy).toBe('always');
  });

  it('parses RUNNER_STRATA_* and RUNNER_WORKLOAD_MODE config defaults and overrides', () => {
    const defaults = loadRunnerConfig({});
    expect(defaults.workloadMode).toBe('auto');
    expect(defaults.agentExecution).toBe(true);
    expect(defaults.gpuInference).toBeUndefined();
    expect(defaults.strata).toEqual({
      polystrataDir: '/workspaces/.state/polystrata',
      polystrataRepo: 'https://github.com/simplexai-labs/PolyStrata.git',
      polystrataRef: 'latest',
      dataDir: '/workspaces/.state/polystrata-data',
      expectedAccess: 'local',
      autoStartDefault: false,
      idleStopMinutesDefault: 0,
      startTimeoutMs: 180_000,
      minFreeRamMb: 12_288,
      publicHosts: [],
    });

    const gpuOnly = loadRunnerConfig({ RUNNER_WORKLOAD_MODE: 'gpu' });
    expect(gpuOnly.workloadMode).toBe('gpu');
    expect(gpuOnly.agentExecution).toBe(false);
    expect(gpuOnly.gpuInference).toBe(true);

    const projectsOnly = loadRunnerConfig({ RUNNER_WORKLOAD_MODE: 'projects' });
    expect(projectsOnly.agentExecution).toBe(true);
    expect(projectsOnly.gpuInference).toBe(false);

    const bothMode = loadRunnerConfig({ RUNNER_WORKLOAD_MODE: 'both' });
    expect(bothMode.agentExecution).toBe(true);
    expect(bothMode.gpuInference).toBe(true);

    const explicit = loadRunnerConfig({
      RUNNER_WORKLOAD_MODE: 'projects',
      RUNNER_GPU_INFERENCE: 'true',
      RUNNER_AGENT_EXECUTION: 'false',
      RUNNER_POLYSTRATA_DIR: 'C:\\AgentMesh\\polystrata',
      RUNNER_POLYSTRATA_REPO: 'https://mirror.example.com/PolyStrata.git',
      RUNNER_POLYSTRATA_REF: 'v0.6.0',
      RUNNER_STRATA_DATA_DIR: 'E:\\AI\\LLM\\PolyStrata-data',
      RUNNER_STRATA_ACCESS: 'local',
      RUNNER_STRATA_PORT: '8081',
      RUNNER_STRATA_AUTO_START: 'true',
      RUNNER_STRATA_IDLE_STOP_MINUTES: '45',
      RUNNER_STRATA_START_TIMEOUT_MS: '240000',
      RUNNER_STRATA_MIN_FREE_RAM_MB: '16384',
      RUNNER_STRATA_EXPECTED_CONTEXT: '262144',
      RUNNER_STRATA_PUBLIC_HOSTS: '192.168.20.159, chris-pc.ts.net',
    });
    expect(explicit.agentExecution).toBe(false);
    expect(explicit.gpuInference).toBe(true);
    expect(explicit.strata).toEqual({
      polystrataDir: 'C:\\AgentMesh\\polystrata',
      polystrataRepo: 'https://mirror.example.com/PolyStrata.git',
      polystrataRef: 'v0.6.0',
      dataDir: 'E:\\AI\\LLM\\PolyStrata-data',
      expectedAccess: 'local',
      port: 8081,
      autoStartDefault: true,
      idleStopMinutesDefault: 45,
      startTimeoutMs: 240_000,
      minFreeRamMb: 16_384,
      expectedContextTokens: 262_144,
      publicHosts: ['192.168.20.159', 'chris-pc.ts.net'],
    });
  });

  it('parses RUNNER_AUTO_START defaults and overrides', () => {
    expect(
      loadRunnerConfig({ RUNNER_ROLE: 'local' }, { platform: 'win32', isStandalone: true })
        .autoStart,
    ).toBe(true);
    expect(
      loadRunnerConfig({ RUNNER_ROLE: 'local' }, { platform: 'win32', isStandalone: false })
        .autoStart,
    ).toBe(false);
    expect(
      loadRunnerConfig({ RUNNER_ROLE: 'pooled' }, { platform: 'win32', isStandalone: true })
        .autoStart,
    ).toBe(false);
    expect(
      loadRunnerConfig(
        { RUNNER_ROLE: 'local', RUNNER_AUTO_START: 'false' },
        { platform: 'win32', isStandalone: true },
      ).autoStart,
    ).toBe(false);

    const custom = loadRunnerConfig({
      RUNNER_AUTO_START: 'true',
      RUNNER_AUTO_START_TASK_NAME: 'CustomRunnerTask',
      RUNNER_LOG_FILE: 'C:\\AgentMesh\\runner\\custom.log',
    });
    expect(custom.autoStart).toBe(true);
    expect(custom.autoStartTaskName).toBe('CustomRunnerTask');
    expect(custom.logFile).toBe('C:\\AgentMesh\\runner\\custom.log');
  });
});
