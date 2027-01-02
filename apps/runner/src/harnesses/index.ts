import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildPlanModePrompt,
  extractAgentMeshArtifactsFromText,
  isAllowedEphemeralDbEnvVar,
  isAutopilotMode,
  isCustomEndpointBaseUrl,
  type HarnessType,
  type RunnerTurnEvent,
} from '@agentmesh/shared';
import { isValidCommandToken } from '../config.js';
import {
  probeCompanionHealthCommand,
  probeCustomEndpoint,
} from '../health/endpoint-probe.js';
import {
  killProcessTree,
  spawnInProcessGroup,
  type execInProcessGroup,
} from '../process/kill-tree.js';
import {
  findExecutableInPath,
  isBinaryInAllowSet,
  stripWindowsExecutableExtension,
} from '../process/path-resolver.js';
import type {
  TurnEventCallback,
  TurnExecutionRequest,
  TurnExecutionResult,
  TurnExecutor,
} from '../runner-daemon.js';
import { resolveAgyBrainArtifactDir } from './agy-acp-client.js';
import { AgyHarnessAdapter } from './agy-adapter.js';
import { buildCompanionVaultEnv } from './auth-bundle.js';
import {
  DEFAULT_WATCHED_ARTIFACTS,
  detectChangedArtifacts,
  snapshotArtifacts,
} from './artifacts.js';
import {
  formatPromptWithContext,
  stageProjectFiles,
  stageTurnAttachments,
} from './attachments.js';
import type { StageSkippedFile } from './attachments.js';
import {
  buildArtifactsSystemPrompt,
  buildComputerUseSystemPrompt,
  buildMemorySystemPrompt,
  memoryApiBaseUrlFromServerUrl,
  resolveArtifactsMcpCommand,
  resolveEphemeralDbMcpCommand,
  resolveMemoryMcpCommand,
  stageMcpConfigForTurn,
  type McpServerSpec,
  type StagedMcpConfig,
} from './mcp-config.js';
import { ClaudeHarnessAdapter } from './claude-adapter.js';
import {
  getDiscoveredModelContextWindow,
  resolveAipModelContextWindows,
  tightenAipCredentialDirs,
} from './cli-discovery.js';
import { CodexHarnessAdapter } from './codex-adapter.js';
import {
  estimateContextBreakdown,
  estimateDiscoveredSkillsChars,
  probeNativeContextBreakdown,
  readRepoInstructionStats,
} from './context-breakdown.js';
import { CopilotHarnessAdapter, readCopilotActiveAccount } from './copilot-adapter.js';
import {
  classifyHarnessError,
  isStandaloneQuotaOrRateLimitText,
} from './error-classifier.js';
import { discoverRunnerSkills } from './skill-discovery.js';
import { quarantineCorruptCodexState } from './state-recovery.js';
import { buildHomelabContextPrompt } from '../homelab/index.js';
import { buildSkillsSystemPrompt } from '../skills/index.js';
import type {
  ArtifactWatchEntry,
  CliHarnessAdapter,
  HarnessAttachmentInput,
  HarnessExecutorLogger,
  HarnessExecutorOptions,
  HarnessInvocation,
  HarnessTurnRequest,
  PersistentBrowserSessionManager,
} from './types.js';

const NOOP_LOGGER: HarnessExecutorLogger = {
  info() {},
  warn() {},
  error() {},
};

const DEFAULT_RUNNER_LOGGER: HarnessExecutorLogger = {
  info(message) {
    console.log(message);
  },
  warn(message) {
    console.warn(message);
  },
  error(message) {
    console.error(message);
  },
};

export * from './types.js';
export * from './error-classifier.js';
export * from './attachments.js';
export * from './artifacts.js';
export * from './mcp-config.js';
export * from './agy-adapter.js';
export * from './copilot-adapter.js';
export * from './claude-adapter.js';
export * from './codex-adapter.js';
export * from './cli-discovery.js';
export * from './harness-installer.js';
export * from './harness-manager.js';
export * from './context-breakdown.js';
export * from './quota-probe.js';
export * from './skill-discovery.js';
export * from './state-recovery.js';

export function createHarnessAdapter(harness: HarnessType): CliHarnessAdapter {
  switch (harness) {
    case 'agy':
      return new AgyHarnessAdapter();
    case 'copilot':
      return new CopilotHarnessAdapter();
    case 'claude':
      return new ClaudeHarnessAdapter();
    case 'codex':
      return new CodexHarnessAdapter();
  }
}

export function createDefaultHarnessAdapters(): Record<HarnessType, CliHarnessAdapter> {
  return {
    agy: new AgyHarnessAdapter(),
    copilot: new CopilotHarnessAdapter(),
    claude: new ClaudeHarnessAdapter(),
    codex: new CodexHarnessAdapter(),
  };
}

function collectAttachments(req: HarnessTurnRequest): HarnessAttachmentInput[] {
  const result: HarnessAttachmentInput[] = [];
  const seen = new Set<string>();

  for (const p of req.attachmentPaths ?? []) {
    const trimmed = p.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }

  for (const item of req.attachments ?? []) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        result.push(item);
      }
      continue;
    }

    if (item.contentBase64 !== undefined) {
      result.push(item);
      continue;
    }

    const key = item.path?.trim() || item.url?.trim() || '';
    if (key && !seen.has(key)) {
      seen.add(key);
      result.push(item);
    }
  }

  return result;
}

const MAX_CAPTURED_STREAM_CHARS = 128 * 1024;

function appendBounded(current: string, chunk: string): string {
  const combined = current + chunk;
  if (combined.length <= MAX_CAPTURED_STREAM_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_CAPTURED_STREAM_CHARS);
}

const MAX_WRAPPER_PREFIX_TOKENS = 8;

function getBinaryDir(binaryPath: string): string | undefined {
  const isWinPath = /^[A-Za-z]:[\\/]|^\\\\/.test(binaryPath);
  const dir = isWinPath ? path.win32.dirname(binaryPath) : path.dirname(binaryPath);
  if (!dir || dir === '.') {
    return undefined;
  }
  return dir;
}

function prependDirToPath(
  env: NodeJS.ProcessEnv,
  dir: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const existingPath = env[pathKey] ?? '';
  const delimiter = platform === 'win32' ? path.win32.delimiter : path.delimiter;
  const parts = existingPath.split(delimiter).filter((p) => p.length > 0);
  const isDuplicate = parts.some((p) =>
    platform === 'win32' ? p.toLowerCase() === dir.toLowerCase() : p === dir,
  );
  if (isDuplicate) {
    return env;
  }
  return {
    ...env,
    [pathKey]: parts.length > 0 ? `${dir}${delimiter}${existingPath}` : dir,
  };
}

export function applyCommandPrefix(
  invocation: HarnessInvocation,
  commandPrefix: readonly string[] | undefined,
  allowedWrapperBinaries: readonly string[],
  resolvedWrapperBin?: string,
): HarnessInvocation {
  if (!commandPrefix || commandPrefix.length === 0) {
    return invocation;
  }

  if (commandPrefix.length > MAX_WRAPPER_PREFIX_TOKENS) {
    throw new Error(
      `commandPrefix exceeds maximum of ${MAX_WRAPPER_PREFIX_TOKENS} tokens`,
    );
  }

  for (const token of commandPrefix) {
    if (!isValidCommandToken(token)) {
      throw new Error(`Invalid commandPrefix token "${token}"`);
    }
  }

  const [wrapperBin, ...wrapperArgs] = commandPrefix;
  if (!wrapperBin) {
    return invocation;
  }

  const allowSet = new Set<string>();
  for (const allowed of allowedWrapperBinaries) {
    const trimmed = allowed.trim();
    if (trimmed && trimmed !== '*') {
      allowSet.add(trimmed);
    }
  }

  if (!isBinaryInAllowSet(wrapperBin, allowSet)) {
    throw new Error(
      `Wrapper binary "${wrapperBin}" is not allowed by runner ALLOWED_WRAPPER_BINARIES`,
    );
  }

  return {
    ...invocation,
    command: resolvedWrapperBin?.trim() || wrapperBin,
    args: [...wrapperArgs, invocation.command, ...invocation.args],
  };
}

/**
 * Production `TurnExecutor` backed by the 4 CLI harness adapters (`agy`, `copilot`,
 * `claude`, `codex`). Handles attachment staging, process-group teardown on abort,
 * streaming JSONL normalization, error classification, and living artifact detection.
 */
export class HarnessTurnExecutor implements TurnExecutor {
  private readonly stateRoot: string;
  private readonly adapters: Record<HarnessType, CliHarnessAdapter>;
  private readonly binaryOverrides: Partial<Record<HarnessType, string>>;
  private readonly getBinaryOverride?: (harness: HarnessType) => string | undefined;
  private readonly allowedWrapperBinaries: readonly string[];
  private readonly getAllowedWrapperBinaries?: () => readonly string[];
  private readonly resolveCompanionVaultKeys?: (binary: string) => readonly string[];
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly killGraceMs: number;
  private readonly artifactFiles: readonly ArtifactWatchEntry[];
  private readonly fetchImpl?: typeof fetch;
  private readonly enableBaseUrlPreflight: boolean;
  private readonly preflightTimeoutMs: number;
  private readonly preflightExecImpl?: typeof execInProcessGroup;
  private readonly logger: HarnessExecutorLogger;
  private readonly platform?: NodeJS.Platform;
  private readonly playwrightHeadless: boolean;
  private readonly playwrightMcpCommand?: string;
  private readonly playwrightSessionManager?: PersistentBrowserSessionManager;
  private readonly allowVisionFallback: boolean;
  private readonly enableNativeContextProbe: boolean;
  private readonly serverWsUrl?: string;
  private readonly artifactVersions = new Map<string, number>();

  constructor(options: HarnessExecutorOptions) {
    this.stateRoot = options.stateRoot;
    this.adapters = {
      ...createDefaultHarnessAdapters(),
      ...(options.adapters ?? {}),
    };
    this.binaryOverrides = options.binaryOverrides ?? {};
    this.getBinaryOverride = options.getBinaryOverride;
    this.allowedWrapperBinaries = options.allowedWrapperBinaries ?? [];
    this.getAllowedWrapperBinaries = options.getAllowedWrapperBinaries;
    this.resolveCompanionVaultKeys = options.resolveCompanionVaultKeys;
    this.baseEnv = options.baseEnv ?? process.env;
    this.killGraceMs = options.killGraceMs ?? 1_500;
    this.artifactFiles = options.artifactFiles ?? DEFAULT_WATCHED_ARTIFACTS;
    this.fetchImpl = options.fetchImpl;
    this.enableBaseUrlPreflight = options.enableBaseUrlPreflight ?? false;
    this.preflightTimeoutMs = options.preflightTimeoutMs ?? 3_000;
    this.preflightExecImpl = options.preflightExecImpl;
    this.platform = options.platform;
    this.playwrightHeadless = options.playwrightHeadless ?? false;
    this.playwrightMcpCommand = options.playwrightMcpCommand;
    this.playwrightSessionManager = options.playwrightSessionManager;
    this.allowVisionFallback = options.allowVisionFallback ?? true;
    this.serverWsUrl = options.serverWsUrl;
    const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
    this.enableNativeContextProbe = options.enableNativeContextProbe ?? !isTestEnv;
    this.logger = options.logger ?? (isTestEnv ? NOOP_LOGGER : DEFAULT_RUNNER_LOGGER);
  }

  getAdapter(harness: HarnessType): CliHarnessAdapter {
    return this.adapters[harness];
  }

  /**
   * Resolves a first-class `kind: "strata"` dispatch target: rewrites the
   * harness base URL to the control-plane inference proxy (derived from the
   * server WS URL) and presents the scoped proxy token as the API key.
   */
  private resolveStrataProxyRequest(req: HarnessTurnRequest): HarnessTurnRequest {
    const target = req.strataProxy;
    if (!target) return req;
    const serverHttpBase = memoryApiBaseUrlFromServerUrl(this.serverWsUrl);
    if (!serverHttpBase) {
      this.logger.warn(
        '[runner] strataProxy requested but server WS URL cannot be resolved to an HTTP base URL',
      );
      return req;
    }
    const proxyBaseUrl =
      `${serverHttpBase}/api/strata/proxy/` +
      `${encodeURIComponent(target.runnerId)}/${encodeURIComponent(target.instanceId)}/v1`;
    return {
      ...req,
      baseUrl: proxyBaseUrl,
      env: {
        ...(req.env ?? {}),
        OPENAI_API_KEY: target.token,
        ANTHROPIC_AUTH_TOKEN: target.token,
        ANTHROPIC_API_KEY: target.token,
        API_KEY: target.token,
      },
    };
  }

  async executeTurn(
    rawReq: TurnExecutionRequest,
    onEvent: TurnEventCallback,
    signal: AbortSignal,
  ): Promise<TurnExecutionResult> {
    const req = this.resolveStrataProxyRequest(rawReq as HarnessTurnRequest);
    const startedAt = Date.now();
    const messageId = `msg_${crypto.randomUUID()}`;

    let toolCallCount = 0;
    let toolErrorCount = 0;
    let firstToolError: string | null = null;
    let resolvedAipContextWindowTokens: number | null = null;
    const discoveredContextWindowTokens = getDiscoveredModelContextWindow(
      req.harness,
      req.model,
    );
    let turnToolIoChars = 0;

    const emit = (event: RunnerTurnEvent) => {
      if (signal.aborted && event.type !== 'turn_cancelled') {
        // Drop trailing stdout-flush / artifact-extraction events emitted
        // after the turn was cancelled (e.g. while the subprocess is killed).
        return;
      }
      let outEvent = event;
      if (event.type === 'usage_recorded') {
        if (resolvedAipContextWindowTokens !== null) {
          outEvent = {
            ...event,
            contextWindowTokens: resolvedAipContextWindowTokens,
          };
        } else if (
          event.contextWindowTokens == null &&
          discoveredContextWindowTokens !== null
        ) {
          outEvent = {
            ...event,
            contextWindowTokens: discoveredContextWindowTokens,
          };
        }
      }
      if (outEvent.type === 'tool_call') {
        toolCallCount += 1;
        try {
          turnToolIoChars += outEvent.input !== undefined ? JSON.stringify(outEvent.input).length : 0;
        } catch {
          // Ignore non-serializable tool input
        }
      } else if (outEvent.type === 'tool_result') {
        try {
          turnToolIoChars += outEvent.output !== undefined ? JSON.stringify(outEvent.output).length : 0;
        } catch {
          // Ignore non-serializable tool output
        }
        if (outEvent.error) {
          turnToolIoChars += outEvent.error.length;
        }
        if (outEvent.status === 'failed') {
          toolErrorCount += 1;
          if (!firstToolError) {
            firstToolError = outEvent.error?.trim() || `Tool "${outEvent.toolName}" failed`;
          }
        }
      }
      onEvent(outEvent);
    };

    if (signal.aborted) {
      const reason =
        typeof signal.reason === 'string' && signal.reason.trim()
          ? signal.reason.trim()
          : 'Turn cancelled before start';
      emit({
        type: 'turn_cancelled',
        sessionId: req.sessionId,
        turnId: req.turnId,
        reason,
        timestamp: new Date().toISOString(),
      });
      return {
        status: 'cancelled',
        error: reason,
        errorCode: 'cancelled',
        httpStatus: null,
      };
    }

    const adapter = this.adapters[req.harness];
    if (!adapter) {
      const msg = `Unsupported harness "${String(req.harness)}"`;
      this.logger.warn(
        `[runner] turn failed session=${req.sessionId} turn=${req.turnId} harness=${req.harness} account=${req.accountId} error=${msg}`,
      );

      emit({
        type: 'turn_failed',
        sessionId: req.sessionId,
        turnId: req.turnId,
        error: msg,
        errorCode: 'process_error',
        httpStatus: null,
        retryable: false,
        accountId: req.accountId,
        harness: req.harness,
        timestamp: new Date().toISOString(),
      });
      return {
        status: 'failed',
        error: msg,
        errorCode: 'process_error',
        httpStatus: null,
      };
    }

    emit({
      type: 'turn_started',
      sessionId: req.sessionId,
      turnId: req.turnId,
      harness: req.harness,
      accountId: req.accountId,
      model: req.model,
      tier: req.tier,
      phase: req.phase,
      resumedExternalSessionId: req.externalSessionId ?? null,
      usedHandoffBrief: Boolean(req.handoffBrief && req.handoffBrief.trim().length > 0),
      timestamp: new Date().toISOString(),
    });

    const attachmentInputs = collectAttachments(req);
    this.logger.info(
      `[runner] turn start session=${req.sessionId} turn=${req.turnId} harness=${req.harness} account=${req.accountId} model=${req.model} baseUrl=${req.baseUrl ?? 'default'} images=${attachmentInputs.length} resume=${Boolean(req.externalSessionId?.trim())}`,
    );

    const shouldRunHttpPreflight =
      this.enableBaseUrlPreflight &&
      Boolean(req.baseUrl?.trim()) &&
      (req.preflightRequired === true || isCustomEndpointBaseUrl(req.baseUrl));

    if (shouldRunHttpPreflight) {
      const preflightApiKey =
        req.env?.OPENAI_API_KEY?.trim() ||
        req.env?.ANTHROPIC_AUTH_TOKEN?.trim() ||
        req.env?.ANTHROPIC_API_KEY?.trim() ||
        req.env?.OPENROUTER_API_KEY?.trim() ||
        req.env?.API_KEY?.trim() ||
        undefined;
      const probe = await probeCustomEndpoint(req.baseUrl!, {
        timeoutMs: this.preflightTimeoutMs,
        signal,
        fetchImpl: this.fetchImpl,
        apiKey: preflightApiKey,
      });

      if (signal.aborted) {
        const reason =
          typeof signal.reason === 'string' && signal.reason.trim()
            ? signal.reason.trim()
            : 'Turn cancelled during endpoint preflight';
        emit({
          type: 'turn_cancelled',
          sessionId: req.sessionId,
          turnId: req.turnId,
          reason,
          timestamp: new Date().toISOString(),
        });
        return {
          status: 'cancelled',
          error: reason,
          errorCode: 'cancelled',
          httpStatus: null,
        };
      }

      if (!probe.reachable) {
        const httpStatus = probe.httpStatus ?? 503;
        this.logger.warn(
          `[runner] preflight failed session=${req.sessionId} turn=${req.turnId} account=${req.accountId} baseUrl=${req.baseUrl} probedUrl=${probe.probedUrl} status=${httpStatus} detail=${probe.detail}`,
        );
        emit({
          type: 'turn_failed',
          sessionId: req.sessionId,
          turnId: req.turnId,
          error: probe.detail,
          errorCode: 'preflight_unreachable',
          httpStatus,
          retryable: true,
          accountId: req.accountId,
          harness: req.harness,
          timestamp: new Date().toISOString(),
        });
        return {
          status: 'failed',
          error: probe.detail,
          errorCode: 'preflight_unreachable',
          httpStatus,
        };
      }
    } else if (
      this.enableBaseUrlPreflight &&
      req.healthCheckCommand &&
      req.healthCheckCommand.length > 0
    ) {
      const allowedBinaries = this.getAllowedWrapperBinaries
        ? this.getAllowedWrapperBinaries()
        : this.allowedWrapperBinaries;
      const healthBin = req.healthCheckCommand[0]?.trim();
      const healthKey = healthBin
        ? stripWindowsExecutableExtension(path.basename(healthBin))
        : '';
      const baseHealthEnv: NodeJS.ProcessEnv = req.env
        ? { ...this.baseEnv, ...req.env }
        : this.baseEnv;
      const healthEnv =
        healthKey && !req.env?.XDG_CONFIG_HOME
          ? await buildCompanionVaultEnv(
              this.stateRoot,
              this.resolveCompanionVaultKeys?.(healthKey) ?? [healthKey],
              baseHealthEnv,
            )
          : baseHealthEnv;
      const probe = await probeCompanionHealthCommand(req.healthCheckCommand, {
        timeoutMs: Math.max(this.preflightTimeoutMs, 4_000),
        signal,
        allowedBinaries,
        execImpl: this.preflightExecImpl,
        env: healthEnv,
      });

      if (signal.aborted) {
        const reason =
          typeof signal.reason === 'string' && signal.reason.trim()
            ? signal.reason.trim()
            : 'Turn cancelled during companion preflight';
        emit({
          type: 'turn_cancelled',
          sessionId: req.sessionId,
          turnId: req.turnId,
          reason,
          timestamp: new Date().toISOString(),
        });
        return {
          status: 'cancelled',
          error: reason,
          errorCode: 'cancelled',
          httpStatus: null,
        };
      }

      if (probe.httpStatus === 401) {
        this.logger.warn(
          `[runner] preflight auth failed session=${req.sessionId} turn=${req.turnId} account=${req.accountId} cmd=${req.healthCheckCommand.join(' ')} detail=${probe.detail}`,
        );
        emit({
          type: 'turn_failed',
          sessionId: req.sessionId,
          turnId: req.turnId,
          error: probe.detail,
          errorCode: 'auth_failed',
          httpStatus: 401,
          retryable: false,
          accountId: req.accountId,
          harness: req.harness,
          timestamp: new Date().toISOString(),
        });
        return {
          status: 'failed',
          error: probe.detail,
          errorCode: 'auth_failed',
          httpStatus: 401,
        };
      }

      if (!probe.reachable) {
        const httpStatus = probe.httpStatus ?? 503;
        this.logger.warn(
          `[runner] preflight failed session=${req.sessionId} turn=${req.turnId} account=${req.accountId} cmd=${req.healthCheckCommand.join(' ')} status=${httpStatus} detail=${probe.detail}`,
        );
        emit({
          type: 'turn_failed',
          sessionId: req.sessionId,
          turnId: req.turnId,
          error: probe.detail,
          errorCode: 'companion_offline',
          httpStatus,
          retryable: true,
          accountId: req.accountId,
          harness: req.harness,
          timestamp: new Date().toISOString(),
        });
        return {
          status: 'failed',
          error: probe.detail,
          errorCode: 'companion_offline',
          httpStatus,
        };
      }
    }

    const downloadHeaders: Record<string, string> = {};
    const downloadToken =
      req.env?.AGENTMESH_DOWNLOAD_TOKEN?.trim() ||
      req.env?.RUNNER_SHARED_SECRET?.trim();
    if (downloadToken) {
      downloadHeaders.Authorization = `Bearer ${downloadToken}`;
    }

    let stagedAttachments: string[] = [];
    if (attachmentInputs.length > 0) {
      try {
        stagedAttachments = await stageTurnAttachments(
          req.worktreePath,
          attachmentInputs,
          {
            signal,
            headers: Object.keys(downloadHeaders).length > 0 ? downloadHeaders : undefined,
            fetchImpl: this.fetchImpl,
          },
        );
      } catch (err) {
        const classified = classifyHarnessError({
          exitCode: 1,
          signal: null,
          aborted: signal.aborted,
          abortReason: signal.reason,
          stderr: err instanceof Error ? err.message : String(err),
          stdout: '',
          baseUrl: req.baseUrl,
        });
        emit({
          type: 'turn_failed',
          sessionId: req.sessionId,
          turnId: req.turnId,
          error: classified.message,
          errorCode: classified.errorCode,
          httpStatus: classified.httpStatus,
          retryable: classified.retryable,
          accountId: req.accountId,
          harness: req.harness,
          timestamp: new Date().toISOString(),
        });
        return {
          status: classified.errorCode === 'cancelled' ? 'cancelled' : 'failed',
          error: classified.message,
          errorCode: classified.errorCode,
          httpStatus: classified.httpStatus,
        };
      }
    }

    // Seed with files the server could not stage, then collect any runner-side
    // staging failures so both reach the agent as an explicit prompt warning.
    const skippedProjectFiles: StageSkippedFile[] = [
      ...(req.projectContext?.skippedFiles ?? []),
    ];
    const stagedProjectFiles = await stageProjectFiles(
      req.worktreePath,
      req.projectContext?.files ?? [],
      {
        signal,
        headers: Object.keys(downloadHeaders).length > 0 ? downloadHeaders : undefined,
        fetchImpl: this.fetchImpl,
        onSkipped: (entry) => skippedProjectFiles.push(entry),
      },
    );

    const beforeArtifacts = await snapshotArtifacts(req.worktreePath, this.artifactFiles);
    const computerUseEnabled = req.computerUse === true;

    const memoryContext = req.memoryContext ?? null;
    const memoryEnabled = Boolean(memoryContext?.enabled && memoryContext.turnToken);
    const memoryApiBaseUrl = memoryEnabled
      ? memoryContext?.apiBaseUrl?.trim() || memoryApiBaseUrlFromServerUrl(this.serverWsUrl) || null
      : null;

    let memoryServerSpec: McpServerSpec | null = null;
    if (memoryEnabled && memoryApiBaseUrl && memoryContext?.turnToken) {
      const baseSpec = resolveMemoryMcpCommand();
      memoryServerSpec = {
        ...baseSpec,
        env: {
          ...(baseSpec.env ?? {}),
          AGENTMESH_MEMORY_API_URL: memoryApiBaseUrl,
          AGENTMESH_MEMORY_TURN_TOKEN: memoryContext.turnToken,
          AGENTMESH_MEMORY_PROJECT_ID: memoryContext.projectId ?? '',
          AGENTMESH_MEMORY_SESSION_ID: req.sessionId,
          AGENTMESH_MEMORY_TURN_ID: req.turnId,
        },
      };
    }

    const ephemeralDbContext = req.ephemeralDbContext ?? null;
    const ephemeralDbEnabled = Boolean(ephemeralDbContext?.enabled && ephemeralDbContext.turnToken);
    const ephemeralDbApiBaseUrl = ephemeralDbEnabled
      ? ephemeralDbContext?.apiBaseUrl?.trim() || memoryApiBaseUrlFromServerUrl(this.serverWsUrl) || null
      : null;

    let ephemeralDbServerSpec: McpServerSpec | null = null;
    if (ephemeralDbEnabled && ephemeralDbApiBaseUrl && ephemeralDbContext?.turnToken) {
      const baseSpec = resolveEphemeralDbMcpCommand();
      ephemeralDbServerSpec = {
        ...baseSpec,
        env: {
          ...(baseSpec.env ?? {}),
          AGENTMESH_EPHEMERAL_DB_API_URL: ephemeralDbApiBaseUrl,
          AGENTMESH_EPHEMERAL_DB_TURN_TOKEN: ephemeralDbContext.turnToken,
          AGENTMESH_EPHEMERAL_DB_RUNNER_ID: this.baseEnv.RUNNER_ID ?? '',
        },
      };
    }

    const artifactContext = req.artifactContext ?? null;
    const artifactsEnabled = Boolean(artifactContext?.enabled && artifactContext.turnToken);
    const artifactsApiBaseUrl = artifactsEnabled
      ? artifactContext?.apiBaseUrl?.trim() || memoryApiBaseUrlFromServerUrl(this.serverWsUrl) || null
      : null;

    const planModeTurn = !isAutopilotMode(req.mode);
    let artifactsServerSpec: McpServerSpec | null = null;
    if (artifactsEnabled && artifactsApiBaseUrl && artifactContext?.turnToken) {
      const baseSpec = resolveArtifactsMcpCommand();
      artifactsServerSpec = {
        ...baseSpec,
        env: {
          ...(baseSpec.env ?? {}),
          AGENTMESH_ARTIFACT_API_URL: artifactsApiBaseUrl,
          AGENTMESH_ARTIFACT_TURN_TOKEN: artifactContext.turnToken,
          AGENTMESH_ARTIFACT_PROJECT_ID: artifactContext.projectId ?? '',
          AGENTMESH_ARTIFACT_SESSION_ID: req.sessionId,
          AGENTMESH_ARTIFACT_TURN_ID: req.turnId,
          AGENTMESH_ARTIFACT_PLAN_MODE: planModeTurn ? '1' : '0',
        },
      };
    }

    const skillCatalog = req.skillContext?.skills ?? [];
    const hasAutoTriggerSkills = skillCatalog.length > 0;

    // Persistent browser pool: reuse (or spawn) one runner-managed
    // @playwright/mcp HTTP server per session so browser logins survive turn
    // boundaries. Falls back to the legacy per-turn stdio server when the pool
    // is unavailable, a custom playwright command is configured, or spawning
    // fails, so a browser-pool outage never fails the turn outright.
    let playwrightServerUrl: string | null = null;
    if (
      computerUseEnabled &&
      this.playwrightSessionManager &&
      !this.playwrightMcpCommand &&
      !signal.aborted
    ) {
      try {
        const pw = await this.playwrightSessionManager.ensureSession(req.sessionId);
        playwrightServerUrl = pw.url;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `[runner] Persistent Playwright server unavailable session=${req.sessionId} turn=${req.turnId}, falling back to per-turn stdio server: ${msg.slice(0, 300)}`,
        );
      }
    }

    const customMcpServers = req.mcpServers ?? null;
    const hasCustomMcpServers = Boolean(customMcpServers && customMcpServers.length > 0);
    // Approval-gate context for user-configured MCP servers with
    // `approvalMode !== 'off'`: the runner's built-in stdio proxy raises
    // approval requests against the server API using the scoped per-turn
    // token. Without credentials the proxy fails closed (gated calls denied).
    const gatedMcpServers = (customMcpServers ?? []).filter(
      (spec) => (spec.approvalMode ?? 'off') !== 'off',
    );
    const approvalGateApiBaseUrl =
      memoryContext?.apiBaseUrl?.trim() || memoryApiBaseUrlFromServerUrl(this.serverWsUrl) || '';
    const approvalGateContext =
      gatedMcpServers.length > 0 && approvalGateApiBaseUrl && memoryContext?.turnToken
        ? { apiBaseUrl: approvalGateApiBaseUrl, turnToken: memoryContext.turnToken }
        : gatedMcpServers.length > 0
          ? { apiBaseUrl: approvalGateApiBaseUrl, turnToken: '' }
          : null;
    const mcpConfig: StagedMcpConfig | undefined =
      computerUseEnabled ||
      memoryServerSpec ||
      ephemeralDbServerSpec ||
      artifactsServerSpec ||
      hasAutoTriggerSkills ||
      hasCustomMcpServers
        ? await stageMcpConfigForTurn({
            computerUse: computerUseEnabled,
            harness: req.harness,
            sessionId: req.sessionId,
            turnId: req.turnId,
            stateRoot: this.stateRoot,
            worktreePath: req.worktreePath,
            platform: this.platform,
            playwrightHeadless: this.playwrightHeadless,
            playwrightMcpCommand: this.playwrightMcpCommand,
            playwrightServerUrl,
            allowVisionFallback: this.allowVisionFallback,
            memoryServer: memoryServerSpec,
            ephemeralDbServer: ephemeralDbServerSpec,
            artifactsServer: artifactsServerSpec,
            skillCatalog: hasAutoTriggerSkills ? skillCatalog : null,
            customServers: customMcpServers,
            approvalGateContext,
          })
        : undefined;

    const computerUseNote =
      computerUseEnabled && mcpConfig && Object.keys(mcpConfig.servers).length > 0
        ? buildComputerUseSystemPrompt({
            hasDesktop: Boolean(mcpConfig.servers['agentmesh-desktop']),
            hasBrowser: Boolean(mcpConfig.servers.playwright),
            browserProfileDir: mcpConfig.browserProfileDir,
            persistentBrowser: Boolean(playwrightServerUrl),
          })
        : '';

    const memoryNote =
      memoryServerSpec && mcpConfig?.servers['agentmesh-memory']
        ? buildMemorySystemPrompt({
            promptBlock: memoryContext?.promptBlock ?? null,
            hasProject: Boolean(memoryContext?.projectId),
          })
        : '';

    const artifactsNote =
      artifactsServerSpec && mcpConfig?.servers['agentmesh-artifacts']
        ? buildArtifactsSystemPrompt({
            hasProject: Boolean(artifactContext?.projectId),
            planMode: planModeTurn,
          })
        : '';

    const skillsNote =
      hasAutoTriggerSkills && mcpConfig?.servers['agentmesh-skills']
        ? buildSkillsSystemPrompt(skillCatalog)
        : '';

    const homelabNote = req.homelabContextEnabled
      ? buildHomelabContextPrompt({
          homelabContextEnabled: true,
          allowedNamespaces: req.homelabNamespaces ?? [],
          lokiUrl: this.baseEnv.HOMELAB_LOKI_URL ?? this.baseEnv.LOKI_URL,
          prometheusUrl: this.baseEnv.HOMELAB_PROMETHEUS_URL ?? this.baseEnv.PROMETHEUS_URL,
        })
      : '';
    const ephemeralDbEnvKeys = req.ephemeralDbEnv ? Object.keys(req.ephemeralDbEnv) : [];
    const ephemeralDbNote =
      ephemeralDbEnvKeys.length > 0
        ? `[Ephemeral Test Postgres DB Available]\nAn isolated non-prod PostgreSQL database has been auto-provisioned for this session and injected via environment variable(s): ${ephemeralDbEnvKeys.join(', ')}. Use it for integration tests (do not print connection credentials).`
        : '';

    const promptPrefixNotes = [
      computerUseNote,
      memoryNote,
      artifactsNote,
      skillsNote,
      homelabNote,
      ephemeralDbNote,
    ]
      .filter(Boolean)
      .join('\n\n');
    const promptWithContextNotes = promptPrefixNotes
      ? `${promptPrefixNotes}\n\n${req.prompt}`
      : req.prompt;
    const modeWrappedPrompt = !isAutopilotMode(req.mode)
      ? buildPlanModePrompt(promptWithContextNotes)
      : promptWithContextNotes;
    const composedPrompt = formatPromptWithContext(
      modeWrappedPrompt,
      req.handoffBrief,
      stagedAttachments,
      {
        projectName: req.projectContext?.projectName,
        projectInstructions: req.projectContext?.instructions,
        stagedProjectFiles,
        skippedProjectFiles,
      },
    );

    const allowedWrapperBinaries = this.getAllowedWrapperBinaries
      ? this.getAllowedWrapperBinaries()
      : this.allowedWrapperBinaries;

    const hasCommandPrefix = Boolean(req.commandPrefix && req.commandPrefix.length > 0);
    const discoveredBinary =
      this.binaryOverrides[req.harness] ?? this.getBinaryOverride?.(req.harness);
    const binaryDir =
      hasCommandPrefix && discoveredBinary ? getBinaryDir(discoveredBinary) : undefined;

    // Strip inherited NODE_ENV (e.g. NODE_ENV=production from Dockerfile.runner) so agent
    // subprocesses running `npm install` / `npm ci` include devDependencies by default.
    // Explicit `request.env.NODE_ENV` is still honored by each adapter.
    const adapterBaseEnv: NodeJS.ProcessEnv = { ...this.baseEnv };
    delete adapterBaseEnv.NODE_ENV;
    if (req.ephemeralDbEnv) {
      for (const [k, v] of Object.entries(req.ephemeralDbEnv)) {
        if (k && typeof v === 'string' && isAllowedEphemeralDbEnvVar(k)) {
          adapterBaseEnv[k] = v;
        }
      }
    }

    let rawInvocation: HarnessInvocation;
    let invocation: HarnessInvocation;
    try {
      rawInvocation = await adapter.buildInvocation({
        request: req,
        prompt: composedPrompt,
        stagedAttachments,
        stateRoot: this.stateRoot,
        baseEnv: adapterBaseEnv,
        binaryOverride: hasCommandPrefix ? undefined : discoveredBinary,
        mcpConfig,
      });

      const rawWrapperBin = req.commandPrefix?.[0]?.trim();
      const resolvedWrapperBin = rawWrapperBin
        ? (await findExecutableInPath(rawWrapperBin, {
            baseEnv: req.env ? { ...this.baseEnv, ...req.env } : this.baseEnv,
            platform: this.platform,
          })) ?? rawWrapperBin
        : undefined;

      invocation = applyCommandPrefix(
        rawInvocation,
        req.commandPrefix,
        allowedWrapperBinaries,
        resolvedWrapperBin,
      );
      if (
        resolvedWrapperBin &&
        (resolvedWrapperBin.includes('/') || resolvedWrapperBin.includes('\\'))
      ) {
        const wrapperDir = getBinaryDir(resolvedWrapperBin);
        if (wrapperDir) {
          invocation = {
            ...invocation,
            env: prependDirToPath(invocation.env, wrapperDir, this.platform),
          };
        }
      }
      if (binaryDir) {
        invocation = {
          ...invocation,
          env: prependDirToPath(invocation.env, binaryDir, this.platform),
        };
      }
      if (hasCommandPrefix && !req.env?.XDG_CONFIG_HOME) {
        const wrapperBin = req.commandPrefix?.[0]?.trim();
        const wrapperKey = wrapperBin
          ? stripWindowsExecutableExtension(path.basename(wrapperBin))
          : '';
        if (wrapperKey) {
          invocation = {
            ...invocation,
            env: await buildCompanionVaultEnv(
              this.stateRoot,
              this.resolveCompanionVaultKeys?.(wrapperKey) ?? [wrapperKey],
              invocation.env,
            ),
          };
          if (wrapperKey.toLowerCase() === 'aip') {
            await tightenAipCredentialDirs(invocation.env);
          }
        }
      }
    } catch (err) {
      await mcpConfig?.cleanup().catch(() => undefined);
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `[runner] turn failed session=${req.sessionId} turn=${req.turnId} harness=${req.harness} account=${req.accountId} errorCode=process_error error=${msg.slice(0, 300)}`,
      );

      emit({
        type: 'turn_failed',
        sessionId: req.sessionId,
        turnId: req.turnId,
        error: msg,
        errorCode: 'process_error',
        httpStatus: null,
        retryable: false,
        accountId: req.accountId,
        harness: req.harness,
        timestamp: new Date().toISOString(),
      });
      return {
        status: 'failed',
        error: msg,
        errorCode: 'process_error',
        httpStatus: null,
      };
    }

    const wrapperBin = req.commandPrefix?.[0]?.trim();
    const isAipWrapper =
      Boolean(wrapperBin) &&
      stripWindowsExecutableExtension(path.basename(wrapperBin!)).toLowerCase() === 'aip';
    if (isAipWrapper && wrapperBin && req.model.trim()) {
      try {
        const windows = await resolveAipModelContextWindows({
          binary: wrapperBin,
          allowedWrapperBinaries,
          baseEnv: invocation.env,
          fetchImpl: this.fetchImpl,
          timeoutMs: 3_000,
        });
        const limit = windows.get(req.model.trim());
        if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
          resolvedAipContextWindowTokens = Math.floor(limit);
        }
      } catch {
        // Best-effort only; never fail a turn
      }
    }

    let capturedStdout = '';
    let capturedStderr = '';
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnError: Error | null = null;

    if (signal.aborted) {
      // Cancelled during attachment/file/MCP staging: return `cancelled`
      // without spawning a subprocess at all.
      await mcpConfig?.cleanup().catch(() => undefined);
      const reason =
        typeof signal.reason === 'string' && signal.reason.trim()
          ? signal.reason.trim()
          : 'Turn cancelled before process launch';
      emit({
        type: 'turn_cancelled',
        sessionId: req.sessionId,
        turnId: req.turnId,
        reason,
        timestamp: new Date().toISOString(),
      });
      return {
        status: 'cancelled',
        error: reason,
        errorCode: 'cancelled',
        httpStatus: null,
      };
    }

    let summary: ReturnType<ReturnType<CliHarnessAdapter['createOutputParser']>['finalize']>;
    try {
      if (adapter.executeTurn) {
        const customResult = await adapter.executeTurn({
          request: req,
          prompt: composedPrompt,
          stagedAttachments,
          stateRoot: this.stateRoot,
          baseEnv: adapterBaseEnv,
          binaryOverride: hasCommandPrefix ? undefined : discoveredBinary,
          mcpConfig,
          invocation,
          rawInvocation,
          emit,
          messageId,
          signal,
          killGraceMs: this.killGraceMs,
          platform: this.platform,
          onWarning: (message: string) => {
            this.logger.warn(
              `[runner] turn warning session=${req.sessionId} turn=${req.turnId} harness=${req.harness}: ${message}`,
            );
          },
        });
        summary = customResult.summary;
        exitCode = customResult.exitCode;
        exitSignal = customResult.exitSignal;
        spawnError = customResult.spawnError;
        capturedStdout = customResult.stdout;
        capturedStderr = customResult.stderr;
      } else {
        const parser = adapter.createOutputParser({
          request: req,
          emit,
          messageId,
          onWarning: (message: string) => {
            this.logger.warn(
              `[runner] turn warning session=${req.sessionId} turn=${req.turnId} harness=${req.harness}: ${message}`,
            );
          },
        });

        let stdoutBuffer = '';
        let stderrBuffer = '';
        let killPromise: Promise<unknown> | null = null;

        const child = spawnInProcessGroup(invocation.command, invocation.args, {
          cwd: invocation.cwd,
          env: invocation.env,
          stdio: [invocation.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        });

        if (invocation.stdin !== undefined && child.stdin) {
          child.stdin.on('error', () => {});
          child.stdin.write(invocation.stdin);
          child.stdin.end();
        }

        const onAbort = () => {
          if (!killPromise) {
            killPromise = killProcessTree(child, { graceMs: this.killGraceMs }).catch(
              () => undefined,
            );
          }
        };

        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const flushStdoutLines = (isFinal: boolean) => {
          const lines = stdoutBuffer.split(/\r?\n/);
          if (!isFinal) {
            stdoutBuffer = lines.pop() ?? '';
          } else {
            stdoutBuffer = '';
          }
          for (const line of lines) {
            if (line.length > 0) {
              parser.feedStdoutLine(line);
            }
          }
        };

        const flushStderrLines = (isFinal: boolean) => {
          const lines = stderrBuffer.split(/\r?\n/);
          if (!isFinal) {
            stderrBuffer = lines.pop() ?? '';
          } else {
            stderrBuffer = '';
          }
          if (parser.feedStderrLine) {
            for (const line of lines) {
              if (line.length > 0) {
                parser.feedStderrLine(line);
              }
            }
          }
        };

        child.stdout?.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          capturedStdout = appendBounded(capturedStdout, text);
          stdoutBuffer += text;
          flushStdoutLines(false);
        });

        child.stderr?.on('data', (chunk: Buffer) => {
          const text = chunk.toString('utf8');
          capturedStderr = appendBounded(capturedStderr, text);
          stderrBuffer += text;
          flushStderrLines(false);
        });

        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            resolve();
          };

          child.once('error', (err) => {
            spawnError = err;
            done();
          });

          child.once('close', (code, sig) => {
            exitCode = code;
            exitSignal = sig;
            done();
          });
        });

        signal.removeEventListener('abort', onAbort);
        if (killPromise) {
          await killPromise;
        }

        // Flush any remaining buffered output without trailing newline
        flushStdoutLines(true);
        flushStderrLines(true);
        summary = parser.finalize(exitCode, exitSignal);
      }
    } finally {
      await mcpConfig?.cleanup().catch(() => undefined);
      // Reset the persistent-browser idle timer now that the turn is done.
      if (playwrightServerUrl) {
        this.playwrightSessionManager?.touch(req.sessionId);
      }
    }

    if (summary.usage) {
      if (resolvedAipContextWindowTokens !== null) {
        summary.usage = {
          ...summary.usage,
          contextWindowTokens: resolvedAipContextWindowTokens,
        };
      } else if (
        summary.usage.contextWindowTokens == null &&
        discoveredContextWindowTokens !== null
      ) {
        summary.usage = {
          ...summary.usage,
          contextWindowTokens: discoveredContextWindowTokens,
        };
      }
    }
    const durationMs = Math.max(0, Date.now() - startedAt);

    // Emit artifact_updated events for any newly created or modified living artifacts
    const emittedArtifactNames = new Set<string>();
    const changedArtifacts = await detectChangedArtifacts(
      req.worktreePath,
      beforeArtifacts,
      this.artifactFiles,
    );
    for (const artifact of changedArtifacts) {
      emittedArtifactNames.add(path.basename(artifact.relativePath).toLowerCase());
      const artifactKey =
        artifact.kind === 'screenshot'
          ? `${req.sessionId}:screenshot:${artifact.title}`
          : `${req.sessionId}:${artifact.kind}`;
      const nextVersion = (this.artifactVersions.get(artifactKey) ?? 0) + 1;
      this.artifactVersions.set(artifactKey, nextVersion);
      emit({
        type: 'artifact_updated',
        sessionId: req.sessionId,
        turnId: req.turnId,
        artifactId: artifactKey,
        kind: artifact.kind,
        title: artifact.title,
        content: artifact.content,
        version: nextVersion,
        timestamp: new Date().toISOString(),
      });
    }

    // Extract inline <agentmesh_artifact name="..."> blocks (used by read-only Plan mode)
    const extracted = extractAgentMeshArtifactsFromText(summary.finalText ?? '');
    for (const inlineArt of extracted.artifacts) {
      emittedArtifactNames.add(inlineArt.name.toLowerCase());
      const versionKey = `${req.sessionId}:${inlineArt.name}`;
      const nextVersion = (this.artifactVersions.get(versionKey) ?? 0) + 1;
      this.artifactVersions.set(versionKey, nextVersion);
      emit({
        type: 'artifact_updated',
        sessionId: req.sessionId,
        turnId: req.turnId,
        artifactId: `${req.sessionId}:${inlineArt.name}`,
        kind: inlineArt.kind,
        title: inlineArt.name,
        content: inlineArt.content,
        version: nextVersion,
        timestamp: new Date().toISOString(),
      });
    }

    // Sync Copilot CLI's internal session-state plan.md if created/updated during this turn
    if (
      req.harness === 'copilot' &&
      summary.externalSessionId &&
      !emittedArtifactNames.has('plan.md')
    ) {
      const copilotHome =
        invocation.env.COPILOT_HOME ||
        path.join(this.baseEnv.HOME || os.homedir(), '.copilot');
      const sessionPlanPath = path.join(
        copilotHome,
        'session-state',
        summary.externalSessionId,
        'plan.md',
      );
      try {
        const stat = await fs.stat(sessionPlanPath);
        if (stat.isFile() && stat.mtimeMs >= startedAt - 1_000) {
          const planContent = (await fs.readFile(sessionPlanPath, 'utf8')).trim();
          if (planContent) {
            const versionKey = `${req.sessionId}:plan`;
            const nextVersion = (this.artifactVersions.get(versionKey) ?? 0) + 1;
            this.artifactVersions.set(versionKey, nextVersion);
            emit({
              type: 'artifact_updated',
              sessionId: req.sessionId,
              turnId: req.turnId,
              artifactId: `${req.sessionId}:plan`,
              kind: 'plan',
              title: 'plan.md',
              content: planContent,
              version: nextVersion,
              timestamp: new Date().toISOString(),
            });
          }
        }
      } catch {
        // No Copilot session-state plan.md created this turn
      }
    }

    // Sync Antigravity CLI's internal brain/session plan & spec markdown artifacts if created/updated during this turn
    if (req.harness === 'agy' && summary.externalSessionId) {
      const agyBrainDir = resolveAgyBrainArtifactDir(
        invocation.env,
        summary.externalSessionId,
      );
      if (agyBrainDir) {
        try {
          const entries = await fs.readdir(agyBrainDir);
          const bestByTarget = new Map<
            string,
            {
              targetName: string;
              kind: 'plan' | 'spec';
              exact: boolean;
              mtimeMs: number;
              content: string;
            }
          >();
          for (const entry of entries) {
            const lower = entry.toLowerCase();
            if (!lower.endsWith('.md')) continue;
            let targetName: string | null = null;
            let kind: 'plan' | 'spec' | null = null;
            let exact = false;
            if (lower === 'spec.md' || lower.includes('spec')) {
              targetName = 'spec.md';
              kind = 'spec';
              exact = lower === 'spec.md';
            } else if (lower === 'plan.md' || lower.includes('plan')) {
              targetName = 'plan.md';
              kind = 'plan';
              exact = lower === 'plan.md';
            }
            if (!targetName || !kind || emittedArtifactNames.has(targetName)) {
              continue;
            }
            const fullPath = path.join(agyBrainDir, entry);
            try {
              const lstat = await fs.lstat(fullPath);
              if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
              if (lstat.mtimeMs < startedAt - 1_000) continue;
              const content = (await fs.readFile(fullPath, 'utf8')).trim();
              if (!content) continue;
              const existing = bestByTarget.get(targetName);
              const shouldReplace =
                !existing ||
                (exact && !existing.exact) ||
                (exact === existing.exact && lstat.mtimeMs > existing.mtimeMs);
              if (shouldReplace) {
                bestByTarget.set(targetName, {
                  targetName,
                  kind,
                  exact,
                  mtimeMs: lstat.mtimeMs,
                  content,
                });
              }
            } catch {
              // Ignore unreadable artifact file
            }
          }
          for (const chosen of bestByTarget.values()) {
            emittedArtifactNames.add(chosen.targetName);
            const versionKey = `${req.sessionId}:${chosen.kind}`;
            const nextVersion = (this.artifactVersions.get(versionKey) ?? 0) + 1;
            this.artifactVersions.set(versionKey, nextVersion);
            emit({
              type: 'artifact_updated',
              sessionId: req.sessionId,
              turnId: req.turnId,
              artifactId: `${req.sessionId}:${chosen.kind}`,
              kind: chosen.kind,
              title: chosen.targetName,
              content: chosen.content,
              version: nextVersion,
              timestamp: new Date().toISOString(),
            });
          }
        } catch {
          // No agy brain artifact directory created this turn
        }
      }
    }

    if (signal.aborted) {
      const reason =
        typeof signal.reason === 'string' && signal.reason.trim()
          ? signal.reason.trim()
          : 'Turn cancelled';
      emit({
        type: 'turn_cancelled',
        sessionId: req.sessionId,
        turnId: req.turnId,
        reason,
        timestamp: new Date().toISOString(),
      });
      return {
        status: 'cancelled',
        ...(summary.finalText ? { finalText: summary.finalText } : {}),
        ...(summary.externalSessionId !== undefined
          ? { externalSessionId: summary.externalSessionId }
          : {}),
        ...(summary.usage ? { usage: summary.usage } : {}),
        error: reason,
        errorCode: 'cancelled',
        httpStatus: null,
      };
    }

    const emptyAfterToolFailureError =
      !summary.errorMessage &&
      !(summary.finalText ?? '').trim() &&
      toolErrorCount > 0
        ? `Turn ended without a response after tool failure: ${firstToolError}`
        : null;

    // Some CLIs (e.g. `agy acp`) report quota/rate-limit exhaustion as normal
    // assistant text while exiting 0 with no RPC error. When the turn produced
    // no tool calls and the final message is a short standalone quota/rate-limit
    // notice, treat it as a failed turn so the server triggers 429 cooldown +
    // failover instead of recording a bogus success.
    const standaloneQuotaError =
      !summary.errorMessage &&
      toolCallCount === 0 &&
      isStandaloneQuotaOrRateLimitText(summary.finalText)
        ? (summary.finalText ?? '').trim()
        : null;

    const failed =
      spawnError !== null ||
      exitSignal !== null ||
      (exitCode !== null && exitCode !== 0) ||
      Boolean(summary.errorMessage) ||
      Boolean(emptyAfterToolFailureError) ||
      Boolean(standaloneQuotaError);

    if (failed) {
      const classified = classifyHarnessError({
        exitCode,
        signal: exitSignal,
        aborted: false,
        stderr: capturedStderr,
        stdout: capturedStdout,
        parsedError:
          summary.errorMessage ?? emptyAfterToolFailureError ?? standaloneQuotaError,
        baseUrl: req.baseUrl,
        spawnError,
        resumingSessionId: req.externalSessionId,
      });

      if (req.harness === 'copilot' && classified.errorCode === 'model_unavailable') {
        const copilotHome =
          invocation.env.COPILOT_HOME ||
          path.join(
            this.baseEnv.HOME || this.baseEnv.USERPROFILE || os.homedir(),
            '.copilot',
          );
        const activeLogin = await readCopilotActiveAccount(copilotHome).catch(() => null);
        const accountNote = activeLogin ? ` (Copilot user: ${activeLogin})` : '';
        classified.message = `${classified.message} [runner "${req.runnerId}"${accountNote} — check GitHub account/org model access or run "copilot update"]`;
      }

      if (req.harness === 'codex' && classified.errorCode === 'corrupt_state') {
        await quarantineCorruptCodexState({
          outputText: [summary.errorMessage ?? '', capturedStderr, capturedStdout].join('\n'),
          codexHome: invocation.env.CODEX_HOME,
          stateRoot: this.stateRoot,
          homeDir: this.baseEnv.HOME ?? os.homedir(),
          logger: this.logger,
        }).catch((quarantineErr) => {
          this.logger.warn(
            `[runner] failed to quarantine corrupt Codex state: ${quarantineErr instanceof Error ? quarantineErr.message : String(quarantineErr)}`,
          );
        });
      }

      this.logger.warn(
        `[runner] turn failed session=${req.sessionId} turn=${req.turnId} harness=${req.harness} account=${req.accountId} exitCode=${String(exitCode)} errorCode=${classified.errorCode} httpStatus=${String(classified.httpStatus)} durationMs=${durationMs} error=${classified.message.slice(0, 300)}`,
      );

      emit({
        type: 'turn_failed',
        sessionId: req.sessionId,
        turnId: req.turnId,
        error: classified.message,
        errorCode: classified.errorCode,
        httpStatus: classified.httpStatus,
        retryable: classified.retryable,
        accountId: req.accountId,
        harness: req.harness,
        timestamp: new Date().toISOString(),
      });

      return {
        status: 'failed',
        ...(summary.finalText ? { finalText: summary.finalText } : {}),
        ...(summary.externalSessionId !== undefined
          ? { externalSessionId: summary.externalSessionId }
          : {}),
        ...(summary.usage ? { usage: summary.usage } : {}),
        error: classified.message,
        errorCode: classified.errorCode,
        httpStatus: classified.httpStatus,
      };
    }

    if (summary.usage && !failed && !signal.aborted && !summary.usage.contextBreakdown) {
      const effectiveContextTokens = summary.usage.contextTokens ?? 0;
      let contextBreakdown = this.enableNativeContextProbe
        ? await probeNativeContextBreakdown({
            harness: req.harness,
            externalSessionId: summary.externalSessionId ?? req.externalSessionId,
            binary: rawInvocation.command,
            cwd: invocation.cwd,
            env: invocation.env,
            signal,
          })
        : null;
      if (!contextBreakdown) {
        const [repoInstructionFiles, discoveredSkills] = await Promise.all([
          readRepoInstructionStats(req.worktreePath).catch(() => []),
          discoverRunnerSkills({ stateRoot: this.stateRoot, baseEnv: this.baseEnv }).catch(
            () => [],
          ),
        ]);
        const harnessSkills = discoveredSkills.filter(
          (s) => s.source === req.harness || s.source === 'agents' || s.source === 'agentmesh',
        );
        const mcpServerNames = mcpConfig ? Object.keys(mcpConfig.servers) : [];
        const planModeChars = Math.max(0, modeWrappedPrompt.length - promptWithContextNotes.length);
        const projectContextChars =
          computerUseNote.length +
          homelabNote.length +
          planModeChars +
          (req.handoffBrief?.length ?? 0) +
          (req.projectContext?.instructions?.length ?? 0) +
          stagedProjectFiles.length * 80 +
          skippedProjectFiles.length * 80;
        contextBreakdown = estimateContextBreakdown({
          currentContextTokens: effectiveContextTokens,
          repoInstructionFiles,
          memoryChars: memoryNote.length,
          skillsChars: estimateDiscoveredSkillsChars(harnessSkills),
          ...(harnessSkills.length > 0
            ? { skillsDetail: `${harnessSkills.length} CLI skill${harnessSkills.length === 1 ? '' : 's'}` }
            : {}),
          projectContextChars,
          ...(mcpServerNames.length > 0
            ? {
                mcpChars: mcpServerNames.length * 600,
                mcpDetail: mcpServerNames.join(', '),
              }
            : {}),
          messagesChars: req.prompt.length + (summary.finalText?.length ?? 0),
          reasoningChars: summary.thought?.length ?? 0,
          toolIoChars: turnToolIoChars,
        });
      }
      if (contextBreakdown && (effectiveContextTokens > 0 || contextBreakdown.items.length > 0)) {
        summary.usage = {
          ...summary.usage,
          contextBreakdown,
        };
      }
    }

    const finalText = extracted.cleanedText;
    if (!summary.emittedAssistantMessage) {
      emit({
        type: 'assistant_message',
        sessionId: req.sessionId,
        turnId: req.turnId,
        messageId,
        content: finalText,
        thought: summary.thought ?? null,
        harness: req.harness,
        accountId: req.accountId,
        model: req.model,
        timestamp: new Date().toISOString(),
      });
    }

    if (summary.usage && !summary.emittedUsage) {
      emit({
        type: 'usage_recorded',
        sessionId: req.sessionId,
        turnId: req.turnId,
        accountId: req.accountId,
        harness: req.harness,
        tier: req.tier,
        model: req.model,
        inputTokens: summary.usage.inputTokens,
        outputTokens: summary.usage.outputTokens,
        cacheReadTokens: summary.usage.cacheReadTokens,
        cacheWriteTokens: summary.usage.cacheWriteTokens,
        ...(summary.usage.contextTokens !== undefined
          ? { contextTokens: summary.usage.contextTokens }
          : {}),
        ...(summary.usage.contextWindowTokens !== undefined
          ? { contextWindowTokens: summary.usage.contextWindowTokens }
          : {}),
        ...(summary.usage.contextBreakdown !== undefined
          ? { contextBreakdown: summary.usage.contextBreakdown }
          : {}),
        estimatedCostUsd: summary.usage.estimatedCostUsd,
        durationMs,
        timestamp: new Date().toISOString(),
      });
    }

    this.logger.info(
      `[runner] turn completed session=${req.sessionId} turn=${req.turnId} harness=${req.harness} account=${req.accountId} durationMs=${durationMs}`,
    );

    emit({
      type: 'turn_completed',
      sessionId: req.sessionId,
      turnId: req.turnId,
      messageId,
      externalSessionId: summary.externalSessionId ?? null,
      durationMs,
      timestamp: new Date().toISOString(),
    });

    return {
      status: 'completed',
      finalText,
      externalSessionId: summary.externalSessionId ?? null,
      ...(summary.usage ? { usage: summary.usage } : {}),
    };
  }
}
