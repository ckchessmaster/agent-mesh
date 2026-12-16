import fs from 'node:fs/promises';
import path from 'node:path';
import { codexReasoningEffort, isAutopilotMode, type TurnUsageSummary } from '@agentmesh/shared';
import { isImageFilePath } from './attachments.js';
import { resolveVaultAuthDir } from './auth-bundle.js';
import {
  STDIN_PROMPT_THRESHOLD_CHARS,
  sanitizeProfileSegment,
  type CliHarnessAdapter,
  type HarnessInvocation,
  type HarnessInvocationContext,
  type HarnessOutputParser,
  type HarnessParseSummary,
  type HarnessParserContext,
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

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function extractItemText(item: JsonRecord): string {
  const direct = asString(item.text);
  if (direct) {
    return direct;
  }
  if (Array.isArray(item.content)) {
    const parts: string[] = [];
    for (const part of item.content) {
      const rec = asRecord(part);
      const t = rec ? asString(rec.text) : undefined;
      if (t) {
        parts.push(t);
      }
    }
    return parts.join('');
  }
  return '';
}

/**
 * OpenAI Codex CLI harness adapter (`codex exec --json` / `codex exec [OPTIONS] resume <id>`).
 * Also supports custom `OPENAI_BASE_URL` + `OPENAI_API_KEY` for on-prem `spence-ai` / `aip`
 * or OpenRouter endpoints.
 */
export class CodexHarnessAdapter implements CliHarnessAdapter {
  readonly harness = 'codex' as const;
  readonly defaultBinary = 'codex';

  async buildInvocation(ctx: HarnessInvocationContext): Promise<HarnessInvocation> {
    const { request, prompt, stagedAttachments, stateRoot, baseEnv, binaryOverride, mcpConfig } =
      ctx;
    const command = binaryOverride ?? request.env?.CODEX_BIN ?? this.defaultBinary;

    const args: string[] = ['exec', '--json'];

    const httpTimeoutMs =
      typeof request.httpTimeoutMs === 'number' &&
      Number.isFinite(request.httpTimeoutMs) &&
      request.httpTimeoutMs > 0
        ? Math.floor(request.httpTimeoutMs)
        : null;
    if (httpTimeoutMs !== null) {
      args.push('-c', `model_providers.openai.stream_idle_timeout_ms=${httpTimeoutMs}`);
    }

    if (request.model.trim()) {
      args.push('-m', request.model.trim());
    }

    // Codex expresses reasoning effort as a config override; `off` -> `none`
    // and `max` collapses to `xhigh` (Codex has no `max` value).
    const reasoningEffort = codexReasoningEffort(request.thinkingLevel);
    if (reasoningEffort) {
      args.push('-c', `model_reasoning_effort=${reasoningEffort}`);
    }

    // Containerized K8s runners (cri-containerd.apparmor.d) block bwrap mount namespaces
    // ("Failed to make / slave: Permission denied") and --sandbox read-only cuts off network
    // access needed for Homelab K8s diagnostics. Plan-mode read-only behavior is enforced by
    // AgentMesh's Plan prompt + isolated git worktree; CODEX_BYPASS_SANDBOX=false opts back in.
    const bypassSandbox =
      (request.env?.CODEX_BYPASS_SANDBOX ?? baseEnv.CODEX_BYPASS_SANDBOX) !== 'false';
    if (bypassSandbox) {
      args.push('--dangerously-bypass-approvals-and-sandbox');
    } else if (isAutopilotMode(request.mode)) {
      args.push('--sandbox', 'workspace-write');
    } else {
      args.push('--sandbox', 'read-only');
    }

    if (mcpConfig && mcpConfig.codexConfigArgs.length > 0) {
      args.push(...mcpConfig.codexConfigArgs);
    }

    const imageAttachments = stagedAttachments.filter(isImageFilePath);

    const useStdin = prompt.length > STDIN_PROMPT_THRESHOLD_CHARS;
    const promptArg = useStdin ? '-' : prompt;

    if (request.externalSessionId?.trim()) {
      const sessionId = request.externalSessionId.trim();
      if (imageAttachments.length > 0) {
        args.push('resume');
        for (const attachmentPath of imageAttachments) {
          args.push('-i', attachmentPath);
        }
        args.push('--', sessionId, promptArg);
      } else {
        args.push('resume', sessionId);
        if (!useStdin && promptArg.startsWith('-')) {
          args.push('--', promptArg);
        } else {
          args.push(promptArg);
        }
      }
    } else {
      for (const attachmentPath of imageAttachments) {
        args.push('-i', attachmentPath);
      }

      if (imageAttachments.length > 0 || (!useStdin && promptArg.startsWith('-'))) {
        args.push('--', promptArg);
      } else {
        args.push(promptArg);
      }
    }

    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...(request.env ?? {}),
      AGENTMESH_SESSION_ID: request.sessionId,
      AGENTMESH_TURN_ID: request.turnId,
      AGENTMESH_ACCOUNT_ID: request.accountId,
      AGENTMESH_HARNESS: this.harness,
    };

    if (request.baseUrl?.trim()) {
      env.OPENAI_BASE_URL = request.baseUrl.trim();
    }

    if (!env.OPENAI_API_KEY) {
      const fallbackKey =
        request.env?.OPENROUTER_API_KEY?.trim() || request.env?.API_KEY?.trim();
      if (fallbackKey) {
        env.OPENAI_API_KEY = fallbackKey;
      }
    }

    if (httpTimeoutMs !== null && !env.OPENAI_TIMEOUT) {
      env.OPENAI_TIMEOUT = String(httpTimeoutMs);
    }

    if (!request.env?.CODEX_HOME) {
      const authSyncEnabled =
        (baseEnv.AGENTMESH_AUTH_SYNC ?? process.env.AGENTMESH_AUTH_SYNC) !== 'false';
      const vaultDir = authSyncEnabled
        ? await resolveVaultAuthDir(stateRoot, 'harness', 'codex', request.cliProfile)
        : null;
      if (vaultDir) {
        env.CODEX_HOME = vaultDir;
      } else if (request.cliProfile?.trim()) {
        const profileDir = path.join(
          stateRoot,
          'codex',
          sanitizeProfileSegment(request.cliProfile),
        );
        await fs.mkdir(profileDir, { recursive: true });
        env.CODEX_HOME = profileDir;
      }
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
    const harness = this.harness;
    let currentRawChunks: string[] = [];
    const completedSteps: string[] = [];
    let postToolSteps: string[] = [];
    const thoughtChunks: string[] = [];
    const startedToolCalls = new Set<string>();

    let externalSessionId: string | null = request.externalSessionId ?? null;
    let latestUsage: TurnUsageSummary | undefined;
    let emittedUsage = false;
    let errorMessage: string | null = null;
    let sawAnyTool = false;
    let sawToolSinceLastText = false;
    let toolSeq = 0;

    const commitRawChunks = () => {
      if (currentRawChunks.length > 0) {
        const text = currentRawChunks.join('').trim();
        if (text) {
          completedSteps.push(text);
          postToolSteps.push(text);
        }
        currentRawChunks = [];
      }
    };

    const onToolBoundary = () => {
      commitRawChunks();
      sawAnyTool = true;
      sawToolSinceLastText = true;
      postToolSteps = [];
    };

    const emitRawLine = (rawLine: string) => {
      const needsStepSeparator =
        currentRawChunks.length === 0 &&
        postToolSteps.length > 0 &&
        !sawToolSinceLastText;
      sawToolSinceLastText = false;
      const chunk = `${rawLine}\n`;
      currentRawChunks.push(chunk);
      emit({
        type: 'assistant_delta',
        sessionId: request.sessionId,
        turnId: request.turnId,
        messageId,
        delta: needsStepSeparator ? `\n\n${chunk}` : chunk,
        timestamp: new Date().toISOString(),
      });
    };

    const recordMessageStep = (text: string) => {
      commitRawChunks();
      const trimmed = text.trim();
      if (!trimmed) {
        return;
      }
      const needsStepSeparator = postToolSteps.length > 0 && !sawToolSinceLastText;
      sawToolSinceLastText = false;
      completedSteps.push(trimmed);
      postToolSteps.push(trimmed);
      emit({
        type: 'assistant_delta',
        sessionId: request.sessionId,
        turnId: request.turnId,
        messageId,
        delta: needsStepSeparator ? `\n\n${text}` : text,
        timestamp: new Date().toISOString(),
      });
    };

    const emitToolStartIfNeeded = (
      toolCallId: string,
      toolName: string,
      input: unknown,
    ) => {
      if (startedToolCalls.has(toolCallId)) {
        return;
      }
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
    };

    const handleItemEvent = (eventType: string, item: JsonRecord) => {
      const itemType = asString(item.type) ?? '';
      const isCompleted = eventType === 'item.completed';

      if (itemType === 'agent_message' || itemType === 'message') {
        const text = extractItemText(item);
        if (text && isCompleted) {
          recordMessageStep(text);
        }
        return;
      }

      if (itemType === 'reasoning') {
        const text = extractItemText(item);
        if (text && isCompleted) {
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

      if (itemType === 'command_execution') {
        toolSeq += 1;
        const toolCallId = asString(item.id) ?? `codex-cmd-${toolSeq}`;
        const command = asString(item.command) ?? '';
        emitToolStartIfNeeded(toolCallId, 'command_execution', { command });

        if (isCompleted) {
          const exitCode =
            typeof item.exit_code === 'number' ? item.exit_code : undefined;
          const failed =
            item.status === 'failed' || (exitCode !== undefined && exitCode !== 0);
          const output = asString(item.aggregated_output) ?? item.output;
          emit({
            type: 'tool_result',
            sessionId: request.sessionId,
            turnId: request.turnId,
            toolCallId,
            toolName: 'command_execution',
            status: failed ? 'failed' : 'completed',
            output,
            error: failed ? `Command exited with code ${exitCode ?? 1}` : null,
            timestamp: new Date().toISOString(),
          });
        }
        return;
      }

      if (
        itemType === 'file_change' ||
        itemType === 'mcp_tool_call' ||
        itemType === 'web_search' ||
        itemType === 'tool_call'
      ) {
        toolSeq += 1;
        const toolCallId = asString(item.id) ?? `codex-item-${toolSeq}`;
        const toolName =
          asString(item.tool) ?? asString(item.name) ?? itemType;
        emitToolStartIfNeeded(
          toolCallId,
          toolName,
          item.arguments ?? item.changes ?? item.query ?? item.input,
        );

        if (isCompleted) {
          const failed = item.status === 'failed' || Boolean(item.error);
          emit({
            type: 'tool_result',
            sessionId: request.sessionId,
            turnId: request.turnId,
            toolCallId,
            toolName,
            status: failed ? 'failed' : 'completed',
            output: item.result ?? item.changes ?? item.output,
            error: failed
              ? asString(asRecord(item.error)?.message) ??
                asString(item.error) ??
                'Tool failed'
              : null,
            timestamp: new Date().toISOString(),
          });
        }
      }
    };

    return {
      feedStdoutLine(rawLine: string) {
        const trimmed = rawLine.trim();
        if (!trimmed) {
          return;
        }

        if (!trimmed.startsWith('{')) {
          emitRawLine(rawLine);
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          emitRawLine(rawLine);
          return;
        }

        const root = asRecord(parsed);
        if (!root) {
          return;
        }

        const type = asString(root.type);
        if (!type) {
          return;
        }

        if (type === 'thread.started') {
          const threadId = asString(root.thread_id) ?? asString(root.threadId);
          if (threadId?.trim()) {
            externalSessionId = threadId.trim();
          }
          return;
        }

        if (
          type === 'item.started' ||
          type === 'item.updated' ||
          type === 'item.completed'
        ) {
          const item = asRecord(root.item);
          if (item) {
            handleItemEvent(type, item);
          }
          return;
        }

        if (type === 'turn.completed') {
          const usageRec = asRecord(root.usage);
          if (usageRec) {
            const usage: TurnUsageSummary = {
              inputTokens: Math.floor(asNumber(usageRec.input_tokens ?? usageRec.inputTokens)),
              outputTokens: Math.floor(asNumber(usageRec.output_tokens ?? usageRec.outputTokens)),
              cacheReadTokens: Math.floor(
                asNumber(usageRec.cached_input_tokens ?? usageRec.cache_read_tokens),
              ),
              cacheWriteTokens: 0,
              estimatedCostUsd: asNumber(usageRec.estimated_cost_usd ?? usageRec.cost_usd),
            };

            // Context-window fill: prefer harness-reported values, otherwise derive
            // from input_tokens on single-step turns only. OpenAI Responses API
            // input_tokens already includes cached_input_tokens, so never add
            // cacheReadTokens. For multi-step tool turns without an explicit
            // context_tokens field, leave contextTokens undefined rather than
            // reporting cumulative turn totals.
            const reportedContextTokens = usageRec.contextTokens ?? usageRec.context_tokens;
            if (typeof reportedContextTokens === 'number' && Number.isFinite(reportedContextTokens)) {
              usage.contextTokens = Math.max(0, Math.floor(reportedContextTokens));
            } else if (!sawAnyTool && usage.inputTokens > 0) {
              usage.contextTokens = usage.inputTokens;
            }
            const reportedContextWindow =
              usageRec.contextWindow ??
              usageRec.context_window ??
              usageRec.maxContextTokens ??
              usageRec.max_context_tokens;
            if (
              typeof reportedContextWindow === 'number' &&
              Number.isFinite(reportedContextWindow) &&
              reportedContextWindow > 0
            ) {
              usage.contextWindowTokens = Math.floor(reportedContextWindow);
            }

            latestUsage = usage;
            emittedUsage = true;
            emit({
              type: 'usage_recorded',
              sessionId: request.sessionId,
              turnId: request.turnId,
              accountId: request.accountId,
              harness,
              tier: request.tier,
              model: request.model,
              inputTokens: usage.inputTokens,
              outputTokens: usage.outputTokens,
              cacheReadTokens: usage.cacheReadTokens,
              cacheWriteTokens: usage.cacheWriteTokens,
              ...(usage.contextTokens !== undefined ? { contextTokens: usage.contextTokens } : {}),
              ...(usage.contextWindowTokens !== undefined
                ? { contextWindowTokens: usage.contextWindowTokens }
                : {}),
              estimatedCostUsd: usage.estimatedCostUsd,
              timestamp: new Date().toISOString(),
            });
          }
          return;
        }

        if (type === 'turn.failed' || type === 'error') {
          const errRec = asRecord(root.error);
          errorMessage =
            asString(errRec?.message) ??
            asString(root.message) ??
            asString(root.error) ??
            'Codex CLI turn failed';
        }
      },

      finalize(): HarnessParseSummary {
        commitRawChunks();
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
}
