import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isAutopilotMode, type TurnUsageSummary } from '@agentmesh/shared';
import { killProcessTree, spawnInProcessGroup } from '../process/kill-tree.js';
import type { TurnEventCallback } from '../runner-daemon.js';
import {
  buildAgyAcpMcpServers,
  isRemoteMcpServerSpec,
  type AgyAcpMcpServer,
  type McpServerSpec,
} from './mcp-config.js';
import type {
  HarnessCustomExecuteResult,
  HarnessParseSummary,
  HarnessTurnRequest,
} from './types.js';

interface JsonRecord {
  [key: string]: unknown;
}

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

const MAX_CAPTURED_STREAM_CHARS = 128 * 1024;

function appendBounded(current: string, chunk: string): string {
  const combined = current + chunk;
  if (combined.length <= MAX_CAPTURED_STREAM_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_CAPTURED_STREAM_CHARS);
}

export class AcpNotSupportedError extends Error {
  readonly exitCode: number | null;
  readonly exitSignal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(
    message: string,
    details: {
      exitCode: number | null;
      exitSignal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
    },
  ) {
    super(message);
    this.name = 'AcpNotSupportedError';
    this.exitCode = details.exitCode;
    this.exitSignal = details.exitSignal;
    this.stdout = details.stdout;
    this.stderr = details.stderr;
  }
}

export interface ExecuteAgyAcpTurnOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  request: HarnessTurnRequest;
  emit: TurnEventCallback;
  messageId: string;
  signal: AbortSignal;
  killGraceMs: number;
  initTimeoutMs?: number;
  usageTimeoutMs?: number;
  closeTimeoutMs?: number;
  /**
   * Staged native MCP server specs (pre-bridge snapshot from
   * `StagedMcpConfig.nativeServers`) mounted into the session via
   * `session/new` / `session/resume` `params.mcpServers`.
   */
  mcpServers?: Record<string, McpServerSpec>;
  /**
   * MCP server names whose tools auto-approve in read-only Plan Mode
   * (`getPlanModeAllowedMcpServers`); everything else still falls through to
   * the tool-kind / plan-artifact checks.
   */
  allowedPlanModeMcpServers?: readonly string[];
  /**
   * Stages per-turn 0600 header files for `mcp-remote --header-file` stdio
   * bridges (SSE remotes, or remotes when the agent lacks MCP HTTP
   * capability). Required when any staged remote carries headers and cannot
   * be mounted natively.
   */
  createMcpHeaderFile?: (serverName: string, headers: Record<string, string>) => Promise<string>;
  /** Surfaces MCP mounting warnings (missing HTTP capability, bridge fallback, rejected servers). */
  onWarning?: (message: string) => void;
  /**
   * Platform used to pick the `mcp-remote` bridge launcher (`npx` vs
   * `npx.cmd`); defaults to `process.platform`. Callers with an overridden
   * platform (e.g. tests, `HarnessTurnExecutor`) should forward it.
   */
  platform?: NodeJS.Platform;
}

interface PendingRpc {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function extractChunkText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((item) => extractChunkText(item)).join('');
  }
  const rec = asRecord(content);
  if (!rec) return '';
  return asString(rec.text) ?? asString(rec.content) ?? '';
}

const PLAN_MODE_ALLOWED_ACP_TOOL_KINDS = new Set([
  'read',
  'search',
  'think',
  'fetch',
  'execute',
]);
const MAX_TOOL_ERROR_SUMMARY_CHARS = 500;

export function isSafeAgySessionSegment(
  sessionId: string | null | undefined,
): string | null {
  if (!sessionId) return null;
  const trimmed = sessionId.trim();
  if (!trimmed) return null;
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0')
  ) {
    return null;
  }
  return trimmed;
}

export function resolveAgyBrainArtifactDir(
  env: NodeJS.ProcessEnv,
  sessionId: string | null | undefined,
): string | null {
  const safeId = isSafeAgySessionSegment(sessionId);
  if (!safeId) return null;
  const agyHome =
    env.HOME?.trim() ||
    (process.platform === 'win32' ? env.USERPROFILE?.trim() : undefined) ||
    os.homedir();
  if (!agyHome) return null;
  return path.join(agyHome, '.gemini', 'antigravity-cli', 'brain', safeId);
}

export function isPathInsideDir(
  targetPath: string,
  rootDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const trimmedTarget = targetPath.trim();
  const trimmedRoot = rootDir.trim();
  if (!trimmedTarget || !trimmedRoot) return false;
  if (!pathImpl.isAbsolute(trimmedTarget) || !pathImpl.isAbsolute(trimmedRoot)) {
    return false;
  }
  const resolvedRoot = pathImpl.resolve(trimmedRoot);
  const resolvedTarget = pathImpl.resolve(trimmedTarget);
  const cmpRoot = platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const cmpTarget = platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
  const rel = pathImpl.relative(cmpRoot, cmpTarget);
  return (
    rel.length > 0 &&
    rel !== '..' &&
    !rel.startsWith(`..${pathImpl.sep}`) &&
    !pathImpl.isAbsolute(rel)
  );
}

export function extractAcpPermissionTargetPath(
  params: JsonRecord | null,
): string | undefined {
  const toolCallRec = asRecord(params?.toolCall);
  if (!toolCallRec) return undefined;
  const rawInput = asRecord(toolCallRec.rawInput);
  const fromInput =
    asNonEmptyString(rawInput?.Path) ??
    asNonEmptyString(rawInput?.path) ??
    asNonEmptyString(rawInput?.file_path) ??
    asNonEmptyString(rawInput?.filePath) ??
    asNonEmptyString(rawInput?.TargetFile) ??
    asNonEmptyString(rawInput?.target_file) ??
    asNonEmptyString(rawInput?.targetFile);
  if (fromInput) return fromInput;

  const locations = Array.isArray(toolCallRec.locations) ? toolCallRec.locations : [];
  for (const loc of locations) {
    const locPath = asNonEmptyString(asRecord(loc)?.path);
    if (locPath) return locPath;
  }
  return undefined;
}

export function isAllowedAgyPlanArtifactWrite(
  targetPath: string | undefined,
  planArtifactDir: string | null | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!targetPath || !planArtifactDir) return false;
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const trimmedTarget = targetPath.trim();
  if (!isPathInsideDir(trimmedTarget, planArtifactDir, platform)) {
    return false;
  }
  return pathImpl.extname(trimmedTarget).toLowerCase() === '.md';
}

async function resolveCanonicalPathWithTail(targetPath: string): Promise<string | null> {
  let current = path.resolve(targetPath);
  const tailSegments: string[] = [];
  for (;;) {
    try {
      const resolved = await fs.realpath(current);
      return tailSegments.length > 0
        ? path.join(resolved, ...tailSegments.reverse())
        : resolved;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return null;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return null;
      }
      tailSegments.push(path.basename(current));
      current = parent;
    }
  }
}

export async function verifyNoSymlinkEscape(
  targetPath: string,
  allowedRoot: string,
): Promise<boolean> {
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      return false;
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return false;
    }
  }

  const canonicalRoot = await resolveCanonicalPathWithTail(allowedRoot);
  const canonicalTarget = await resolveCanonicalPathWithTail(targetPath);
  if (!canonicalRoot || !canonicalTarget) {
    return false;
  }
  return isPathInsideDir(canonicalTarget, canonicalRoot);
}

export interface SelectPermissionOutcomeOptions {
  planArtifactDir?: string | null;
  platform?: NodeJS.Platform;
  /**
   * MCP server names allowed to auto-approve in Plan Mode. Only matches
   * namespaced tool identifiers (`mcp_<server>_*`, `mcp_am_<server>_*`,
   * `mcp__<server>__*`, `<server>/*`) on `toolCall.toolName` / `toolCall.name`;
   * never display titles, bare server names, or mutating tool kinds.
   */
  allowedMcpServers?: readonly string[];
}

/**
 * ACP tool kinds that mutate state. Tools reported with these kinds are never
 * auto-approved in read-only Plan Mode, even when their name matches an
 * allowlisted MCP server: an allowlisted custom server whose slug collides
 * with a built-in mutating tool (`write`, `edit`, `delete`) must not be able
 * to ride the MCP allowlist into `write_file` / `edit_file` / `delete_file`.
 */
const PLAN_MODE_MUTATING_ACP_TOOL_KINDS = new Set(['edit', 'delete', 'move']);

/**
 * True when an ACP permission `toolCall` belongs to one of the allowlisted MCP
 * servers, matching only the namespaced tool-identifier patterns `agy` emits:
 * `mcp_<server>_*` (ACP native prefix), `mcp_am_<server>_*` (legacy fallback
 * plugin prefix), `mcp__<server>__*` (claude-style), or `<server>/*`
 * (slash-namespaced). Checks `toolCall.toolName` and `toolCall.name` only —
 * never `toolCall.title`, which is free-form display text that can equal a
 * built-in tool name or server slug. Bare `<server>` and `<server>_*`
 * matches are deliberately rejected: without a namespace separator they let a
 * server slug like `write` auto-approve built-in `write_file` calls.
 * Mutating tool kinds (`edit` / `delete` / `move`) are never allowed through
 * this path (see `PLAN_MODE_MUTATING_ACP_TOOL_KINDS`).
 */
export function isAllowedPlanModeMcpTool(
  toolCallRec: JsonRecord | null | undefined,
  allowedMcpServers: readonly string[] | undefined,
): boolean {
  if (!toolCallRec || !allowedMcpServers || allowedMcpServers.length === 0) {
    return false;
  }
  const kind = asString(toolCallRec.kind)?.trim().toLowerCase();
  if (kind && PLAN_MODE_MUTATING_ACP_TOOL_KINDS.has(kind)) {
    return false;
  }
  const candidates = [
    asNonEmptyString(toolCallRec.toolName),
    asNonEmptyString(toolCallRec.name),
  ].filter((value): value is string => Boolean(value));
  if (candidates.length === 0) {
    return false;
  }
  for (const server of allowedMcpServers) {
    const trimmedServer = server.trim();
    if (!trimmedServer) continue;
    for (const candidate of candidates) {
      const prefixes = [
        `mcp_${trimmedServer}_`,
        `mcp_am_${trimmedServer}_`,
        `mcp__${trimmedServer}__`,
        `${trimmedServer}/`,
      ];
      if (prefixes.some((prefix) => candidate.startsWith(prefix))) {
        return true;
      }
    }
  }
  return false;
}

export interface PermissionDecision {
  response: Record<string, unknown>;
  allowed: boolean;
  toolKind?: string;
  toolLabel: string;
  targetPath?: string;
  planArtifactCandidate: boolean;
}

function buildRejectOutcome(parsedOptions: JsonRecord[]): Record<string, unknown> {
  const rejectPreferred =
    parsedOptions.find((o) => o.kind === 'reject_once') ??
    parsedOptions.find((o) => o.kind === 'reject_always') ??
    parsedOptions.find((o) => {
      const id = asString(o.optionId)?.toLowerCase() ?? '';
      const kind = asString(o.kind)?.toLowerCase() ?? '';
      return id.includes('reject') || id.includes('deny') || kind.includes('reject');
    });
  const rejectOptionId = asNonEmptyString(rejectPreferred?.optionId);
  if (rejectOptionId) {
    return { outcome: { outcome: 'selected', optionId: rejectOptionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

function parsePermissionOptions(params: JsonRecord | null): JsonRecord[] {
  const options = Array.isArray(params?.options) ? params.options : [];
  return options
    .map((entry) => asRecord(entry))
    .filter((entry): entry is JsonRecord => entry !== null);
}

export function selectPermissionDecision(
  params: JsonRecord | null,
  autopilot: boolean,
  opts?: SelectPermissionOutcomeOptions,
): PermissionDecision {
  const parsedOptions = parsePermissionOptions(params);
  const toolCallRec = asRecord(params?.toolCall);
  const toolKind = asString(toolCallRec?.kind)?.trim().toLowerCase() || undefined;
  const targetPath = extractAcpPermissionTargetPath(params);
  const baseTitle =
    asNonEmptyString(toolCallRec?.title) ??
    asNonEmptyString(toolCallRec?.toolName) ??
    asNonEmptyString(toolCallRec?.name) ??
    toolKind ??
    'tool';
  const toolLabel = targetPath ? `${baseTitle} (${targetPath})` : baseTitle;

  if (autopilot) {
    const preferred =
      parsedOptions.find((o) => o.kind === 'allow_always') ??
      parsedOptions.find((o) => o.kind === 'allow_once') ??
      parsedOptions.find((o) => {
        const id = asString(o.optionId)?.toLowerCase() ?? '';
        const kind = asString(o.kind)?.toLowerCase() ?? '';
        return id.includes('allow') || kind.includes('allow');
      }) ??
      parsedOptions[0];
    const optionId = asNonEmptyString(preferred?.optionId);
    if (optionId) {
      return {
        response: { outcome: { outcome: 'selected', optionId } },
        allowed: true,
        toolKind,
        toolLabel,
        targetPath,
        planArtifactCandidate: false,
      };
    }
    return {
      response: { outcome: { outcome: 'cancelled' } },
      allowed: false,
      toolKind,
      toolLabel,
      targetPath,
      planArtifactCandidate: false,
    };
  }

  const isAllowedKind = Boolean(toolKind && PLAN_MODE_ALLOWED_ACP_TOOL_KINDS.has(toolKind));
  const isAllowedMcpTool = isAllowedPlanModeMcpTool(toolCallRec, opts?.allowedMcpServers);
  const isPlanArtifactCandidate =
    toolKind === 'edit' &&
    isAllowedAgyPlanArtifactWrite(targetPath, opts?.planArtifactDir, opts?.platform);

  if (isAllowedKind || isAllowedMcpTool || isPlanArtifactCandidate) {
    const allowPreferred =
      parsedOptions.find((o) => o.kind === 'allow_once') ??
      parsedOptions.find((o) => o.kind === 'allow_always') ??
      parsedOptions.find((o) => {
        const id = asString(o.optionId)?.toLowerCase() ?? '';
        const kind = asString(o.kind)?.toLowerCase() ?? '';
        return id.includes('allow') || kind.includes('allow');
      });
    const allowOptionId = asNonEmptyString(allowPreferred?.optionId);
    if (allowOptionId) {
      return {
        response: { outcome: { outcome: 'selected', optionId: allowOptionId } },
        allowed: true,
        toolKind,
        toolLabel,
        targetPath,
        planArtifactCandidate: isPlanArtifactCandidate,
      };
    }
  }

  return {
    response: buildRejectOutcome(parsedOptions),
    allowed: false,
    toolKind,
    toolLabel,
    targetPath,
    planArtifactCandidate: false,
  };
}

function parsePromptUsage(promptRec: JsonRecord | null): TurnUsageSummary | undefined {
  const metaRec = asRecord(promptRec?._meta);
  const agyMetaRec = asRecord(metaRec?.antigravity);
  const usageRec =
    asRecord(promptRec?.usage) ??
    asRecord(metaRec?.usage) ??
    asRecord(agyMetaRec?.usage);
  if (!usageRec) return undefined;
  return {
    inputTokens: Math.floor(asNumber(usageRec.input_tokens ?? usageRec.inputTokens)),
    outputTokens: Math.floor(asNumber(usageRec.output_tokens ?? usageRec.outputTokens)),
    cacheReadTokens: Math.floor(
      asNumber(
        usageRec.cache_read_tokens ??
          usageRec.cached_tokens ??
          usageRec.cacheReadTokens ??
          usageRec.cachedReadTokens,
      ),
    ),
    cacheWriteTokens: Math.floor(
      asNumber(
        usageRec.cache_write_tokens ??
          usageRec.cacheWriteTokens ??
          usageRec.cachedWriteTokens,
      ),
    ),
    estimatedCostUsd: asNumber(usageRec.estimated_cost_usd ?? usageRec.cost_usd ?? usageRec.cost),
  };
}

function mergeUsageSummaries(
  prev: TurnUsageSummary | undefined,
  next: TurnUsageSummary | undefined,
): TurnUsageSummary | undefined {
  if (!prev) return next;
  if (!next) return prev;
  return {
    inputTokens: prev.inputTokens + next.inputTokens,
    outputTokens: prev.outputTokens + next.outputTokens,
    cacheReadTokens: prev.cacheReadTokens + next.cacheReadTokens,
    cacheWriteTokens: prev.cacheWriteTokens + next.cacheWriteTokens,
    estimatedCostUsd: prev.estimatedCostUsd + next.estimatedCostUsd,
    ...(next.contextTokens !== undefined
      ? { contextTokens: next.contextTokens }
      : prev.contextTokens !== undefined
        ? { contextTokens: prev.contextTokens }
        : {}),
    ...(next.contextWindowTokens !== undefined
      ? { contextWindowTokens: next.contextWindowTokens }
      : prev.contextWindowTokens !== undefined
        ? { contextWindowTokens: prev.contextWindowTokens }
        : {}),
  };
}

function summarizeErrorText(raw: string): string | undefined {
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= MAX_TOOL_ERROR_SUMMARY_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_TOOL_ERROR_SUMMARY_CHARS - 3).trimEnd()}...`;
}

export function extractToolError(update: JsonRecord): string | undefined {
  const errRec = asRecord(update.error);
  const rawOutRec = asRecord(update.rawOutput);
  const rawOutErrRec = asRecord(rawOutRec?.error);
  const rawCandidate =
    asNonEmptyString(update.error) ??
    asNonEmptyString(errRec?.message) ??
    asNonEmptyString(update.errorMessage) ??
    asNonEmptyString(update.error_message) ??
    asNonEmptyString(rawOutRec?.error) ??
    asNonEmptyString(rawOutErrRec?.message) ??
    asNonEmptyString(update.rawOutput) ??
    asNonEmptyString(rawOutRec?.stderr) ??
    asNonEmptyString(rawOutRec?.message) ??
    asNonEmptyString(update.message) ??
    asNonEmptyString(extractChunkText(update.content));

  return rawCandidate ? summarizeErrorText(rawCandidate) : undefined;
}

export function selectPermissionOutcome(
  params: JsonRecord | null,
  autopilot: boolean,
  opts?: SelectPermissionOutcomeOptions,
): Record<string, unknown> {
  return selectPermissionDecision(params, autopilot, opts).response;
}

async function applyAcpModelConfig(
  sendRequest: (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>,
  sessionId: string,
  requestedModel: string,
  sessionResult: JsonRecord | null,
): Promise<void> {
  const trimmedModel = requestedModel.trim();
  if (!trimmedModel || !sessionResult) return;

  const configOptions = Array.isArray(sessionResult.configOptions)
    ? sessionResult.configOptions.map((o) => asRecord(o)).filter((o): o is JsonRecord => o !== null)
    : [];
  const modelConfig = configOptions.find((o) => o.id === 'model');
  const thoughtConfig = configOptions.find((o) => o.id === 'thought_level');

  const modelOptionValues = new Set<string>(
    Array.isArray(modelConfig?.options)
      ? modelConfig.options
          .map((opt) => asString(asRecord(opt)?.value))
          .filter((v): v is string => Boolean(v))
      : [],
  );
  const thoughtOptionValues = new Set<string>(
    Array.isArray(thoughtConfig?.options)
      ? thoughtConfig.options
          .map((opt) => asString(asRecord(opt)?.value))
          .filter((v): v is string => Boolean(v))
      : [],
  );

  const modelsRec = asRecord(sessionResult.models);
  const availableModels = Array.isArray(modelsRec?.availableModels)
    ? modelsRec.availableModels
        .map((m) => asString(asRecord(m)?.modelId))
        .filter((v): v is string => Boolean(v))
    : [];

  if (modelOptionValues.has(trimmedModel)) {
    if (modelConfig?.currentValue !== trimmedModel) {
      await sendRequest('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: trimmedModel,
      });
    }
    return;
  }

  const levelMatch = /^(.+)-(low|medium|high|xhigh)$/i.exec(trimmedModel);
  if (levelMatch) {
    const baseModel = levelMatch[1]!;
    const thoughtLevel = levelMatch[2]!.toLowerCase();
    if (modelOptionValues.has(baseModel)) {
      if (modelConfig?.currentValue !== baseModel) {
        await sendRequest('session/set_config_option', {
          sessionId,
          configId: 'model',
          value: baseModel,
        });
      }
      if (thoughtOptionValues.has(thoughtLevel) && thoughtConfig?.currentValue !== thoughtLevel) {
        await sendRequest('session/set_config_option', {
          sessionId,
          configId: 'thought_level',
          value: thoughtLevel,
        });
      }
      return;
    }
  }

  if (availableModels.includes(trimmedModel)) {
    if (modelsRec?.currentModelId !== trimmedModel) {
      await sendRequest('session/set_model', {
        sessionId,
        modelId: trimmedModel,
      }).catch(() => undefined);
    }
    return;
  }

  // Fallback: attempt session/set_config_option with the requested model so
  // unsupported-model errors surface naturally when agy rejects it.
  if (modelConfig) {
    await sendRequest('session/set_config_option', {
      sessionId,
      configId: 'model',
      value: trimmedModel,
    });
  }
}

export function resolveAcpModeId(sessionResult: JsonRecord | null, autopilot: boolean): string {
  const modesRec = asRecord(sessionResult?.modes);
  const availableModes = Array.isArray(modesRec?.availableModes)
    ? modesRec.availableModes
        .map((m) => {
          const rec = asRecord(m);
          return asNonEmptyString(rec?.id) ?? asNonEmptyString(rec?.modeId);
        })
        .filter((v): v is string => Boolean(v))
    : [];

  let advertisedModes = availableModes;
  if (advertisedModes.length === 0) {
    const configOptions = Array.isArray(sessionResult?.configOptions)
      ? sessionResult.configOptions
          .map((o) => asRecord(o))
          .filter((o): o is JsonRecord => o !== null)
      : [];
    const modeConfig = configOptions.find((o) => o.id === 'mode');
    if (Array.isArray(modeConfig?.options)) {
      advertisedModes = modeConfig.options
        .map((opt) => asNonEmptyString(asRecord(opt)?.value))
        .filter((v): v is string => Boolean(v));
    }
  }

  if (!autopilot) {
    if (advertisedModes.length === 0 || advertisedModes.includes('plan')) {
      return 'plan';
    }
    if (advertisedModes.includes('default')) {
      return 'default';
    }
    return advertisedModes[0]!;
  }

  if (advertisedModes.length === 0) {
    return 'accept-edits';
  }
  if (advertisedModes.includes('auto')) {
    return 'auto';
  }
  if (advertisedModes.includes('accept-edits')) {
    return 'accept-edits';
  }
  if (advertisedModes.includes('default')) {
    return 'default';
  }
  return advertisedModes[0]!;
}

export async function executeAgyAcpTurn(
  options: ExecuteAgyAcpTurnOptions,
): Promise<HarnessCustomExecuteResult> {
  const {
    command,
    args,
    cwd,
    env,
    prompt,
    request,
    emit,
    messageId,
    signal,
    killGraceMs,
    initTimeoutMs = 15_000,
    usageTimeoutMs = 5_000,
    closeTimeoutMs = 1_000,
  } = options;
  const {
    mcpServers: stagedMcpServers,
    allowedPlanModeMcpServers,
    createMcpHeaderFile,
    onWarning,
    platform,
  } = options;

  let capturedStdout = '';
  let capturedStderr = '';
  let stdoutBuffer = '';
  let exitCode: number | null = null;
  let exitSignal: NodeJS.Signals | null = null;
  let spawnError: Error | null = null;
  let initialized = false;
  let sessionId: string | null = request.externalSessionId?.trim() || null;
  let hasUsageCommand = false;
  let suppressAssistantOutput = false;

  let currentStepChunks: string[] = [];
  const completedSteps: string[] = [];
  let postToolSteps: string[] = [];
  const thoughtChunks: string[] = [];
  const startedToolCalls = new Set<string>();
  const finishedToolCalls = new Set<string>();
  let sawAnyTool = false;
  let sawToolSinceLastText = false;
  let toolSeq = 0;

  let contextTokens: number | null = null;
  let contextWindowTokens: number | null = null;
  let promptUsage: TurnUsageSummary | undefined;
  let errorMessage: string | null = null;
  let promptCompleted = false;
  let usageProbeText = '';
  const deniedPlanModeTools: string[] = [];
  let planArtifactDir: string | null = null;
  const autopilot = isAutopilotMode(request.mode);

  const hasAssistantText = () =>
    currentStepChunks.join('').trim().length > 0 ||
    completedSteps.some((s) => s.trim().length > 0);

  const commitCurrentStep = () => {
    if (currentStepChunks.length > 0) {
      const text = currentStepChunks.join('').trim();
      if (text) {
        completedSteps.push(text);
        postToolSteps.push(text);
      }
      currentStepChunks = [];
    }
  };

  const onToolBoundary = () => {
    commitCurrentStep();
    sawAnyTool = true;
    sawToolSinceLastText = true;
    postToolSteps = [];
  };

  const emitTextDelta = (delta: string) => {
    if (!delta) return;
    const needsStepSeparator =
      currentStepChunks.length === 0 &&
      postToolSteps.length > 0 &&
      !sawToolSinceLastText;
    sawToolSinceLastText = false;
    currentStepChunks.push(delta);
    emit({
      type: 'assistant_delta',
      sessionId: request.sessionId,
      turnId: request.turnId,
      messageId,
      delta: needsStepSeparator ? `\n\n${delta}` : delta,
      timestamp: new Date().toISOString(),
    });
  };

  const child = spawnInProcessGroup(command, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin?.on('error', () => {
    // Ignore EPIPE when child exits before reading stdin (e.g. legacy agy without acp)
  });

  let nextId = 1;
  const pendingRequests = new Map<number, PendingRpc>();
  let killPromise: Promise<unknown> | null = null;
  let processExited = false;

  const rejectAllPending = (err: Error) => {
    for (const [id, pending] of pendingRequests.entries()) {
      if (pending.timer) clearTimeout(pending.timer);
      pendingRequests.delete(id);
      pending.reject(err);
    }
  };

  const closePromise = new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      processExited = true;
      resolve();
    };

    child.once('error', (err) => {
      spawnError = err;
      rejectAllPending(err);
      done();
    });

    child.once('close', (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      rejectAllPending(
        new Error(`agy acp exited unexpectedly (code=${String(code)}, signal=${String(sig)})`),
      );
      done();
    });
  });

  const sendRaw = (payload: Record<string, unknown>) => {
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      return false;
    }
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  const sendNotification = (method: string, params: Record<string, unknown>) => {
    sendRaw({ jsonrpc: '2.0', method, params });
  };

  const sendResponse = (id: unknown, result: Record<string, unknown>) => {
    sendRaw({ jsonrpc: '2.0', id, result });
  };

  const sendRequest = (
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> => {
    if (processExited || spawnError) {
      return Promise.reject(
        spawnError ?? new Error(`agy acp process already exited before ${method}`),
      );
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(() => {
              pendingRequests.delete(id);
              reject(new Error(`agy acp request "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;

      pendingRequests.set(id, { method, resolve, reject, timer });
      const ok = sendRaw({ jsonrpc: '2.0', id, method, params });
      if (!ok) {
        if (timer) clearTimeout(timer);
        pendingRequests.delete(id);
        reject(new Error(`Failed to write agy acp request "${method}" to stdin`));
      }
    });
  };

  const triggerAbortKill = () => {
    if (sessionId) {
      sendNotification('session/cancel', { sessionId });
    }
    rejectAllPending(new Error('Turn cancelled'));
    if (!killPromise) {
      killPromise = new Promise<void>((resolve) => {
        setTimeout(() => {
          killProcessTree(child, { graceMs: killGraceMs })
            .catch(() => undefined)
            .finally(resolve);
        }, sessionId ? 100 : 0);
      });
    }
  };

  if (signal.aborted) {
    triggerAbortKill();
  } else {
    signal.addEventListener('abort', triggerAbortKill, { once: true });
  }

  const handleSessionUpdate = (update: JsonRecord) => {
    const updateType = asString(update.sessionUpdate);
    if (!updateType) return;

    if (updateType === 'available_commands_update') {
      const cmds = Array.isArray(update.availableCommands) ? update.availableCommands : [];
      hasUsageCommand = cmds.some((c) => asString(asRecord(c)?.name) === 'usage');
      return;
    }

    if (updateType === 'agent_message_chunk') {
      const text = extractChunkText(update.content);
      if (suppressAssistantOutput) {
        if (text) {
          usageProbeText += text;
          const ctxMatch = /-\s*Context:\s*([\d,]+)\s*\/\s*([\d,]+)\s*tokens\b/i.exec(
            usageProbeText,
          );
          if (ctxMatch) {
            const parsedUsed = Number.parseInt(ctxMatch[1]!.replace(/,/g, ''), 10);
            const parsedSize = Number.parseInt(ctxMatch[2]!.replace(/,/g, ''), 10);
            if (contextTokens === null && Number.isFinite(parsedUsed) && parsedUsed >= 0) {
              contextTokens = parsedUsed;
            }
            if (contextWindowTokens === null && Number.isFinite(parsedSize) && parsedSize > 0) {
              contextWindowTokens = parsedSize;
            }
          }
        }
        return;
      }
      if (text) {
        emitTextDelta(text);
      }
      return;
    }

    if (updateType === 'agent_thought_chunk') {
      if (suppressAssistantOutput) return;
      const text = extractChunkText(update.content);
      if (text) {
        thoughtChunks.push(text);
        emit({
          type: 'thought_delta',
          sessionId: request.sessionId,
          turnId: request.turnId,
          delta: text,
          timestamp: new Date().toISOString(),
        });
      }
      return;
    }

    if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      if (suppressAssistantOutput) return;
      const rawId = asNonEmptyString(update.toolCallId);
      const toolCallId = rawId ?? `agy-acp-tool-${++toolSeq}`;
      const toolName =
        asNonEmptyString(update.title) ??
        asNonEmptyString(update.toolName) ??
        asNonEmptyString(update.name) ??
        asNonEmptyString(update.kind) ??
        'tool';
      const status = asString(update.status)?.toLowerCase() ?? '';
      const isCancelled = status === 'cancelled' || status === 'canceled';
      const isFailed = status === 'failed' || status === 'error' || isCancelled;
      const isCompleted = status === 'completed' || status === 'done';
      const isTerminal = isFailed || isCompleted;

      if (!startedToolCalls.has(toolCallId)) {
        onToolBoundary();
        startedToolCalls.add(toolCallId);
        emit({
          type: 'tool_call',
          sessionId: request.sessionId,
          turnId: request.turnId,
          toolCallId,
          toolName,
          input: update.rawInput ?? update.input ?? update.arguments,
          timestamp: new Date().toISOString(),
        });
      }

      if (isTerminal && !finishedToolCalls.has(toolCallId)) {
        finishedToolCalls.add(toolCallId);
        const extractedErr = extractToolError(update);
        emit({
          type: 'tool_result',
          sessionId: request.sessionId,
          turnId: request.turnId,
          toolCallId,
          toolName,
          status: isFailed ? 'failed' : 'completed',
          output: update.rawOutput ?? update.output ?? update.content,
          error: isFailed
            ? extractedErr ?? (isCancelled ? 'Tool execution canceled' : 'Agy tool execution failed')
            : null,
          timestamp: new Date().toISOString(),
        });
      }
      return;
    }

    if (updateType === 'usage_update') {
      if (typeof update.used === 'number' && Number.isFinite(update.used) && update.used >= 0) {
        contextTokens = Math.floor(update.used);
      }
      if (typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0) {
        contextWindowTokens = Math.floor(update.size);
      }
    }
  };

  const processStdoutLine = (rawLine: string) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    const msg = asRecord(parsed);
    if (!msg) return;

    const hasId = 'id' in msg && msg.id !== undefined && msg.id !== null;
    const method = asString(msg.method);

    if (hasId && method) {
      if (method === 'session/request_permission') {
        const reqParams = asRecord(msg.params);
        const decision = selectPermissionDecision(reqParams, autopilot, {
          planArtifactDir,
          allowedMcpServers: allowedPlanModeMcpServers,
        });
        if (decision.planArtifactCandidate && decision.targetPath && planArtifactDir) {
          const allowedRoot = planArtifactDir;
          const targetPath = decision.targetPath;
          void verifyNoSymlinkEscape(targetPath, allowedRoot)
            .catch(() => false)
            .then((safe) => {
              if (safe) {
                sendResponse(msg.id, decision.response);
                return;
              }
              if (!autopilot) {
                deniedPlanModeTools.push(decision.toolLabel);
              }
              sendResponse(msg.id, buildRejectOutcome(parsePermissionOptions(reqParams)));
            });
          return;
        }
        if (!autopilot && !decision.allowed) {
          deniedPlanModeTools.push(decision.toolLabel);
        }
        sendResponse(msg.id, decision.response);
      } else {
        sendRaw({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${method}` },
        });
      }
      return;
    }

    if (hasId) {
      const numericId = typeof msg.id === 'number' ? msg.id : Number(msg.id);
      const pending = pendingRequests.get(numericId);
      if (!pending) return;
      pendingRequests.delete(numericId);
      if (pending.timer) clearTimeout(pending.timer);

      const errRec = asRecord(msg.error);
      if (errRec) {
        const errMsg = asNonEmptyString(errRec.message) ?? `ACP error in ${pending.method}`;
        pending.reject(new Error(errMsg));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (method === 'session/update') {
      const params = asRecord(msg.params);
      const update = asRecord(params?.update);
      if (update) {
        handleSessionUpdate(update);
      }
    }
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    capturedStdout = appendBounded(capturedStdout, text);
    stdoutBuffer += text;
    const lines = stdoutBuffer.split(/\r?\n/);
    stdoutBuffer = lines.pop() ?? '';
    for (const line of lines) {
      processStdoutLine(line);
    }
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    capturedStderr = appendBounded(capturedStderr, text);
  });

  try {
    let initResult: JsonRecord | null = null;
    try {
      initResult = asRecord(
        await sendRequest(
          'initialize',
          {
            protocolVersion: 1,
            clientInfo: { name: 'agentmesh-runner', version: '3.0.0' },
          },
          initTimeoutMs,
        ),
      );
      initialized = true;
    } catch (initErr) {
      const isEnoent =
        spawnError !== null &&
        'code' in spawnError &&
        (spawnError as NodeJS.ErrnoException).code === 'ENOENT';
      if (!signal.aborted && !isEnoent && !initialized) {
        if (!processExited) {
          await killProcessTree(child, { graceMs: Math.min(killGraceMs, 500) }).catch(() => undefined);
        }
        await closePromise;
        throw new AcpNotSupportedError(
          initErr instanceof Error ? initErr.message : String(initErr),
          {
            exitCode,
            exitSignal,
            stdout: capturedStdout,
            stderr: capturedStderr,
          },
        );
      }
      throw initErr;
    }

    if (signal.aborted) {
      throw new Error('Turn cancelled');
    }

    // Mount staged MCP servers natively over the ACP JSON-RPC pipe. Header
    // values travel inside the stdin pipe (never argv or disk) for native
    // streamable-HTTP servers; SSE remotes (or remotes when the agent did not
    // advertise `mcpCapabilities.http`) fall back to an `mcp-remote` stdio
    // bridge backed by a staged 0600 --header-file.
    const agentCapsRec =
      asRecord(initResult?.agentCapabilities) ?? asRecord(initResult?.agent_capabilities);
    const mcpCapsRec =
      asRecord(agentCapsRec?.mcpCapabilities) ?? asRecord(agentCapsRec?.mcp_capabilities);
    const supportsHttp = mcpCapsRec?.http === true;

    const acpMcpServers: AgyAcpMcpServer[] = [];
    if (stagedMcpServers && Object.keys(stagedMcpServers).length > 0) {
      // Partition staged servers by what each one needs to mount. Only
      // header-bearing remotes that must go through an `mcp-remote` stdio
      // bridge require the header-file helper; stdio servers and native
      // streamable-HTTP servers (headers travel over the JSON-RPC stdin pipe)
      // mount regardless, so a missing helper must not drop them.
      const mountable: Record<string, McpServerSpec> = {};
      const skippedForHeaderFile: string[] = [];
      const bridgedHttpNames: string[] = [];
      for (const [name, spec] of Object.entries(stagedMcpServers)) {
        if (!isRemoteMcpServerSpec(spec)) {
          mountable[name] = spec;
          continue;
        }
        const isSse = spec.transport === 'sse';
        const needsBridge = isSse || !supportsHttp;
        if (!needsBridge) {
          mountable[name] = spec;
          continue;
        }
        if (!isSse) {
          bridgedHttpNames.push(name);
        }
        const hasHeaders = Boolean(spec.headers && Object.keys(spec.headers).length > 0);
        if (hasHeaders && !createMcpHeaderFile) {
          skippedForHeaderFile.push(name);
          continue;
        }
        mountable[name] = spec;
      }
      if (bridgedHttpNames.length > 0 && !supportsHttp) {
        onWarning?.(
          `agy acp did not advertise MCP streamable-HTTP capability; falling back to the mcp-remote stdio bridge for remote MCP server(s): ${bridgedHttpNames.join(', ')}`,
        );
      }
      if (skippedForHeaderFile.length > 0) {
        onWarning?.(
          `Skipped MCP server(s) requiring an mcp-remote header-file bridge (no header-file helper was provided): ${skippedForHeaderFile.join(', ')}`,
        );
      }
      if (Object.keys(mountable).length > 0) {
        try {
          const built = await buildAgyAcpMcpServers({
            servers: mountable,
            supportsHttp,
            createHeaderFile: createMcpHeaderFile,
            platform,
          });
          acpMcpServers.push(...built);
          if (built.length === 0) {
            onWarning?.(
              `No MCP servers could be mounted into the agy acp session (staged: ${Object.keys(mountable).join(', ')})`,
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          onWarning?.(`Failed to build agy acp MCP server list (servers left unmounted): ${msg}`);
        }
      }
    }

    const resumeId = request.externalSessionId?.trim();
    const sessionMethod = resumeId ? 'session/resume' : 'session/new';
    let sessionRaw: unknown;
    try {
      sessionRaw = resumeId
        ? await sendRequest(sessionMethod, {
            sessionId: resumeId,
            cwd,
            mcpServers: acpMcpServers,
          })
        : await sendRequest(sessionMethod, {
            cwd,
            mcpServers: acpMcpServers,
          });
    } catch (err) {
      // Never silently retry with an empty server list: surface which servers
      // were rejected, then propagate so the turn fails loudly.
      if (acpMcpServers.length > 0 && !signal.aborted) {
        const msg = err instanceof Error ? err.message : String(err);
        const names = acpMcpServers.map((server) => server.name).join(', ');
        onWarning?.(
          `agy acp rejected ${sessionMethod} with ${acpMcpServers.length} MCP server(s) mounted (${names}): ${msg}`,
        );
      }
      throw err;
    }

    const sessionRec = asRecord(sessionRaw);
    sessionId = asNonEmptyString(sessionRec?.sessionId) ?? resumeId ?? null;
    if (!sessionId) {
      throw new Error('agy acp did not return a sessionId');
    }
    planArtifactDir = resolveAgyBrainArtifactDir(env, sessionId);

    const resolvedModeId = resolveAcpModeId(sessionRec, autopilot);
    try {
      await sendRequest('session/set_mode', {
        sessionId,
        modeId: resolvedModeId,
      });
    } catch (modeErr) {
      const modeErrMsg = modeErr instanceof Error ? modeErr.message : String(modeErr);
      if (
        autopilot &&
        resolvedModeId === 'auto' &&
        /auto\s*mode|sandbox|not available/i.test(modeErrMsg)
      ) {
        await sendRequest('session/set_mode', {
          sessionId,
          modeId: 'accept-edits',
        });
      } else {
        throw modeErr;
      }
    }

    await applyAcpModelConfig(sendRequest, sessionId, request.model, sessionRec);

    const promptRaw = await sendRequest('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: prompt }],
    });

    const promptRec = asRecord(promptRaw);
    promptUsage = mergeUsageSummaries(promptUsage, parsePromptUsage(promptRec));

    if (promptRec?.error) {
      const errRec = asRecord(promptRec.error);
      errorMessage =
        asNonEmptyString(errRec?.message) ??
        asNonEmptyString(promptRec.error) ??
        'Agy ACP prompt error';
    } else if (asString(promptRec?.stopReason)?.toLowerCase() === 'refusal') {
      errorMessage = 'Agy refused the prompt';
    } else {
      promptCompleted = true;
    }

    // One-shot recovery nudge when agy ends a Plan-mode turn silently after a
    // denied write (often caused by agy's built-in /plan prompt instructing it
    // to write plan.md to a path outside its session artifact directory).
    if (
      promptCompleted &&
      !autopilot &&
      deniedPlanModeTools.length > 0 &&
      !hasAssistantText() &&
      !signal.aborted
    ) {
      const deniedLabel = [...new Set(deniedPlanModeTools)].join(', ');
      const nudgePrompt = `Your previous file-write tool call (${deniedLabel}) was blocked because AgentMesh is in read-only Plan mode. Do NOT call write_file to edit repository files or .system_generated/logs/. Reply directly in text with your questions or final plan, and include the full Markdown inside an <agentmesh_artifact name="plan.md">...</agentmesh_artifact> block so AgentMesh saves it to the Spec tab.`;
      promptCompleted = false;
      try {
        const nudgeRaw = await sendRequest('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: nudgePrompt }],
        });
        const nudgeRec = asRecord(nudgeRaw);
        promptUsage = mergeUsageSummaries(promptUsage, parsePromptUsage(nudgeRec));
        const nudgeStop = asString(nudgeRec?.stopReason)?.toLowerCase();
        if (!nudgeRec?.error && nudgeStop !== 'refusal' && hasAssistantText()) {
          promptCompleted = true;
        }
      } catch {
        // Handled by fallback errorMessage below
      }
      if (!promptCompleted && !signal.aborted && !errorMessage) {
        errorMessage = `Plan mode blocked ${deniedLabel} because the session is read-only (only .md artifacts inside agy's session artifact directory are writable), and the model ended the turn without a text response. Retry or ask it to reply inline with <agentmesh_artifact name="plan.md">.`;
      }
    }

    // Best-effort zero-LLM-cost /usage refresh on the same ACP process to get
    // authoritative live contextTokens (used) & contextWindowTokens (size).
    if (hasUsageCommand && !signal.aborted && !errorMessage) {
      usageProbeText = '';
      suppressAssistantOutput = true;
      await sendRequest(
        'session/prompt',
        {
          sessionId,
          prompt: [{ type: 'text', text: '/usage' }],
        },
        usageTimeoutMs,
      ).catch(() => undefined);
      suppressAssistantOutput = false;
    }

    if (!signal.aborted) {
      await sendRequest('session/close', { sessionId }, closeTimeoutMs).catch(() => undefined);
    }
  } catch (err) {
    if (err instanceof AcpNotSupportedError) {
      throw err;
    }
    if (!signal.aborted && !errorMessage) {
      errorMessage = err instanceof Error ? err.message : String(err);
    }
  } finally {
    signal.removeEventListener('abort', triggerAbortKill);
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.end();
    }
    if (!processExited) {
      const exitedCleanly = await Promise.race([
        closePromise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 750)),
      ]);
      if (!exitedCleanly) {
        await killProcessTree(child, { graceMs: Math.min(killGraceMs, 500) }).catch(() => undefined);
      }
    }
    if (killPromise) {
      await killPromise;
    }
    await closePromise;
    if (stdoutBuffer.trim()) {
      processStdoutLine(stdoutBuffer);
      stdoutBuffer = '';
    }
  }

  commitCurrentStep();

  const hasUsageData =
    promptUsage !== undefined || contextTokens !== null || contextWindowTokens !== null;
  const finalUsage: TurnUsageSummary | undefined = hasUsageData
    ? {
        inputTokens: promptUsage?.inputTokens ?? 0,
        outputTokens: promptUsage?.outputTokens ?? 0,
        cacheReadTokens: promptUsage?.cacheReadTokens ?? 0,
        cacheWriteTokens: promptUsage?.cacheWriteTokens ?? 0,
        estimatedCostUsd: promptUsage?.estimatedCostUsd ?? 0,
        ...(contextTokens !== null ? { contextTokens } : {}),
        ...(contextWindowTokens !== null ? { contextWindowTokens } : {}),
      }
    : undefined;

  const finalText = sawAnyTool
    ? postToolSteps.join('\n\n') || completedSteps[completedSteps.length - 1] || ''
    : completedSteps.join('\n\n');

  const summary: HarnessParseSummary = {
    finalText,
    thought: thoughtChunks.join('').trim() || null,
    externalSessionId: sessionId,
    usage: finalUsage,
    errorMessage,
    emittedUsage: false,
  };

  const normalizedAfterPrompt =
    promptCompleted && !errorMessage && !signal.aborted && !spawnError;

  return {
    summary,
    exitCode: normalizedAfterPrompt
      ? 0
      : errorMessage && (exitCode === null || exitCode === 0)
        ? 1
        : exitCode,
    exitSignal: normalizedAfterPrompt ? null : exitSignal,
    spawnError,
    stdout: capturedStdout,
    stderr: capturedStderr,
  };
}
