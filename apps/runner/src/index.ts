import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

declare const __AGENTMESH_STANDALONE_BINARY__: boolean | undefined;

export interface DetectEntryPointOptions {
  standaloneBinary?: boolean;
  isSea?: boolean;
  argv1?: string;
  metaMain?: boolean;
  metaUrl?: string;
  platform?: NodeJS.Platform;
}

export function detectIsEntryPoint(options: DetectEntryPointOptions = {}): boolean {
  const standalone =
    options.standaloneBinary ??
    (typeof __AGENTMESH_STANDALONE_BINARY__ === 'boolean' && __AGENTMESH_STANDALONE_BINARY__);
  if (standalone) {
    return true;
  }

  if (options.isSea === true) {
    return true;
  }
  if (options.isSea === undefined) {
    try {
      const sea = createRequire(import.meta.url)('node:sea') as { isSea?: () => boolean };
      if (typeof sea?.isSea === 'function' && sea.isSea()) {
        return true;
      }
    } catch {
      // node:sea unavailable or not running inside Node SEA
    }
  }

  const argv1 = options.argv1 ?? process.argv[1];
  if (typeof argv1 === 'string' && /(?:^|[\\/])(?:\$bunfs|~BUN)(?:[\\/]|$)/i.test(argv1)) {
    return true;
  }

  if (options.metaMain !== undefined) {
    return options.metaMain;
  }
  if (options.metaUrl === undefined && options.argv1 === undefined) {
    const metaMain = (import.meta as ImportMeta & { main?: boolean }).main;
    if (typeof metaMain === 'boolean') {
      return metaMain;
    }
  }

  if (typeof argv1 !== 'string' || !argv1) {
    return false;
  }

  const metaUrl = options.metaUrl ?? import.meta.url;
  try {
    const metaPath = path.resolve(fileURLToPath(metaUrl));
    const argvPath = path.resolve(argv1);
    const platform = options.platform ?? process.platform;
    if (platform === 'win32') {
      return metaPath.toLowerCase() === argvPath.toLowerCase();
    }
    return metaPath === argvPath;
  } catch {
    return metaUrl === pathToFileURL(argv1).href;
  }
}

export async function runRunnerCli(argv: string[] = process.argv): Promise<void> {
  if (argv.includes('--desktop-mcp-server')) {
    const mcpArgs = parseDesktopMcpCliArgs(argv.slice(2));
    await runDesktopMcpServerStdio({
      worktreePath: mcpArgs.worktreePath,
      allowVisionFallback: mcpArgs.allowVisionFallback,
    });
    process.exit(0);
    return;
  }

  const envCandidates = [
    path.join(path.dirname(process.execPath), '.env'),
    path.resolve('.env'),
  ];
  const loadedEnvPath = loadEnvFileIfPresent(envCandidates);
  if (loadedEnvPath) {
    console.log(`[runner] Loaded environment from ${loadedEnvPath}`);
  } else {
    console.log(
      `[runner] No .env file found (checked ${envCandidates.join(', ')}); using process environment`,
    );
  }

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

if (detectIsEntryPoint()) {
  void runRunnerCli().catch((err: unknown) => {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    console.error(`[runner] Fatal startup error: ${message}`);
    process.exit(1);
  });
}

