import fs from 'node:fs/promises';
import path from 'node:path';
import type { TurnUsageSummary } from '@agentmesh/shared';
import {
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

function parseUsageRecord(raw: unknown, costUsd?: number): TurnUsageSummary | null {
  const rec = asRecord(raw);
  if (!rec) {
    return null;
  }
  const inputTokens = Math.floor(asNumber(rec.input_tokens ?? rec.inputTokens));
  const outputTokens = Math.floor(asNumber(rec.output_tokens ?? rec.outputTokens));
  const cacheReadTokens = Math.floor(
    asNumber(rec.cache_read_input_tokens ?? rec.cache_read_tokens ?? rec.cacheReadTokens),
  );
  const cacheWriteTokens = Math.floor(
    asNumber(rec.cache_creation_input_tokens ?? rec.cache_write_tokens ?? rec.cacheWriteTokens),
  );
  const estimatedCostUsd =
    costUsd !== undefined
      ? Math.max(0, costUsd)
      : asNumber(rec.total_cost_usd ?? rec.cost_usd ?? rec.estimatedCostUsd);

  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    estimatedCostUsd === 0
  ) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    estimatedCostUsd,
  };
}

/**
 * Claude Code CLI harness adapter (`claude -p --output-format stream-json --verbose`).
 * Also supports custom `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`/`ANTHROPIC_API_KEY`
 * to target on-prem `spence-ai` / `aip` proxy (e.g. Qwen) or OpenRouter.
 */
export class ClaudeHarnessAdapter implements CliHarnessAdapter {
  readonly harness = 'claude' as const;
  readonly defaultBinary = 'claude';

  async buildInvocation(ctx: HarnessInvocationContext): Promise<HarnessInvocation> {
    const { request, prompt, stateRoot, baseEnv, binaryOverride } = ctx;
    const command = binaryOverride ?? request.env?.CLAUDE_BIN ?? this.defaultBinary;

    const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose'];

    if (request.externalSessionId?.trim()) {
      args.push('--resume', request.externalSessionId.trim());
    }

    if (request.model.trim()) {
      args.push('--model', request.model.trim());
    }

    if (request.mode === 'autopilot') {
      args.push('--dangerously-skip-permissions');
    } else if (request.mode === 'grill_me') {
      args.push('--permission-mode', 'plan');
    } else {
      args.push('--permission-mode', 'default');
    }

    if (prompt.startsWith('-')) {
      args.push('--', prompt);
    } else {
      args.push(prompt);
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
      env.ANTHROPIC_BASE_URL = request.baseUrl.trim();
    }

    // Support generic API_KEY / OPENROUTER_API_KEY passthrough when Anthropic auth vars aren't explicitly set
    const fallbackApiKey =
      request.env?.ANTHROPIC_AUTH_TOKEN?.trim() ||
      request.env?.ANTHROPIC_API_KEY?.trim() ||
      request.env?.OPENROUTER_API_KEY?.trim() ||
      request.env?.API_KEY?.trim();

    if (fallbackApiKey && !env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY) {
      env.ANTHROPIC_AUTH_TOKEN = fallbackApiKey;
      env.ANTHROPIC_API_KEY = fallbackApiKey;
    }

    if (request.cliProfile?.trim() && !request.env?.CLAUDE_CONFIG_DIR) {
      const profileDir = path.join(
        stateRoot,
        'claude',
        sanitizeProfileSegment(request.cliProfile),
      );
      await fs.mkdir(profileDir, { recursive: true });
      env.CLAUDE_CONFIG_DIR = profileDir;
    }

    return {
      command,
      args,
      env,
      cwd: request.worktreePath,
    };
  }

  createOutputParser(ctx: HarnessParserContext): HarnessOutputParser {
    const { request, emit, messageId } = ctx;
    const textChunks: string[] = [];
    const thoughtChunks: string[] = [];
    const toolNamesById = new Map<string, string>();

    let externalSessionId: string | null = request.externalSessionId ?? null;
    let latestUsage: TurnUsageSummary | undefined;
    let emittedUsage = false;
    let resultText: string | undefined;
    let errorMessage: string | null = null;
    let sawStreamDeltas = false;
    let toolSeq = 0;

    const emitUsageOnce = (usage: TurnUsageSummary, durationMs?: number) => {
      latestUsage = usage;
      if (emittedUsage) {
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
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        estimatedCostUsd: usage.estimatedCostUsd,
        ...(durationMs !== undefined ? { durationMs } : {}),
        timestamp: new Date().toISOString(),
      });
    };

    const handleToolUseBlock = (block: JsonRecord) => {
      toolSeq += 1;
      const toolCallId =
        asString(block.id) ?? asString(block.tool_use_id) ?? `claude-tool-${toolSeq}`;
      const toolName = asString(block.name) ?? asString(block.tool_name) ?? 'tool';
      toolNamesById.set(toolCallId, toolName);
      emit({
        type: 'tool_call',
        sessionId: request.sessionId,
        turnId: request.turnId,
        toolCallId,
        toolName,
        input: block.input ?? block.arguments,
        timestamp: new Date().toISOString(),
      });
    };

    const handleToolResultBlock = (block: JsonRecord) => {
      toolSeq += 1;
      const toolCallId =
        asString(block.tool_use_id) ?? asString(block.id) ?? `claude-tool-${toolSeq}`;
      const toolName =
        asString(block.name) ??
        asString(block.tool_name) ??
        toolNamesById.get(toolCallId) ??
        'tool';
      const isError = block.is_error === true || block.status === 'failed';
      const output = block.content ?? block.output ?? block.result;
      const errorText = isError
        ? typeof output === 'string'
          ? output
          : JSON.stringify(output ?? 'Tool execution failed')
        : null;
      emit({
        type: 'tool_result',
        sessionId: request.sessionId,
        turnId: request.turnId,
        toolCallId,
        toolName,
        status: isError ? 'failed' : 'completed',
        output,
        error: errorText,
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
          textChunks.push(rawLine);
          emit({
            type: 'assistant_delta',
            sessionId: request.sessionId,
            turnId: request.turnId,
            messageId,
            delta: `${rawLine}\n`,
            timestamp: new Date().toISOString(),
          });
          return;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          textChunks.push(rawLine);
          emit({
            type: 'assistant_delta',
            sessionId: request.sessionId,
            turnId: request.turnId,
            messageId,
            delta: `${rawLine}\n`,
            timestamp: new Date().toISOString(),
          });
          return;
        }

        const root = asRecord(parsed);
        if (!root) {
          return;
        }

        const sid = asString(root.session_id) ?? asString(root.sessionId);
        if (sid?.trim()) {
          externalSessionId = sid.trim();
        }

        const type = asString(root.type);
        if (!type) {
          return;
        }

        if (type === 'system') {
          return;
        }

        if (type === 'stream_event') {
          const ev = asRecord(root.event);
          if (ev && asString(ev.type) === 'content_block_delta') {
            const delta = asRecord(ev.delta);
            const deltaType = delta ? asString(delta.type) : undefined;
            if (delta && deltaType === 'text_delta') {
              const text = asString(delta.text);
              if (text) {
                sawStreamDeltas = true;
                textChunks.push(text);
                emit({
                  type: 'assistant_delta',
                  sessionId: request.sessionId,
                  turnId: request.turnId,
                  messageId,
                  delta: text,
                  timestamp: new Date().toISOString(),
                });
              }
            } else if (delta && deltaType === 'thinking_delta') {
              const thinking = asString(delta.thinking);
              if (thinking) {
                thoughtChunks.push(thinking);
                emit({
                  type: 'thought_delta',
                  sessionId: request.sessionId,
                  turnId: request.turnId,
                  delta: thinking,
                  timestamp: new Date().toISOString(),
                });
              }
            }
          }
          return;
        }

        if (type === 'assistant') {
          const message = asRecord(root.message) ?? root;
          const content = message.content;

          if (Array.isArray(content)) {
            for (const item of content) {
              const block = asRecord(item);
              if (!block) continue;
              const blockType = asString(block.type);
              if (blockType === 'text') {
                const text = asString(block.text);
                if (text && !sawStreamDeltas) {
                  textChunks.push(text);
                  emit({
                    type: 'assistant_delta',
                    sessionId: request.sessionId,
                    turnId: request.turnId,
                    messageId,
                    delta: text,
                    timestamp: new Date().toISOString(),
                  });
                }
              } else if (blockType === 'thinking') {
                const thinking = asString(block.thinking) ?? asString(block.text);
                if (thinking) {
                  thoughtChunks.push(thinking);
                  emit({
                    type: 'thought_delta',
                    sessionId: request.sessionId,
                    turnId: request.turnId,
                    delta: thinking,
                    timestamp: new Date().toISOString(),
                  });
                }
              } else if (blockType === 'tool_use') {
                handleToolUseBlock(block);
              }
            }
          } else if (typeof content === 'string' && content && !sawStreamDeltas) {
            textChunks.push(content);
            emit({
              type: 'assistant_delta',
              sessionId: request.sessionId,
              turnId: request.turnId,
              messageId,
              delta: content,
              timestamp: new Date().toISOString(),
            });
          }

          const usage = parseUsageRecord(message.usage ?? root.usage);
          if (usage) {
            latestUsage = usage;
          }
          return;
        }

        if (type === 'user') {
          const message = asRecord(root.message) ?? root;
          if (Array.isArray(message.content)) {
            for (const item of message.content) {
              const block = asRecord(item);
              if (block && asString(block.type) === 'tool_result') {
                handleToolResultBlock(block);
              }
            }
          }
          return;
        }

        if (type === 'tool_use') {
          handleToolUseBlock(root);
          return;
        }

        if (type === 'tool_result') {
          handleToolResultBlock(root);
          return;
        }

        if (type === 'result') {
          const costRaw =
            typeof root.total_cost_usd === 'number'
              ? root.total_cost_usd
              : typeof root.cost_usd === 'number'
                ? root.cost_usd
                : undefined;
          const durationMs =
            typeof root.duration_ms === 'number' && root.duration_ms >= 0
              ? Math.floor(root.duration_ms)
              : undefined;
          const usage = parseUsageRecord(root.usage, costRaw);
          if (usage) {
            emitUsageOnce(usage, durationMs);
          }

          const resStr = asString(root.result);
          if (root.is_error === true || asString(root.subtype) === 'error') {
            errorMessage = resStr ?? asString(root.error) ?? 'Claude CLI reported an error';
          } else if (resStr && resStr.trim().length > 0) {
            resultText = resStr;
            if (textChunks.length === 0) {
              textChunks.push(resStr);
              emit({
                type: 'assistant_delta',
                sessionId: request.sessionId,
                turnId: request.turnId,
                messageId,
                delta: resStr,
                timestamp: new Date().toISOString(),
              });
            }
          }
          return;
        }

        if (type === 'error') {
          const errObj = asRecord(root.error);
          errorMessage =
            asString(errObj?.message) ??
            asString(root.message) ??
            asString(root.error) ??
            'Claude CLI stream error';
        }
      },

      finalize(): HarnessParseSummary {
        const combinedText = textChunks.join('').trim();
        const finalText = combinedText || resultText?.trim() || '';
        const thought = thoughtChunks.join('').trim() || null;

        if (latestUsage && !emittedUsage) {
          emitUsageOnce(latestUsage);
        }

        return {
          finalText,
          thought,
          externalSessionId,
          usage: latestUsage,
          errorMessage,
          emittedUsage,
        };
      },
    };
  }
}
