import fs from 'node:fs/promises';
import path from 'node:path';
import {
  claudeEffortArg,
  isAutopilotMode,
  isOpenRouterBaseUrl,
  type TurnUsageSummary,
} from '@agentmesh/shared';
import { resolveVaultAuthDir } from './auth-bundle.js';
import { getPlanModeAllowedMcpServers } from './mcp-config.js';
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

function contextWindowFromRecord(rec: JsonRecord | null): number | null {
  if (!rec) return null;
  for (const key of ['contextWindow', 'context_window', 'maxContextTokens', 'max_context_tokens']) {
    const value = rec[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return Math.floor(value);
    }
  }
  return null;
}

/**
 * True when `ANTHROPIC_BASE_URL` points at an official Anthropic host (or is
 * unset, which defaults to `api.anthropic.com`). Custom endpoints (PolyStrata
 * proxies, OpenRouter, `spence-ai`/`aip`, any other hostname) return false.
 */
export function isAnthropicOfficialBaseUrl(baseUrl: string | undefined): boolean {
  const trimmed = baseUrl?.trim();
  if (!trimmed) return true;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return host === 'anthropic.com' || host === 'api.anthropic.com' || host.endsWith('.anthropic.com');
}

/**
 * True when a tool result carries no usable output (undefined/null, blank
 * string, or empty array). Used to warn when an `mcp__*` call "succeeds" but
 * never actually executed — the silent-empty failure mode seen on
 * non-Anthropic backends with deferred tool search enabled.
 */
export function isEmptyToolOutput(output: unknown): boolean {
  if (output === undefined || output === null) return true;
  if (typeof output === 'string') return output.trim() === '';
  if (Array.isArray(output)) return output.length === 0;
  return false;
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
    const { request, prompt, stateRoot, baseEnv, binaryOverride, mcpConfig } = ctx;
    const command = binaryOverride ?? request.env?.CLAUDE_BIN ?? this.defaultBinary;

    const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose'];

    if (request.externalSessionId?.trim()) {
      args.push('--resume', request.externalSessionId.trim());
    }

    if (request.model.trim()) {
      args.push('--model', request.model.trim());
    }

    // Claude CLI's `--effort` only accepts low|medium|high|xhigh|max. `off` is
    // expressed by omitting the flag; disabling thinking entirely for Strata
    // providers is enforced server-side in the inference proxy.
    const effortArg = claudeEffortArg(request.thinkingLevel);
    if (effortArg) {
      args.push('--effort', effortArg);
    }

    const autopilot = isAutopilotMode(request.mode);
    let allowedPlanTools: string[] = [];
    if (autopilot) {
      args.push('--dangerously-skip-permissions');
    } else {
      args.push('--permission-mode', 'plan');
      // Plan Mode is read-only, but headless runs cannot answer permission prompts:
      // always pre-approve web research tools alongside plan-safe MCP servers so
      // WebFetch/WebSearch are not silently denied mid-turn.
      allowedPlanTools = [
        'WebFetch',
        'WebSearch',
        ...getPlanModeAllowedMcpServers(mcpConfig).map((name) => `mcp__${name}__*`),
      ];
      if (allowedPlanTools.length > 0) {
        args.push('--allowedTools', ...allowedPlanTools);
      }
    }

    const strictMcpConfig =
      (request.env?.AGENTMESH_STRICT_MCP_CONFIG ?? baseEnv.AGENTMESH_STRICT_MCP_CONFIG) === 'true';
    if (mcpConfig?.claudeConfigPath) {
      args.push('--mcp-config', mcpConfig.claudeConfigPath);
      if (strictMcpConfig) {
        args.push('--strict-mcp-config');
      }
    }

    const useStdin = prompt.length > STDIN_PROMPT_THRESHOLD_CHARS;
    if (!useStdin) {
      // `--mcp-config <configs...>` and `--allowedTools <tools...>` are variadic in Claude CLI;
      // terminate options with `--` so the positional prompt is never parsed as an option value.
      if (mcpConfig?.claudeConfigPath || allowedPlanTools.length > 0 || prompt.startsWith('-')) {
        args.push('--', prompt);
      } else {
        args.push(prompt);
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

    const trimmedBaseUrl = request.baseUrl?.trim();
    const openRouterTarget = isOpenRouterBaseUrl(trimmedBaseUrl);
    if (trimmedBaseUrl) {
      // OpenRouter's Anthropic-compatible base URL is https://openrouter.ai/api (without /v1)
      // because Claude Code appends /v1/messages.
      env.ANTHROPIC_BASE_URL = openRouterTarget
        ? trimmedBaseUrl.replace(/\/+$/, '').replace(/\/v1$/i, '')
        : trimmedBaseUrl;
    }

    // Support generic API_KEY / OPENROUTER_API_KEY passthrough when Anthropic auth vars aren't explicitly set
    const fallbackApiKey =
      request.env?.ANTHROPIC_AUTH_TOKEN?.trim() ||
      request.env?.ANTHROPIC_API_KEY?.trim() ||
      request.env?.OPENROUTER_API_KEY?.trim() ||
      request.env?.API_KEY?.trim();

    if (openRouterTarget) {
      // OpenRouter requires ANTHROPIC_API_KEY="" alongside ANTHROPIC_AUTH_TOKEN so Claude Code
      // never attempts direct Anthropic API key authentication, regardless of what the runner
      // process environment or provider config already carried.
      if (fallbackApiKey) {
        env.ANTHROPIC_AUTH_TOKEN = request.env?.ANTHROPIC_AUTH_TOKEN?.trim() || fallbackApiKey;
        env.ANTHROPIC_API_KEY = '';
      } else if (env.ANTHROPIC_AUTH_TOKEN?.trim()) {
        env.ANTHROPIC_API_KEY = '';
      }
    } else if (fallbackApiKey && !env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY) {
      env.ANTHROPIC_AUTH_TOKEN = fallbackApiKey;
      env.ANTHROPIC_API_KEY = fallbackApiKey;
    }

    // Claude Code CLI defers large MCP tool catalogs behind `ToolSearch` unless
    // ENABLE_TOOL_SEARCH=false. Non-Anthropic backends (PolyStrata / llama.cpp
    // proxies, OpenRouter, `spence-ai`/`aip`) do not reliably implement the
    // deferred `tool_reference` flow, so `tools/call` for deferred MCP tools
    // silently never executes. Default it off for custom base URLs (full schemas
    // go into every prompt instead); an explicit ENABLE_TOOL_SEARCH from
    // `request.env` or `baseEnv` always wins. Companion wrappers (e.g. `aip`)
    // inject ANTHROPIC_BASE_URL at runtime, so it is undefined here when
    // commandPrefix is set — treat those providers as non-Anthropic too.
    const hasCommandPrefix = Boolean(request.commandPrefix && request.commandPrefix.length > 0);
    if (
      env.ENABLE_TOOL_SEARCH === undefined &&
      (hasCommandPrefix || !isAnthropicOfficialBaseUrl(env.ANTHROPIC_BASE_URL))
    ) {
      env.ENABLE_TOOL_SEARCH = 'false';
    }

    // Claude Code refuses --dangerously-skip-permissions under uid 0 unless it believes it is
    // already inside a sandbox; the runner container runs as root by design.
    const isRootUser = typeof process.getuid === 'function' && process.getuid() === 0;
    if (autopilot && isRootUser && env.IS_SANDBOX === undefined) {
      env.IS_SANDBOX = '1';
    }

    if (
      typeof request.httpTimeoutMs === 'number' &&
      Number.isFinite(request.httpTimeoutMs) &&
      request.httpTimeoutMs > 0 &&
      !env.API_TIMEOUT_MS
    ) {
      env.API_TIMEOUT_MS = String(Math.floor(request.httpTimeoutMs));
    }

    // Cap Claude CLI / Anthropic SDK retries so upstream 503s fail fast into AgentMesh
    // failover instead of burning ~200s per turn retrying an offline backend.
    if (env.ANTHROPIC_MAX_RETRIES === undefined) {
      env.ANTHROPIC_MAX_RETRIES = '1';
    }
    if (env.CLAUDE_CODE_MAX_RETRIES === undefined) {
      env.CLAUDE_CODE_MAX_RETRIES = '1';
    }

    if (!request.env?.CLAUDE_CONFIG_DIR) {
      const authSyncEnabled =
        (baseEnv.AGENTMESH_AUTH_SYNC ?? process.env.AGENTMESH_AUTH_SYNC) !== 'false';
      const vaultDir = authSyncEnabled
        ? await resolveVaultAuthDir(stateRoot, 'harness', 'claude', request.cliProfile)
        : null;
      if (vaultDir) {
        env.CLAUDE_CONFIG_DIR = vaultDir;
      } else if (request.cliProfile?.trim()) {
        const profileDir = path.join(
          stateRoot,
          'claude',
          sanitizeProfileSegment(request.cliProfile),
        );
        await fs.mkdir(profileDir, { recursive: true });
        env.CLAUDE_CONFIG_DIR = profileDir;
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
    const { request, emit, messageId, onWarning } = ctx;
    let currentStepChunks: string[] = [];
    const completedSteps: string[] = [];
    let postToolSteps: string[] = [];
    const thoughtChunks: string[] = [];
    const toolNamesById = new Map<string, string>();

    let externalSessionId: string | null = request.externalSessionId ?? null;
    let latestUsage: TurnUsageSummary | undefined;
    let emittedUsage = false;
    // True context-window fill comes from the LAST assistant step (input + cache read +
    // cache creation): `result.usage` aggregates every tool-use round trip in a turn,
    // while the final assistant step reflects what was actually sent to the model.
    let lastStepContextTokens: number | null = null;
    let reportedContextWindowTokens: number | null = null;
    let resultText: string | undefined;
    let errorMessage: string | null = null;
    let sawStreamDeltas = false;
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
      sawStreamDeltas = false;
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

    const withContextUsage = (usage: TurnUsageSummary): TurnUsageSummary => ({
      ...usage,
      ...(lastStepContextTokens !== null && lastStepContextTokens > 0
        ? { contextTokens: lastStepContextTokens }
        : {}),
      ...(reportedContextWindowTokens !== null
        ? { contextWindowTokens: reportedContextWindowTokens }
        : {}),
    });

    const emitUsageOnce = (usage: TurnUsageSummary, durationMs?: number) => {
      const enriched = withContextUsage(usage);
      latestUsage = enriched;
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
        inputTokens: enriched.inputTokens,
        outputTokens: enriched.outputTokens,
        cacheReadTokens: enriched.cacheReadTokens,
        cacheWriteTokens: enriched.cacheWriteTokens,
        ...(enriched.contextTokens !== undefined ? { contextTokens: enriched.contextTokens } : {}),
        ...(enriched.contextWindowTokens !== undefined
          ? { contextWindowTokens: enriched.contextWindowTokens }
          : {}),
        estimatedCostUsd: enriched.estimatedCostUsd,
        ...(durationMs !== undefined ? { durationMs } : {}),
        timestamp: new Date().toISOString(),
      });
    };

    const handleToolUseBlock = (block: JsonRecord) => {
      onToolBoundary();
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
      // Warn (without failing the turn) when an MCP tool "succeeds" but returns
      // nothing — the silent-empty failure mode of deferred tool search on
      // non-Anthropic backends.
      if (!isError && toolName.startsWith('mcp__') && isEmptyToolOutput(output)) {
        onWarning?.(
          `MCP tool "${toolName}" (${toolCallId}) returned an empty result`,
        );
      }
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

        const sid = asString(root.session_id) ?? asString(root.sessionId);
        if (sid?.trim()) {
          externalSessionId = sid.trim();
        }

        const type = asString(root.type);
        if (!type) {
          return;
        }

        if (type === 'system') {
          // Surface MCP server connection problems reported on `system/init`
          // instead of letting them fail silently mid-turn.
          if (asString(root.subtype) === 'init' && Array.isArray(root.mcp_servers)) {
            for (const entry of root.mcp_servers) {
              const rec = asRecord(entry);
              if (!rec) continue;
              const name = asString(rec.name);
              const status = asString(rec.status);
              if (name && status && status !== 'connected') {
                onWarning?.(`Claude CLI MCP server "${name}" status: ${status}`);
              }
            }
          }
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
                emitTextDelta(text);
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
                  if (currentStepChunks.length > 0) {
                    commitCurrentStep();
                  }
                  emitTextDelta(text);
                  commitCurrentStep();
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
            emitTextDelta(content);
          }

          commitCurrentStep();

          const usage = parseUsageRecord(message.usage ?? root.usage);
          if (usage) {
            latestUsage = usage;
            const stepContextTokens =
              usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
            if (stepContextTokens > 0) {
              lastStepContextTokens = stepContextTokens;
            }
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

          // Claude CLI reports per-model usage on `result.modelUsage`; newer versions
          // include the model's context-window limit there. Fall back to top-level keys.
          if (reportedContextWindowTokens === null) {
            const modelUsage = asRecord(root.modelUsage);
            if (modelUsage) {
              for (const value of Object.values(modelUsage)) {
                const reported = contextWindowFromRecord(asRecord(value));
                if (reported !== null) {
                  reportedContextWindowTokens = reported;
                  break;
                }
              }
            }
            if (reportedContextWindowTokens === null) {
              reportedContextWindowTokens =
                contextWindowFromRecord(root) ?? contextWindowFromRecord(asRecord(root.usage));
            }
          }

          const usage = parseUsageRecord(root.usage, costRaw);
          if (usage) {
            emitUsageOnce(usage, durationMs);
          }

          const resStr = asString(root.result);
          if (root.is_error === true || asString(root.subtype) === 'error') {
            errorMessage = resStr ?? asString(root.error) ?? 'Claude CLI reported an error';
          } else if (resStr && resStr.trim().length > 0) {
            resultText = resStr;
            if (currentStepChunks.length === 0 && completedSteps.length === 0) {
              emitTextDelta(resStr);
              commitCurrentStep();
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
        commitCurrentStep();
        const finalText = sawAnyTool
          ? postToolSteps.join('\n\n') ||
            resultText?.trim() ||
            completedSteps[completedSteps.length - 1] ||
            ''
          : completedSteps.join('\n\n') || resultText?.trim() || '';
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
