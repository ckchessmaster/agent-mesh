import type {
  ArtifactKind,
  HarnessType,
  TurnUsageSummary,
} from '@agentmesh/shared';
import type { execInProcessGroup } from '../process/kill-tree.js';
import type {
  TurnEventCallback,
  TurnExecutionRequest,
} from '../runner-daemon.js';
import type { StagedMcpConfig } from './mcp-config.js';

export type HarnessErrorCode =
  | 'rate_limited'
  | 'quota_exhausted'
  | 'service_unavailable'
  | 'companion_offline'
  | 'preflight_unreachable'
  | 'auth_failed'
  | 'session_not_found'
  | 'corrupt_state'
  | 'desktop_error'
  | 'model_unavailable'
  | 'vram_exhausted'
  | 'context_overflow'
  | 'cancelled'
  | 'process_error';

export interface ClassifiedHarnessError {
  errorCode: HarnessErrorCode;
  httpStatus: number | null;
  retryable: boolean;
  message: string;
}

export interface HarnessAttachmentObject {
  url?: string;
  path?: string;
  contentBase64?: string;
  filename?: string;
  mimeType?: string;
}

export type HarnessAttachmentInput = string | HarnessAttachmentObject;

/**
 * Extended turn request allowing optional structured attachments in addition to
 * `attachmentPaths` from `ServerDispatchTurnMessage`.
 */
export interface HarnessTurnRequest extends Omit<TurnExecutionRequest, 'attachments'> {
  attachments?: HarnessAttachmentInput[];
}

export interface HarnessInvocation {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdin?: string;
}

/**
 * Prompts longer than this threshold are piped via `stdin` instead of CLI args
 * to avoid Windows `CreateProcessW` (32,767 chars / 8,191 via cmd.exe) `ENAMETOOLONG`
 * and Linux `MAX_ARG_STRLEN` `E2BIG` limits.
 */
export const STDIN_PROMPT_THRESHOLD_CHARS = 4_000;

export interface HarnessInvocationContext {
  request: HarnessTurnRequest;
  prompt: string;
  stagedAttachments: string[];
  stateRoot: string;
  baseEnv: NodeJS.ProcessEnv;
  binaryOverride?: string;
  mcpConfig?: StagedMcpConfig;
}

export interface HarnessParserContext {
  request: HarnessTurnRequest;
  emit: TurnEventCallback;
  messageId: string;
  /**
   * Optional sink for non-fatal diagnostics discovered while parsing the
   * harness output stream (e.g. MCP server init failures, empty MCP tool
   * results). The harness executor forwards these to the runner log.
   */
  onWarning?: (message: string) => void;
}

export interface HarnessCustomExecuteContext {
  request: HarnessTurnRequest;
  prompt: string;
  stagedAttachments: string[];
  stateRoot: string;
  baseEnv: NodeJS.ProcessEnv;
  binaryOverride?: string;
  mcpConfig?: StagedMcpConfig;
  invocation: HarnessInvocation;
  rawInvocation: HarnessInvocation;
  emit: TurnEventCallback;
  messageId: string;
  signal: AbortSignal;
  killGraceMs: number;
  /**
   * Surfaces non-fatal turn warnings (e.g. MCP servers not mounted into an
   * `agy acp` session) to the runner log.
   */
  onWarning?: (message: string) => void;
  /**
   * Executor-configured platform override; adapters should forward it to any
   * subprocess wiring that picks platform-specific launchers (e.g. `npx.cmd`
   * for `mcp-remote` bridges) instead of falling back to `process.platform`.
   */
  platform?: NodeJS.Platform;
}

export interface HarnessCustomExecuteResult {
  summary: HarnessParseSummary;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  spawnError: Error | null;
  stdout: string;
  stderr: string;
}

export interface HarnessParseSummary {
  finalText?: string;
  thought?: string | null;
  externalSessionId?: string | null;
  usage?: TurnUsageSummary;
  errorMessage?: string | null;
  emittedAssistantMessage?: boolean;
  emittedUsage?: boolean;
}

export interface HarnessOutputParser {
  feedStdoutLine(line: string): void;
  feedStderrLine?(line: string): void;
  finalize(exitCode: number | null, signal: NodeJS.Signals | null): HarnessParseSummary;
}

export interface CliHarnessAdapter {
  readonly harness: HarnessType;
  readonly defaultBinary: string;
  buildInvocation(ctx: HarnessInvocationContext): Promise<HarnessInvocation> | HarnessInvocation;
  createOutputParser(ctx: HarnessParserContext): HarnessOutputParser;
  executeTurn?(ctx: HarnessCustomExecuteContext): Promise<HarnessCustomExecuteResult>;
}

export interface ArtifactWatchEntry {
  relativePath: string;
  kind: ArtifactKind;
  defaultTitle: string;
  isDirectory?: boolean;
  extensions?: readonly string[];
}

export interface HarnessExecutorLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/**
 * Minimal contract the turn executor needs from the runner-managed persistent
 * Playwright browser pool (`PlaywrightSessionManager`).
 */
export interface PersistentBrowserSessionManager {
  ensureSession(sessionId: string): Promise<{ url: string }>;
  touch(sessionId: string): void;
}

export interface HarnessExecutorOptions {
  stateRoot: string;
  /**
   * Dynamically resolves an absolute binary path for a harness (e.g. from
   * capability discovery on Windows), used when no static `binaryOverrides`
   * entry exists for it. Lets turns spawn CLIs installed outside the
   * runner's startup `PATH`.
   */
  getBinaryOverride?: (harness: HarnessType) => string | undefined;
  /** Server WebSocket URL used to derive the memory API base URL for the agentmesh-memory MCP server. */
  serverWsUrl?: string;
  binaryOverrides?: Partial<Record<HarnessType, string>>;
  allowedWrapperBinaries?: readonly string[];
  getAllowedWrapperBinaries?: () => readonly string[];
  resolveCompanionVaultKeys?: (binary: string) => readonly string[];
  adapters?: Partial<Record<HarnessType, CliHarnessAdapter>>;
  baseEnv?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  artifactFiles?: ArtifactWatchEntry[];
  fetchImpl?: typeof fetch;
  enableBaseUrlPreflight?: boolean;
  preflightTimeoutMs?: number;
  preflightExecImpl?: typeof execInProcessGroup;
  logger?: HarnessExecutorLogger;
  platform?: NodeJS.Platform;
  playwrightHeadless?: boolean;
  playwrightMcpCommand?: string;
  /**
   * Runner-managed persistent Playwright browser pool. When set (and no custom
   * `playwrightMcpCommand` override exists), computer-use turns connect to a
   * long-lived per-session `@playwright/mcp` HTTP server instead of spawning a
   * stdio server that dies with the turn.
   */
  playwrightSessionManager?: PersistentBrowserSessionManager;
  allowVisionFallback?: boolean;
  enableNativeContextProbe?: boolean;
}

export function sanitizeProfileSegment(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return cleaned || 'default';
}
