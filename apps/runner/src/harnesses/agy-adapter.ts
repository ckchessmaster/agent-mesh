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

    if (request.mode === 'autopilot') {
      args.push('--mode', 'auto', '--dangerously-skip-permissions');
    } else if (request.mode === 'grill_me') {
      args.push('--mode', 'plan');
    } else {
      args.push('--mode', 'accept-edits');
    }

    args.push('--output-format', 'stream-json', '-p', prompt);

    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      ...(request.env ?? {}),
      AGENTMESH_SESSION_ID: request.sessionId,
      AGENTMESH_TURN_ID: request.turnId,
      AGENTMESH_ACCOUNT_ID: request.accountId,
      AGENTMESH_HARNESS: this.harness,
    };

    if (request.cliProfile?.trim()) {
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

    const oauthToken =
      request.env?.ANTIGRAVITY_OAUTH_TOKEN?.trim() ||
      baseEnv.ANTIGRAVITY_OAUTH_TOKEN?.trim();
    if (oauthToken) {
      env.ANTIGRAVITY_OAUTH_TOKEN = oauthToken;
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
    const startedToolCalls = new Set<string>();

    let externalSessionId: string | null = request.externalSessionId ?? null;
    let latestUsage: TurnUsageSummary | undefined;
    let emittedUsage = false;
    let errorMessage: string | null = null;
    let toolSeq = 0;

    const recordUsage = (raw: unknown) => {
      const rec = asRecord(raw);
      if (!rec) return;
      const usage: TurnUsageSummary = {
        inputTokens: Math.floor(asNumber(rec.input_tokens ?? rec.inputTokens)),
        outputTokens: Math.floor(asNumber(rec.output_tokens ?? rec.outputTokens)),
        cacheReadTokens: Math.floor(
          asNumber(rec.cache_read_tokens ?? rec.cached_tokens ?? rec.cacheReadTokens),
        ),
        cacheWriteTokens: Math.floor(
          asNumber(rec.cache_write_tokens ?? rec.cacheWriteTokens),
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
              textChunks.push(textDelta);
              emit({
                type: 'assistant_delta',
                sessionId: request.sessionId,
                turnId: request.turnId,
                messageId,
                delta: textDelta,
                timestamp: new Date().toISOString(),
              });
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

            if (step.usage) {
              recordUsage(step.usage);
            }
            return;
          }

          if (stepType === 'tool') {
            toolSeq += 1;
            const toolCallId =
              asString(step.step_id) ?? asString(step.id) ?? `agy-tool-${toolSeq}`;
            const toolName = asString(step.tool_name) ?? 'tool';
            const toolInfo = asRecord(step.tool_info);
            const input =
              toolInfo?.parameters ??
              toolInfo?.arguments ??
              toolInfo?.args ??
              toolInfo?.input;

            if (!startedToolCalls.has(toolCallId)) {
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

            if (state === 'DONE' || state === 'FAILED' || state === 'ERROR') {
              const failed = state === 'FAILED' || state === 'ERROR' || Boolean(toolInfo?.error);
              emit({
                type: 'tool_result',
                sessionId: request.sessionId,
                turnId: request.turnId,
                toolCallId,
                toolName,
                status: failed ? 'failed' : 'completed',
                output: toolInfo?.output,
                error: failed
                  ? asString(toolInfo?.error) ?? 'Agy tool execution failed'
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
            textChunks.push(delta);
            emit({
              type: 'assistant_delta',
              sessionId: request.sessionId,
              turnId: request.turnId,
              messageId,
              delta,
              timestamp: new Date().toISOString(),
            });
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
          if (root.usage) {
            recordUsage(root.usage);
            emitUsageOnce();
          }
          const finalContent = asString(root.result) ?? asString(root.content);
          if (finalContent && textChunks.length === 0) {
            textChunks.push(finalContent);
            emit({
              type: 'assistant_delta',
              sessionId: request.sessionId,
              turnId: request.turnId,
              messageId,
              delta: finalContent,
              timestamp: new Date().toISOString(),
            });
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
        return {
          finalText: textChunks.join('').trim(),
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
