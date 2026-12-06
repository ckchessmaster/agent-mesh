import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { HarnessTypeSchema, type RunnerToServerMessage } from '@agentmesh/shared';
import {
  parseDesktopMcpCliArgs,
  runDesktopMcpServerStdio,
} from './desktop/index.js';
import { loadEnvFileIfPresent, loadRunnerConfig, type RunnerConfig } from './config.js';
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
export * from './desktop/index.js';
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
          playwrightHeadless: config.playwrightHeadless,
          playwrightMcpCommand: config.playwrightMcpCommand,
          allowVisionFallback: config.allowVisionFallback,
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
    version: process.env.RUNNER_VERSION?.trim() || '3.0.0',
    role: 'pooled',
    labels: [],
    capabilities: HarnessTypeSchema.options.map((harness) => ({
      harness,
      available: false,
    })),
    activeTurnIds: [],
    timestamp: new Date().toISOString(),
  };
}

function detectIsEntryPoint(): boolean {
  try {
    const sea = createRequire(import.meta.url)('node:sea') as { isSea?: () => boolean };
    if (typeof sea?.isSea === 'function' && sea.isSea()) {
      return true;
    }
  } catch {
    // node:sea unavailable or not running inside Node SEA
  }

  const meta = import.meta as ImportMeta & { main?: boolean };
  if (typeof meta.main === 'boolean') {
    return meta.main;
  }

  return (
    typeof process.argv[1] === 'string' &&
    import.meta.url === pathToFileURL(process.argv[1]).href
  );
}

const isEntryPoint = detectIsEntryPoint();

if (isEntryPoint) {
  if (process.argv.includes('--desktop-mcp-server')) {
    const mcpArgs = parseDesktopMcpCliArgs(process.argv.slice(2));
    await runDesktopMcpServerStdio({
      worktreePath: mcpArgs.worktreePath,
      allowVisionFallback: mcpArgs.allowVisionFallback,
    });
    process.exit(0);
  }

  loadEnvFileIfPresent([
    path.join(path.dirname(process.execPath), '.env'),
    path.resolve('.env'),
  ]);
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
    `[runner] Starting AgentMesh v3 runner "${config.runnerId}" role=${config.role} labels=[${config.labels.join(',')}] -> ${config.serverWsUrl} (maxConcurrentTurns=${config.maxConcurrentTurns})`,
  );
  runtime.start();
}

