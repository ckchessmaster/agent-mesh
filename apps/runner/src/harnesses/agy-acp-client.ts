import { isAutopilotMode, type TurnUsageSummary } from '@agentmesh/shared';
import { killProcessTree, spawnInProcessGroup } from '../process/kill-tree.js';
import type { TurnEventCallback } from '../runner-daemon.js';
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
): Record<string, unknown> {
  const options = Array.isArray(params?.options) ? params.options : [];
  const parsedOptions = options
    .map((entry) => asRecord(entry))
    .filter((entry): entry is JsonRecord => entry !== null);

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
      return { outcome: { outcome: 'selected', optionId } };
    }
    return { outcome: { outcome: 'cancelled' } };
  }

  const toolCallRec = asRecord(params?.toolCall);
  const toolKind = asString(toolCallRec?.kind)?.trim().toLowerCase();
  if (toolKind && PLAN_MODE_ALLOWED_ACP_TOOL_KINDS.has(toolKind)) {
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
      return { outcome: { outcome: 'selected', optionId: allowOptionId } };
    }
  }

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
        const outcome = selectPermissionOutcome(
          asRecord(msg.params),
          isAutopilotMode(request.mode),
        );
        sendResponse(msg.id, outcome);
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
    try {
      await sendRequest(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'agentmesh-runner', version: '3.0.0' },
        },
        initTimeoutMs,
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

    const resumeId = request.externalSessionId?.trim();
    const sessionRaw = resumeId
      ? await sendRequest('session/resume', {
          sessionId: resumeId,
          cwd,
          mcpServers: [],
        })
      : await sendRequest('session/new', {
          cwd,
          mcpServers: [],
        });

    const sessionRec = asRecord(sessionRaw);
    sessionId = asNonEmptyString(sessionRec?.sessionId) ?? resumeId ?? null;
    if (!sessionId) {
      throw new Error('agy acp did not return a sessionId');
    }

    const autopilot = isAutopilotMode(request.mode);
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
    const metaRec = asRecord(promptRec?._meta);
    const agyMetaRec = asRecord(metaRec?.antigravity);
    const usageRec =
      asRecord(promptRec?.usage) ??
      asRecord(metaRec?.usage) ??
      asRecord(agyMetaRec?.usage);

    if (usageRec) {
      promptUsage = {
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
