import { pathToFileURL } from 'node:url';
import os from 'node:os';
import { HarnessTypeSchema, type RunnerToServerMessage } from '@agentmesh/shared';
import { loadRunnerConfig, type RunnerConfig } from './config.js';
import { HarnessTurnExecutor } from './harnesses/index.js';
import { CompanionMonitor } from './health/companion-monitor.js';
import { RunnerDaemon, type RunnerDaemonOptions } from './runner-daemon.js';
import { createRunnerShipHandler } from './ship/index.js';

export * from './config.js';
export * from './process/kill-tree.js';
export * from './process/terminal-manager.js';
export * from './git/worktree-manager.js';
export * from './ws/runner-client.js';
export * from './harnesses/index.js';
export * from './health/companion-monitor.js';
export * from './homelab/index.js';
export * from './ship/index.js';
export * from './runner-daemon.js';

export interface RunnerRuntime {
  daemon: RunnerDaemon;
  turnExecutor: HarnessTurnExecutor;
  companionMonitor: CompanionMonitor;
  start(): void;
  stop(): Promise<void>;
}

export function createRunnerRuntime(
  config: RunnerConfig,
  options: Omit<RunnerDaemonOptions, 'config'> = {},
): RunnerRuntime {
  let daemonRef: RunnerDaemon | null = null;
  const turnExecutor =
    options.turnExecutor instanceof HarnessTurnExecutor
      ? options.turnExecutor
      : new HarnessTurnExecutor({
          stateRoot: config.stateRoot,
          allowedWrapperBinaries: config.allowedWrapperBinaries,
          getAllowedWrapperBinaries: () =>
            daemonRef?.getEffectiveAllowedWrapperBinaries() ?? config.allowedWrapperBinaries,
          enableBaseUrlPreflight: true,
        });
  const companionMonitor = new CompanionMonitor({
    runnerId: config.runnerId,
    detectCapabilities: options.detectCapabilities,
    getAllowedWrapperBinaries: () =>
      daemonRef?.getEffectiveAllowedWrapperBinaries() ?? config.allowedWrapperBinaries,
    probeOnStart: false,
    sendReport: (message) => {
      return daemonRef?.wsClient.send(message) ?? false;
    },
    logger: options.logger,
  });

  const daemon = new RunnerDaemon({
    ...options,
    config,
    turnExecutor: options.turnExecutor ?? turnExecutor,
    shipActionHandler: options.shipActionHandler ?? createRunnerShipHandler(),
    onConnected: () => {
      options.onConnected?.();
      void companionMonitor.probeOnce();
    },
    onSyncProviderProbes: (targets) => {
      options.onSyncProviderProbes?.(targets);
      companionMonitor.setProviderTargets(targets);
    },
  });
  daemonRef = daemon;

  return {
    daemon,
    turnExecutor,
    companionMonitor,
    start() {
      daemon.start();
      companionMonitor.start();
    },
    async stop() {
      companionMonitor.stop();
      await daemon.stop();
    },
  };
}

export function createRunnerHello(runnerId: string): RunnerToServerMessage {
  return {
    type: 'runner_hello',
    runnerId,
    hostname: process.env.HOSTNAME ?? (os.hostname() || 'localhost'),
    platform: process.platform,
    version: '3.0.0',
    capabilities: HarnessTypeSchema.options.map((harness) => ({
      harness,
      available: false,
    })),
    activeTurnIds: [],
    timestamp: new Date().toISOString(),
  };
}

const isEntryPoint =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntryPoint) {
  const config = loadRunnerConfig();
  const runtime = createRunnerRuntime(config);

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[runner] Received ${signal}, shutting down runner "${config.runnerId}"...`);
    void runtime.stop().finally(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  console.log(
    `[runner] Starting AgentMesh v3 runner "${config.runnerId}" -> ${config.serverWsUrl} (maxConcurrentTurns=${config.maxConcurrentTurns})`,
  );
  runtime.start();
}

