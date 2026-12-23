import fs from 'node:fs/promises';
import path from 'node:path';
import { agyEffortArg, isAutopilotMode, type TurnUsageSummary } from '@agentmesh/shared';
import { killProcessTree, spawnInProcessGroup } from '../process/kill-tree.js';
import { AcpNotSupportedError, executeAgyAcpTurn } from './agy-acp-client.js';
import { resolveVaultAuthDir } from './auth-bundle.js';
import { getPlanModeAllowedMcpServers } from './mcp-config.js';
import {
  STDIN_PROMPT_THRESHOLD_CHARS,
  sanitizeProfileSegment,
  type CliHarnessAdapter,
  type HarnessCustomExecuteContext,
  type HarnessCustomExecuteResult,
  type HarnessInvocation,
  type HarnessInvocationContext,
  type HarnessOutputParser,
  type HarnessParseSummary,
  type HarnessParserContext,
} from './types.js';

const MAX_CAPTURED_STREAM_CHARS = 128 * 1024;

function appendBounded(current: string, chunk: string): string {
  const combined = current + chunk;
  if (combined.length <= MAX_CAPTURED_STREAM_CHARS) {
    return combined;
  }
  return combined.slice(combined.length - MAX_CAPTURED_STREAM_CHARS);
}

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

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Antigravity CLI (`agy`) harness adapter.
 * Invokes `agy` headless with `--output-format stream-json`, `--model`, and `--resume`
 * when an `externalSessionId` is present, with isolated OAuth/config state under `STATE_ROOT`.
 */
export class AgyHarnessAdapter implements CliHarnessAdapter {
  readonly harness = 'agy' as const;
  readonly defaultBinary = 'agy';

  async buildInvocation(ctx: HarnessInvocationContext): Promise<HarnessInvocation> {
    const { request, prompt, stateRoot, baseEnv, binaryOverride } = ctx;
    const command = binaryOverride ?? request.env?.AGY_BIN ?? this.defaultBinary;

    const args: string[] = [];

    if (request.externalSessionId?.trim()) {
      args.push('--resume', request.externalSessionId.trim());
    }

    if (request.model.trim()) {
      args.push('--model', request.model.trim());
    }

    // Antigravity CLI accepts `none` for "no thinking"; other levels pass through.
    const effortArg = agyEffortArg(request.thinkingLevel);
    if (effortArg) {
      args.push('--effort', effortArg);
    }

    if (isAutopilotMode(request.mode)) {
      args.push('--mode', 'accept-edits', '--dangerously-skip-permissions');
    } else {
      args.push('--mode', 'plan', '--dangerously-skip-permissions');
    }

    const useStdin = prompt.length > STDIN_PROMPT_THRESHOLD_CHARS;
    if (useStdin) {
      args.push('--print', '--output-format', 'stream-json');
    } else {
      args.push('--output-format', 'stream-json', '-p', prompt);
    }

    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...(request.env ?? {}),
      AGENTMESH_SESSION_ID: request.sessionId,
      AGENTMESH_TURN_ID: request.turnId,
      AGENTMESH_ACCOUNT_ID: request.accountId,
      AGENTMESH_HARNESS: this.harness,
      // NOTE: no AGENTMESH_MCP_CONFIG_PATH here. Normal turns run `agy acp`
      // and mount MCP servers over the ACP JSON-RPC pipe (nothing staged on
      // disk); only the stream-json fallback injects the lazily staged
      // `.agents/plugins/am/mcp_config.json` path (see
      // executeStreamJsonTurnWithPluginFallback).
    };

    const authSyncEnabled =
      (baseEnv.AGENTMESH_AUTH_SYNC ?? process.env.AGENTMESH_AUTH_SYNC) !== 'false';
    const vaultDir = authSyncEnabled
      ? await resolveVaultAuthDir(stateRoot, 'harness', 'agy', request.cliProfile)
      : null;

    if (vaultDir) {
      if (!request.env?.XDG_CONFIG_HOME) {
        const xdgConfigHome = path.join(vaultDir, 'config');
        await fs.mkdir(xdgConfigHome, { recursive: true });
        env.XDG_CONFIG_HOME = xdgConfigHome;
      }
      if (!request.env?.HOME) {
        const isolatedHome = path.join(vaultDir, 'home');
        await fs.mkdir(isolatedHome, { recursive: true });
        env.HOME = isolatedHome;
      }
    } else if (request.cliProfile?.trim()) {
      const profileSlug = sanitizeProfileSegment(request.cliProfile);
      const agyStateDir = path.join(stateRoot, 'agy', profileSlug);

      if (!request.env?.XDG_CONFIG_HOME) {
        const xdgConfigHome = path.join(agyStateDir, 'config');
        await fs.mkdir(xdgConfigHome, { recursive: true });
        env.XDG_CONFIG_HOME = xdgConfigHome;
      }

      if (!request.env?.HOME) {
        const isolatedHome = path.join(agyStateDir, 'home');
        await fs.mkdir(isolatedHome, { recursive: true });
        env.HOME = isolatedHome;
      }
    }

    let oauthToken =
      request.env?.ANTIGRAVITY_OAUTH_TOKEN?.trim() ||
      baseEnv.ANTIGRAVITY_OAUTH_TOKEN?.trim();
    if (!oauthToken && vaultDir) {
      try {
        const tok = (
          await fs.readFile(
            path.join(vaultDir, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
            'utf8',
          )
        ).trim();
        if (tok) oauthToken = tok;
      } catch {
        // ignore missing token file
      }
    }
    if (oauthToken) {
      env.ANTIGRAVITY_OAUTH_TOKEN = oauthToken;
    }

    return {
      command,
      args,
      env,
      cwd: request.worktreePath,
      ...(useStdin ? { stdin: prompt } : {}),
    };
  }

  createOutputParser(ctx: HarnessParserContext): HarnessOutputParser {
    const { request, emit, messageId } = ctx;
    let currentStepChunks: string[] = [];
    const completedSteps: string[] = [];
    let postToolSteps: string[] = [];
    const thoughtChunks: string[] = [];
    const startedToolCalls = new Set<string>();
    const activeToolIdsByIndex = new Map<number, string>();
    const activeToolIdsByName = new Map<string, string[]>();

    let externalSessionId: string | null = request.externalSessionId ?? null;
    let latestUsage: TurnUsageSummary | undefined;
    let lastStepContextTokens: number | null = null;
    let reportedContextWindowTokens: number | null = null;
    let emittedUsage = false;
    let errorMessage: string | null = null;
    let sawAnyTool = false;
    let sawToolSinceLastText = false;
    let toolSeq = 0;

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

    const emitTextDelta = (delta: string, isRawLine = false) => {
      const needsStepSeparator =
        currentStepChunks.length === 0 &&
        postToolSteps.length > 0 &&
        !sawToolSinceLastText;
      sawToolSinceLastText = false;
      const emittedDelta = isRawLine ? `${delta}\n` : delta;
      currentStepChunks.push(emittedDelta);
      emit({
        type: 'assistant_delta',
        sessionId: request.sessionId,
        turnId: request.turnId,
        messageId,
        delta: needsStepSeparator ? `\n\n${emittedDelta}` : emittedDelta,
        timestamp: new Date().toISOString(),
      });
    };

    const releaseActiveToolId = (toolCallId: string, toolName: string, stepIndex?: number) => {
      if (stepIndex !== undefined && activeToolIdsByIndex.get(stepIndex) === toolCallId) {
        activeToolIdsByIndex.delete(stepIndex);
      }
      const queue = activeToolIdsByName.get(toolName);
      if (queue) {
        const idx = queue.indexOf(toolCallId);
        if (idx >= 0) {
          queue.splice(idx, 1);
        }
        if (queue.length === 0) {
          activeToolIdsByName.delete(toolName);
        }
      }
    };

    const resolveToolCallId = (
      explicitId: string | undefined,
      toolName: string,
      stepIndex: number | undefined,
      isTerminal: boolean,
    ): string => {
      if (explicitId?.trim()) {
        const trimmedId = explicitId.trim();
        if (stepIndex !== undefined && !isTerminal) {
          activeToolIdsByIndex.set(stepIndex, trimmedId);
        }
        if (isTerminal) {
          releaseActiveToolId(trimmedId, toolName, stepIndex);
        }
        return trimmedId;
      }

      if (stepIndex !== undefined) {
        const existingByIndex = activeToolIdsByIndex.get(stepIndex);
        if (existingByIndex) {
          if (isTerminal) {
            releaseActiveToolId(existingByIndex, toolName, stepIndex);
          }
          return existingByIndex;
        }
      }

      if (isTerminal) {
        const queue = activeToolIdsByName.get(toolName);
        if (queue && queue.length > 0) {
          const matched = queue.shift()!;
          if (queue.length === 0) {
            activeToolIdsByName.delete(toolName);
          }
          if (stepIndex !== undefined && activeToolIdsByIndex.get(stepIndex) === matched) {
            activeToolIdsByIndex.delete(stepIndex);
          }
          return matched;
        }
      }

      toolSeq += 1;
      const generatedId = `agy-tool-${toolSeq}`;
      if (!isTerminal) {
        if (stepIndex !== undefined) {
          activeToolIdsByIndex.set(stepIndex, generatedId);
        }
        const queue = activeToolIdsByName.get(toolName) ?? [];
        queue.push(generatedId);
        activeToolIdsByName.set(toolName, queue);
      }
      return generatedId;
    };

    const deriveStepContextTokens = (rec: JsonRecord, usage: TurnUsageSummary): number | null => {
      const reportedContextTokens = rec.contextTokens ?? rec.context_tokens;
      if (typeof reportedContextTokens === 'number' && Number.isFinite(reportedContextTokens)) {
        return Math.max(0, Math.floor(reportedContextTokens));
      }
      if (usage.inputTokens > 0 || usage.cacheReadTokens > 0) {
        // Anthropic-style APIs report uncached input_tokens separately from cache_read_tokens;
        // OpenAI/Gemini APIs already include cached tokens in input_tokens.
        return usage.cacheReadTokens > usage.inputTokens
          ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens
          : usage.inputTokens + usage.cacheWriteTokens;
      }
      return null;
    };

    const recordUsage = (raw: unknown, opts: { isStep: boolean }) => {
      const rec = asRecord(raw);
      if (!rec) return;
      const usage: TurnUsageSummary = {
        inputTokens: Math.floor(asNumber(rec.input_tokens ?? rec.inputTokens)),
        outputTokens: Math.floor(asNumber(rec.output_tokens ?? rec.outputTokens)),
        cacheReadTokens: Math.floor(
          asNumber(
            rec.cache_read_tokens ??
              rec.cached_tokens ??
              rec.cacheReadTokens ??
              rec.cachedReadTokens,
          ),
        ),
        cacheWriteTokens: Math.floor(
          asNumber(
            rec.cache_write_tokens ??
              rec.cacheWriteTokens ??
              rec.cachedWriteTokens,
          ),
        ),
        estimatedCostUsd: asNumber(rec.estimated_cost_usd ?? rec.cost_usd ?? rec.cost),
      };
      if (
        usage.inputTokens === 0 &&
        usage.outputTokens === 0 &&
        usage.cacheReadTokens === 0 &&
        usage.cacheWriteTokens === 0 &&
        usage.estimatedCostUsd === 0
      ) {
        return;
      }

      const reportedContextWindow =
        rec.contextWindow ?? rec.context_window ?? rec.maxContextTokens ?? rec.max_context_tokens;
      if (
        typeof reportedContextWindow === 'number' &&
        Number.isFinite(reportedContextWindow) &&
        reportedContextWindow > 0
      ) {
        reportedContextWindowTokens = Math.floor(reportedContextWindow);
      }

      if (opts.isStep) {
        const stepContext = deriveStepContextTokens(rec, usage);
        if (stepContext !== null) {
          lastStepContextTokens = stepContext;
        }
      } else if (lastStepContextTokens === null) {
        const reportedContextTokens = rec.contextTokens ?? rec.context_tokens;
        if (typeof reportedContextTokens === 'number' && Number.isFinite(reportedContextTokens)) {
          usage.contextTokens = Math.max(0, Math.floor(reportedContextTokens));
        } else if (!sawAnyTool) {
          const singleStepContext = deriveStepContextTokens(rec, usage);
          if (singleStepContext !== null) {
            usage.contextTokens = singleStepContext;
          }
        }
      }

      if (lastStepContextTokens !== null) {
        usage.contextTokens = lastStepContextTokens;
      }
      if (reportedContextWindowTokens !== null) {
        usage.contextWindowTokens = reportedContextWindowTokens;
      }

      latestUsage = usage;
    };

    const emitUsageOnce = () => {
      if (!latestUsage || emittedUsage) {
        return;
      }
      emittedUsage = true;
      emit({
        type: 'usage_recorded',
        sessionId: request.sessionId,
        turnId: request.turnId,
        accountId: request.accountId,
        harness: this.harness,
        tier: request.tier,
        model: request.model,
        inputTokens: latestUsage.inputTokens,
        outputTokens: latestUsage.outputTokens,
        cacheReadTokens: latestUsage.cacheReadTokens,
        cacheWriteTokens: latestUsage.cacheWriteTokens,
        ...(latestUsage.contextTokens !== undefined
          ? { contextTokens: latestUsage.contextTokens }
          : {}),
        ...(latestUsage.contextWindowTokens !== undefined
          ? { contextWindowTokens: latestUsage.contextWindowTokens }
          : {}),
        estimatedCostUsd: latestUsage.estimatedCostUsd,
        timestamp: new Date().toISOString(),
      });
    };

    return {
      feedStdoutLine(rawLine: string) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
          return;
        }

        if (!trimmed.startsWith('{')) {
          emitTextDelta(rawLine, true);
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          emitTextDelta(rawLine, true);
          return;
        }

        const root = asRecord(parsed);
        if (!root) {
          return;
        }

        const convId =
          asString(root.conversation_id) ??
          asString(root.conversationId) ??
          asString(root.session_id) ??
          asString(root.sessionId);
        if (convId?.trim()) {
          externalSessionId = convId.trim();
        }

        const evName = asString(root.event) ?? asString(root.type) ?? '';

        if (evName === 'init' || evName === 'system') {
          return;
        }

        if (evName === 'step_update') {
          const step = asRecord(root.step_update);
          if (!step) return;

          const stepType = asString(step.step_type);
          const state = asString(step.state);

          if (stepType === 'agent_response') {
            const textDelta = asString(step.text_delta) ?? asString(step.textDelta);
            if (textDelta) {
              emitTextDelta(textDelta);
            }

            const thoughtDelta =
              asString(step.thinking_delta) ??
              asString(step.thinkingDelta) ??
              asString(step.thought_delta) ??
              asString(step.thinking) ??
              asString(step.thought);
            if (thoughtDelta) {
              thoughtChunks.push(thoughtDelta);
              emit({
                type: 'thought_delta',
                sessionId: request.sessionId,
                turnId: request.turnId,
                delta: thoughtDelta,
                timestamp: new Date().toISOString(),
              });
            }

            const normalizedState = state?.toUpperCase() ?? '';
            if (normalizedState === 'DONE' || normalizedState === 'COMPLETED') {
              commitCurrentStep();
            }

            if (step.usage) {
              recordUsage(step.usage, { isStep: true });
            }
            return;
          }

          if (stepType === 'tool') {
            const toolName = asString(step.tool_name) ?? 'tool';
            const toolInfo = asRecord(step.tool_info);
            const toolInfoErrorRec = asRecord(toolInfo?.error);
            const stepErrorRec = asRecord(step.error);
            const extractedError =
              asString(toolInfo?.error) ??
              asString(toolInfoErrorRec?.message) ??
              asString(toolInfo?.error_message) ??
              asString(step.error_message) ??
              asString(stepErrorRec?.message) ??
              asString(step.error);

            const normalizedState = state?.toUpperCase() ?? '';
            const isCanceled =
              normalizedState === 'CANCELED' || normalizedState === 'CANCELLED';
            const isFailed =
              normalizedState === 'FAILED' ||
              normalizedState === 'ERROR' ||
              normalizedState === 'INVALID' ||
              isCanceled ||
              Boolean(extractedError);
            const isCompleted =
              !isFailed &&
              (normalizedState === 'DONE' || normalizedState === 'COMPLETED');
            const isTerminal = isCompleted || isFailed;

            const rawExplicitId =
              asString(step.step_id) ??
              asString(step.id) ??
              asString(step.tool_call_id) ??
              asString(step.call_id) ??
              asString(toolInfo?.tool_call_id) ??
              asString(toolInfo?.call_id);
            const stepIndex =
              typeof step.step_index === 'number' && Number.isInteger(step.step_index)
                ? step.step_index
                : typeof root.step_index === 'number' && Number.isInteger(root.step_index)
                  ? root.step_index
                  : undefined;

            const toolCallId = resolveToolCallId(
              rawExplicitId,
              toolName,
              stepIndex,
              isTerminal,
            );
            const input =
              toolInfo?.parameters ??
              toolInfo?.arguments ??
              toolInfo?.args ??
              toolInfo?.input;

            if (!startedToolCalls.has(toolCallId)) {
              onToolBoundary();
              startedToolCalls.add(toolCallId);
              emit({
                type: 'tool_call',
                sessionId: request.sessionId,
                turnId: request.turnId,
                toolCallId,
                toolName,
                input,
                timestamp: new Date().toISOString(),
              });
            }

            if (isTerminal) {
              emit({
                type: 'tool_result',
                sessionId: request.sessionId,
                turnId: request.turnId,
                toolCallId,
                toolName,
                status: isFailed ? 'failed' : 'completed',
                output: toolInfo?.output,
                error: isFailed
                  ? extractedError ??
                    (isCanceled ? 'Tool execution canceled' : 'Agy tool execution failed')
                  : null,
                timestamp: new Date().toISOString(),
              });
            }
            return;
          }
          return;
        }

        // Flat JSONL format support
        if (evName === 'assistant_delta' || evName === 'text_delta') {
          const delta = asString(root.delta) ?? asString(root.content);
          if (delta) {
            emitTextDelta(delta);
          }
          return;
        }

        if (evName === 'thought_delta' || evName === 'thought' || evName === 'thinking') {
          const delta = asString(root.delta) ?? asString(root.content);
          if (delta) {
            thoughtChunks.push(delta);
            emit({
              type: 'thought_delta',
              sessionId: request.sessionId,
              turnId: request.turnId,
              delta,
              timestamp: new Date().toISOString(),
            });
          }
          return;
        }

        if (evName === 'tool_call') {
          onToolBoundary();
          toolSeq += 1;
          const toolCallId = asString(root.toolCallId) ?? asString(root.id) ?? `agy-tool-${toolSeq}`;
          const toolName = asString(root.toolName) ?? asString(root.name) ?? 'tool';
          startedToolCalls.add(toolCallId);
          emit({
            type: 'tool_call',
            sessionId: request.sessionId,
            turnId: request.turnId,
            toolCallId,
            toolName,
            input: root.input ?? root.args,
            timestamp: new Date().toISOString(),
          });
          return;
        }

        if (evName === 'tool_result') {
          toolSeq += 1;
          const toolCallId = asString(root.toolCallId) ?? asString(root.id) ?? `agy-tool-${toolSeq}`;
          const toolName = asString(root.toolName) ?? asString(root.name) ?? 'tool';
          const failed = root.status === 'failed' || Boolean(root.error);
          emit({
            type: 'tool_result',
            sessionId: request.sessionId,
            turnId: request.turnId,
            toolCallId,
            toolName,
            status: failed ? 'failed' : 'completed',
            output: root.output ?? root.result,
            error: failed ? asString(root.error) ?? 'Tool execution failed' : null,
            timestamp: new Date().toISOString(),
          });
          return;
        }

        if (evName === 'result' || evName === 'usage' || evName === 'done') {
          const nestedResult = asRecord(root.result);
          const payload = nestedResult ?? root;

          const usageCandidate = payload.usage ?? root.usage;
          if (usageCandidate) {
            recordUsage(usageCandidate, { isStep: false });
            emitUsageOnce();
          }
          commitCurrentStep();
          const finalContent =
            asString(payload.response) ??
            asString(root.result) ??
            asString(payload.content);
          if (finalContent && completedSteps.length === 0) {
            emitTextDelta(finalContent);
            commitCurrentStep();
          }
          const resultStatus =
            asString(payload.status)?.toLowerCase() ??
            asString(root.status)?.toLowerCase();
          if (
            payload.is_error === true ||
            root.is_error === true ||
            resultStatus === 'error' ||
            resultStatus === 'failed' ||
            Boolean(payload.error)
          ) {
            const errRec = asRecord(payload.error);
            errorMessage =
              asString(errRec?.message) ??
              asString(payload.error) ??
              asString(payload.error_message) ??
              asString(payload.message) ??
              errorMessage ??
              'Agy CLI error';
          } else if (
            Array.isArray(payload.denied_actions) &&
            payload.denied_actions.length > 0 &&
            !finalContent &&
            completedSteps.length === 0 &&
            !errorMessage
          ) {
            const deniedLabels = payload.denied_actions
              .map((entry) => {
                const rec = asRecord(entry);
                return asString(rec?.display_name) ?? asString(rec?.action);
              })
              .filter((v): v is string => Boolean(v && v.trim()));
            const detail = deniedLabels.length > 0 ? deniedLabels.join(', ') : 'tool permission';
            errorMessage = `Agy denied permission for ${detail} in headless mode`;
          }
          return;
        }

        if (evName === 'error') {
          const errRec = asRecord(root.error);
          errorMessage =
            asString(errRec?.message) ??
            asString(root.message) ??
            asString(root.error) ??
            'Agy CLI error';
        }
      },

      finalize(): HarnessParseSummary {
        emitUsageOnce();
        commitCurrentStep();
        const finalText = sawAnyTool
          ? postToolSteps.join('\n\n') || completedSteps[completedSteps.length - 1] || ''
          : completedSteps.join('\n\n');
        return {
          finalText,
          thought: thoughtChunks.join('').trim() || null,
          externalSessionId,
          usage: latestUsage,
          errorMessage,
          emittedUsage,
        };
      },
    };
  }

  async executeTurn(ctx: HarnessCustomExecuteContext): Promise<HarnessCustomExecuteResult> {
    const transport = (
      ctx.request.env?.AGENTMESH_AGY_TRANSPORT ??
      ctx.baseEnv.AGENTMESH_AGY_TRANSPORT ??
      process.env.AGENTMESH_AGY_TRANSPORT
    )
      ?.trim()
      .toLowerCase();

    if (transport !== 'stream-json') {
      const prefixLen = Math.max(0, ctx.invocation.args.length - ctx.rawInvocation.args.length);
      const acpArgs = [
        ...ctx.invocation.args.slice(0, prefixLen),
        'acp',
        ...(isAutopilotMode(ctx.request.mode) ? ['--dangerously-skip-permissions'] : []),
      ];
      try {
        return await executeAgyAcpTurn({
          command: ctx.invocation.command,
          args: acpArgs,
          cwd: ctx.invocation.cwd,
          env: ctx.invocation.env,
          prompt: ctx.prompt,
          request: ctx.request,
          emit: ctx.emit,
          messageId: ctx.messageId,
          signal: ctx.signal,
          killGraceMs: ctx.killGraceMs,
          // Native ACP MCP delivery: pre-bridge specs (headers included) go
          // over the JSON-RPC stdin pipe; nothing is staged in the worktree.
          mcpServers: ctx.mcpConfig?.nativeServers,
          allowedPlanModeMcpServers: getPlanModeAllowedMcpServers(ctx.mcpConfig),
          createMcpHeaderFile: ctx.mcpConfig?.createHeaderFile,
          onWarning: ctx.onWarning,
          platform: ctx.platform,
        });
      } catch (err) {
        if (!(err instanceof AcpNotSupportedError) || ctx.signal.aborted) {
          throw err;
        }
        // Fall through to legacy `agy -p --output-format stream-json` for older binaries
        ctx.onWarning?.(
          'agy acp is unavailable on this agy binary; falling back to the legacy stream-json transport with a lazily staged .agents/plugins MCP plugin',
        );
      }
    }

    return this.executeStreamJsonTurnWithPluginFallback(ctx);
  }

  /**
   * Runs the legacy `agy -p --output-format stream-json` transport, lazily
   * staging the `.agents/plugins/am/` MCP plugin only when MCP servers are
   * configured, and always removing it (files + header files + empty dirs)
   * once the turn exits.
   */
  private async executeStreamJsonTurnWithPluginFallback(
    ctx: HarnessCustomExecuteContext,
  ): Promise<HarnessCustomExecuteResult> {
    const fallback = ctx.mcpConfig?.stageAgyPluginFallback
      ? await ctx.mcpConfig.stageAgyPluginFallback()
      : null;
    if (!fallback) {
      return this.executeStreamJsonTurn(ctx, ctx.invocation);
    }
    try {
      return await this.executeStreamJsonTurn(ctx, {
        ...ctx.invocation,
        env: {
          ...ctx.invocation.env,
          AGENTMESH_MCP_CONFIG_PATH: fallback.configPath,
        },
      });
    } finally {
      await fallback.cleanup().catch(() => undefined);
    }
  }

  private async executeStreamJsonTurn(
    ctx: HarnessCustomExecuteContext,
    invocation: HarnessInvocation = ctx.invocation,
  ): Promise<HarnessCustomExecuteResult> {
    const parser = this.createOutputParser({
      request: ctx.request,
      emit: ctx.emit,
      messageId: ctx.messageId,
    });

    let stdoutBuffer = '';
    let stderrBuffer = '';
    let capturedStdout = '';
    let capturedStderr = '';
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let spawnError: Error | null = null;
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
        killPromise = killProcessTree(child, { graceMs: ctx.killGraceMs }).catch(
          () => undefined,
        );
      }
    };

    if (ctx.signal.aborted) {
      onAbort();
    } else {
      ctx.signal.addEventListener('abort', onAbort, { once: true });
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

    ctx.signal.removeEventListener('abort', onAbort);
    if (killPromise) {
      await killPromise;
    }

    flushStdoutLines(true);
    flushStderrLines(true);

    return {
      summary: parser.finalize(exitCode, exitSignal),
      exitCode,
      exitSignal,
      spawnError,
      stdout: capturedStdout,
      stderr: capturedStderr,
    };
  }
}
