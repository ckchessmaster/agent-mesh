import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HarnessTypeSchema, type RunnerToServerMessage } from '@agentmesh/shared';
import {
  parseDesktopMcpCliArgs,
  runDesktopMcpServerStdio,
} from './desktop/index.js';
import { parseMemoryMcpCliArgs, runMemoryMcpServerStdio } from './memory/index.js';
import { parseEphemeralDbMcpCliArgs, runEphemeralDbMcpServerStdio } from './ephemeral-db/index.js';
import {
  parseArtifactsMcpCliArgs,
  runArtifactsMcpServerStdio,
} from './artifacts/index.js';
import { parseSkillsMcpCliArgs, runSkillsMcpServerStdio } from './skills/index.js';
import {
  parseMcpApprovalProxyCliArgs,
  parseMcpApprovalProxyConfig,
  runMcpApprovalProxyStdio,
} from './mcp/approval-proxy.js';
import { readFile } from 'node:fs/promises';
import {
  acquireInstanceLock,
  ensureWindowsAutostart,
  getWindowsAutostartStatus,
  installRotatingFileLogger,
  installWindowsAutostart,
  resolveShouldEnableFileLogger,
  RUNNER_LOCK_FILENAME,
  RUNNER_LOG_FILENAME,
  uninstallWindowsAutostart,
} from './autostart/index.js';
import { loadEnvFileIfPresent, loadRunnerConfig, resolveTrayEnabled, type RunnerConfig } from './config.js';
import {
  PowerShellTrayTransport,
  runRelaunchHelper,
  spawnDetachedRelaunchHelper,
  WindowsTrayController,
} from './tray/index.js';
import {
  RAM_HELPER_PURGE_FLAG,
  getRamHelperStatus,
  installRamHelper,
  runWindowsRamPurge,
  uninstallRamHelper,
} from './memory/windows-ram-helper.js';
import { HarnessTurnExecutor } from './harnesses/index.js';
import { CompanionMonitor } from './health/companion-monitor.js';
import { PlaywrightSessionManager } from './desktop/playwright-session-manager.js';
import { hydrateProcessPathFromWindowsRegistry } from './process/path-resolver.js';
import { RunnerDaemon, type RunnerDaemonOptions } from './runner-daemon.js';
import { createRunnerShipHandler } from './ship/index.js';
import {
  cleanupStaleUpdateArtifacts,
  isStagedUpdateBinaryPath,
  isStandaloneRunnerBinary,
  runApplyUpdateHelper,
} from './updater/self-updater.js';

export * from './autostart/index.js';
export * from './config.js';
export * from './process/kill-tree.js';
export * from './process/path-resolver.js';
export * from './process/terminal-manager.js';
export * from './git/worktree-manager.js';
export * from './ws/runner-client.js';
export * from './harnesses/index.js';
export * from './health/companion-monitor.js';
export * from './homelab/index.js';
export * from './ship/index.js';
export * from './desktop/index.js';
export * from './memory/index.js';
export * from './artifacts/index.js';
export * from './skills/index.js';
export * from './updater/self-updater.js';
export * from './tray/index.js';
export * from './strata/index.js';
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
  const playwrightSessionManager =
    options.playwrightSessionManager ??
    new PlaywrightSessionManager({
      stateRoot: config.stateRoot,
      headless: config.playwrightHeadless,
      playwrightMcpCommand: config.playwrightMcpCommand,
      idleTimeoutMs: config.playwrightIdleTimeoutMs,
      logger: options.logger,
    });
  const turnExecutor =
    options.turnExecutor instanceof HarnessTurnExecutor
      ? options.turnExecutor
      : new HarnessTurnExecutor({
          stateRoot: config.stateRoot,
          serverWsUrl: config.serverWsUrl,
          allowedWrapperBinaries: config.allowedWrapperBinaries,
          getAllowedWrapperBinaries: () =>
            daemonRef?.getEffectiveAllowedWrapperBinaries() ?? config.allowedWrapperBinaries,
          getBinaryOverride: (harness) =>
            daemonRef?.getHarnessBinaryPath(harness) ?? undefined,
          resolveCompanionVaultKeys: (binary) =>
            daemonRef?.resolveCompanionVaultKeys(binary) ?? [binary],
          enableBaseUrlPreflight: true,
          playwrightHeadless: config.playwrightHeadless,
          playwrightMcpCommand: config.playwrightMcpCommand,
          playwrightSessionManager,
          allowVisionFallback: config.allowVisionFallback,
        });
  const companionMonitor = new CompanionMonitor({
    runnerId: config.runnerId,
    stateRoot: config.stateRoot,
    detectCapabilities: options.detectCapabilities,
    getAllowedWrapperBinaries: () =>
      daemonRef?.getEffectiveAllowedWrapperBinaries() ?? config.allowedWrapperBinaries,
    resolveCompanionVaultKeys: (binary) =>
      daemonRef?.resolveCompanionVaultKeys(binary) ?? [binary],
    shouldProbeCompanionCommand: (binary) =>
      daemonRef?.shouldProbeCompanionCommand(binary) ?? true,
    onCommandProbeComplete: (binary, probe) => {
      if (probe?.authFailure) {
        // The backend rejected the companion's credentials (e.g. aip's
        // `credential identity request refused` after its OAuth refresh token
        // was rotated on another runner). The CLI may have rewritten its local
        // vault to a revoked/degraded state — rehashing and fanning that out
        // as a "rotation" would clobber the still-valid token on every peer
        // and force a fresh login everywhere.
        options.logger?.warn?.(
          `[runner] Skipping companion auth bundle refresh after probe (${binary}): backend rejected credentials (authFailure)`,
        );
        return undefined;
      }
      return daemonRef
        ? daemonRef.refreshAppliedCompanionBundles(
            daemonRef.resolveCompanionVaultKeys(binary),
          )
        : undefined;
    },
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
    playwrightSessionManager,
    shipActionHandler: options.shipActionHandler ?? createRunnerShipHandler(),
    onConnected: () => {
      options.onConnected?.();
      const d = daemonRef;
      if (d) {
        void d
          .waitForInitialAuthSync(5_000)
          .catch(() => undefined)
          .then(() => companionMonitor.probeOnce());
      } else {
        void companionMonitor.probeOnce();
      }
    },
    onSyncProviderProbes: (targets, syncOptions) => {
      options.onSyncProviderProbes?.(targets, syncOptions);
      companionMonitor.setProviderTargets(targets, syncOptions);
    },
    onStrataActionCompleted: (outcome) => {
      options.onStrataActionCompleted?.(outcome);
      void companionMonitor.probeOnce();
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

export interface DetectEntryPointOptions {
  standaloneBinary?: boolean;
  isSea?: boolean;
  argv1?: string;
  metaMain?: boolean;
  metaUrl?: string;
  platform?: NodeJS.Platform;
}

export function detectIsEntryPoint(options: DetectEntryPointOptions = {}): boolean {
  if (
    isStandaloneRunnerBinary({
      standaloneBinary: options.standaloneBinary,
      isSea: options.isSea,
      argv1: options.argv1,
    })
  ) {
    return true;
  }

  const argv1 = options.argv1 ?? process.argv[1];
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
  if (argv.includes('--apply-update')) {
    const exitCode = await runApplyUpdateHelper(argv);
    process.exit(exitCode);
    return;
  }

  if (isStagedUpdateBinaryPath(process.execPath)) {
    console.error(
      `[runner] Refusing to start directly from temporary update binary "${process.execPath}". Please launch the main runner executable instead.`,
    );
    process.exit(2);
    return;
  }

  if (argv.includes('--relaunch')) {
    const exitCode = await runRelaunchHelper(argv);
    process.exit(exitCode);
    return;
  }

  // Strictly-scoped standby purge invoked by the elevated AgentMeshRamPurgeHelper
  // Task Scheduler task. Takes no user-controlled parameters.
  if (argv.includes(RAM_HELPER_PURGE_FLAG)) {
    const result = await runWindowsRamPurge();
    console.log(JSON.stringify(result));
    process.exit(result.ok ? 0 : 1);
    return;
  }

  if (argv.includes('--desktop-mcp-server')) {
    const mcpArgs = parseDesktopMcpCliArgs(argv.slice(2));
    await runDesktopMcpServerStdio({
      worktreePath: mcpArgs.worktreePath,
      allowVisionFallback: mcpArgs.allowVisionFallback,
    });
    process.exit(0);
    return;
  }

  if (argv.includes('--memory-mcp-server')) {
    const mcpArgs = parseMemoryMcpCliArgs(argv.slice(2));
    await runMemoryMcpServerStdio({
      apiBaseUrl: mcpArgs.apiBaseUrl,
      turnToken: mcpArgs.turnToken,
      projectId: mcpArgs.projectId,
      sessionId: mcpArgs.sessionId,
      turnId: mcpArgs.turnId,
    });
    process.exit(0);
    return;
  }

  if (argv.includes('--ephemeral-db-mcp-server')) {
    const mcpArgs = parseEphemeralDbMcpCliArgs(argv.slice(2));
    await runEphemeralDbMcpServerStdio({
      apiBaseUrl: mcpArgs.apiBaseUrl,
      turnToken: mcpArgs.turnToken,
      runnerId: mcpArgs.runnerId,
    });
    process.exit(0);
    return;
  }

  if (argv.includes('--artifacts-mcp-server')) {
    const mcpArgs = parseArtifactsMcpCliArgs(argv.slice(2));
    await runArtifactsMcpServerStdio({
      apiBaseUrl: mcpArgs.apiBaseUrl,
      turnToken: mcpArgs.turnToken,
      projectId: mcpArgs.projectId,
      sessionId: mcpArgs.sessionId,
      turnId: mcpArgs.turnId,
      planMode: mcpArgs.planMode,
    });
    process.exit(0);
    return;
  }

  if (argv.includes('--skills-mcp-server')) {
    const mcpArgs = parseSkillsMcpCliArgs(argv.slice(2));
    await runSkillsMcpServerStdio({
      skillsFilePath: mcpArgs.skillsFilePath,
    });
    process.exit(0);
    return;
  }

  if (argv.includes('--mcp-approval-proxy')) {
    // Built-in gated MCP proxy: the harness only ever sees this runner
    // executable + a per-turn 0600 config file path, never the upstream
    // command/URL/credentials. Secrets stay inside the config file.
    const proxyArgs = parseMcpApprovalProxyCliArgs(argv.slice(2));
    const rawConfig = await readFile(proxyArgs.configFilePath, 'utf8');
    const config = parseMcpApprovalProxyConfig(JSON.parse(rawConfig));
    await runMcpApprovalProxyStdio({ config });
    process.exit(0);
    return;
  }

  const isStandalone = isStandaloneRunnerBinary();
  const runnerDir = isStandalone ? path.dirname(process.execPath) : path.resolve('.');

  const envCandidates = [
    path.join(path.dirname(process.execPath), '.env'),
    path.resolve('.env'),
  ];
  const loadedEnvPath = loadEnvFileIfPresent(envCandidates);
  const config = loadRunnerConfig();

  if (argv.includes('--install-autostart')) {
    const result = await installWindowsAutostart({
      taskName: config.autoStartTaskName,
      exePath: process.execPath,
    });
    console.log(
      `[runner] Installed Windows logon autostart task "${result.taskName}" (${result.spec.command} ${result.spec.arguments})`,
    );
    process.exit(0);
    return;
  }

  if (argv.includes('--uninstall-autostart')) {
    const result = await uninstallWindowsAutostart({
      taskName: config.autoStartTaskName,
    });
    console.log(
      result.removed
        ? `[runner] Removed Windows logon autostart task "${result.taskName}"`
        : `[runner] Windows logon autostart task "${result.taskName}" was not installed`,
    );
    process.exit(0);
    return;
  }

  if (argv.includes('--autostart-status')) {
    const status = await getWindowsAutostartStatus({
      taskName: config.autoStartTaskName,
    });
    console.log(JSON.stringify(status, null, 2));
    process.exit(0);
    return;
  }

  // Optional one-time elevated standby-purge helper (SYSTEM Task Scheduler
  // task). Install must run once from an elevated PowerShell.
  if (argv.includes('--install-ram-helper')) {
    try {
      const result = await installRamHelper({ exePath: process.execPath });
      console.log(
        `[runner] Installed elevated RAM purge helper task "${result.taskName}" (runs "${result.exePath}" ${RAM_HELPER_PURGE_FLAG} as SYSTEM on demand).`,
      );
      process.exit(0);
    } catch (err) {
      console.error(
        `[runner] Failed to install RAM purge helper: ${err instanceof Error ? err.message : String(err)}`,
      );
      process.exit(1);
      return;
    }
  }

  if (argv.includes('--uninstall-ram-helper')) {
    const result = await uninstallRamHelper();
    console.log(
      result.removed
        ? `[runner] Removed RAM purge helper task "${result.taskName}"`
        : `[runner] RAM purge helper task "${result.taskName}" was not installed`,
    );
    process.exit(0);
    return;
  }

  if (argv.includes('--ram-helper-status')) {
    const status = await getRamHelperStatus();
    console.log(JSON.stringify(status, null, 2));
    process.exit(0);
    return;
  }

  if (
    resolveShouldEnableFileLogger({
      argv,
      logFile: config.logFile,
      isStandalone,
    })
  ) {
    const logPath = config.logFile ?? path.join(runnerDir, RUNNER_LOG_FILENAME);
    installRotatingFileLogger({ logPath });
  }

  if (loadedEnvPath) {
    console.log(`[runner] Loaded environment from ${loadedEnvPath}`);
  } else {
    console.log(
      `[runner] No .env file found (checked ${envCandidates.join(', ')}); using process environment`,
    );
  }

  let releaseLock: (() => void) | undefined;
  if (isStandalone || argv.includes('--background')) {
    const lockResult = acquireInstanceLock({
      lockPath: path.join(runnerDir, RUNNER_LOCK_FILENAME),
      runnerId: config.runnerId,
    });
    if (!lockResult.acquired) {
      console.log(
        `[runner] Another runner instance is already running (pid=${lockResult.existing.pid}, runnerId=${lockResult.existing.runnerId}, lock=${lockResult.lockPath}); exiting.`,
      );
      process.exit(0);
      return;
    }
    releaseLock = lockResult.release;
    process.on('exit', () => {
      releaseLock?.();
    });
  }

  if (isStandalone) {
    void cleanupStaleUpdateArtifacts(path.dirname(process.execPath));
  }

  await hydrateProcessPathFromWindowsRegistry(process.env);

  if (config.autoStart && process.platform === 'win32') {
    const autostartResult = await ensureWindowsAutostart({
      taskName: config.autoStartTaskName,
      exePath: process.execPath,
    });
    if (autostartResult.action === 'installed' || autostartResult.action === 'updated') {
      console.log(
        `[runner] Windows logon autostart task "${autostartResult.taskName}" ${autostartResult.action}.`,
      );
    } else if (autostartResult.action === 'failed') {
      console.warn(
        `[runner] Failed to reconcile Windows logon autostart task "${autostartResult.taskName}": ${autostartResult.error}`,
      );
    }
  }

  const logPath = config.logFile ?? path.join(runnerDir, RUNNER_LOG_FILENAME);
  let trayController: WindowsTrayController | null = null;
  const runtime = createRunnerRuntime(config, {
    onReleaseInstanceLock: () => releaseLock?.(),
    onConnected: () => {
      trayController?.notifyStateChanged();
    },
    onDisconnected: () => {
      trayController?.notifyStateChanged();
    },
    onStateChange: () => {
      trayController?.notifyStateChanged();
    },
    onStrataStatusChange: (status) => {
      trayController?.updateStrataStatus(status);
    },
    onStrataActionCompleted: (outcome) => {
      trayController?.updateStrataStatus(outcome.status);
    },
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[runner] Received ${signal}, shutting down runner "${config.runnerId}"...`);
    const stopTray = trayController ? trayController.dispose() : Promise.resolve();
    void Promise.allSettled([stopTray, runtime.stop()]).finally(() => {
      releaseLock?.();
      process.exit(0);
    });
  };

  if (resolveTrayEnabled(config, argv)) {
    trayController = new WindowsTrayController({
      daemon: runtime.daemon,
      transport: new PowerShellTrayTransport(),
      logFilePath: logPath,
      runnerDir,
      autostart: {
        supported: process.platform === 'win32',
        getStatus: () => getWindowsAutostartStatus({ taskName: config.autoStartTaskName }),
        install: async () => {
          await installWindowsAutostart({
            taskName: config.autoStartTaskName,
            exePath: process.execPath,
          });
        },
        uninstall: async () => {
          await uninstallWindowsAutostart({ taskName: config.autoStartTaskName });
        },
      },
      onQuit: () => shutdown('TRAY_QUIT'),
      onRestart: () => {
        try {
          spawnDetachedRelaunchHelper({
            targetPath: process.execPath,
            parentPid: process.pid,
          });
        } catch (err) {
          console.error(
            `[runner] Failed to spawn relaunch helper: ${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }
        shutdown('TRAY_RESTART');
      },
      logger: console,
    });
    void trayController.start().catch((err: unknown) => {
      console.warn(
        `[runner] Windows system tray failed to start (continuing headless): ${err instanceof Error ? err.message : String(err)}`,
      );
      trayController = null;
    });
  }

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

