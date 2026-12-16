import { openAiReasoningEffort } from '@agentmesh/shared';
import type { ThinkingLevel } from '@agentmesh/shared';

/**
 * Inference proxy endpoints whose JSON bodies can carry a reasoning-effort
 * hint. Everything else (model listing, telemetry, `/v1/models`, etc.) is
 * forwarded untouched.
 */
const OPENAI_EFFORT_PATHS = new Set(['/v1/chat/completions', '/v1/responses']);
const ANTHROPIC_EFFORT_PATH = '/v1/messages';

interface Record_ {
  [key: string]: unknown;
}

function isRecord(value: unknown): value is Record_ {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Applies the provider-configured thinking level to an OpenAI-compatible
 * request body (`/v1/chat/completions`, `/v1/responses`).
 *
 * `off` becomes `reasoning_effort: 'none'` and additionally sets
 * `chat_template_kwargs.enable_thinking = false`, which is what locally-served
 * reasoning models (e.g. Qwen) consult to suppress the thinking channel.
 *
 * An effort the caller already set explicitly is preserved — the proxy only
 * fills in what the harness left unspecified.
 */
function applyOpenAiEffort(
  body: Record_,
  path: string,
  level: ThinkingLevel,
): Record_ {
  const next: Record_ = { ...body };
  const mapped = openAiReasoningEffort(level);
  if (!mapped) return next;

  if (level === 'off') {
    const existingKwargs = isRecord(next.chat_template_kwargs) ? next.chat_template_kwargs : {};
    next.chat_template_kwargs = { ...existingKwargs, enable_thinking: false };
  }

  if (path === '/v1/responses') {
    // `/v1/responses` nests effort under `reasoning`.
    const existingReasoning = isRecord(next.reasoning) ? next.reasoning : null;
    if (!existingReasoning || existingReasoning.effort === undefined) {
      next.reasoning = { ...(existingReasoning ?? {}), effort: mapped };
    }
  } else if (next.reasoning_effort === undefined) {
    next.reasoning_effort = mapped;
  }

  return next;
}

/**
 * Applies the provider-configured thinking level to an Anthropic-compatible
 * request body (`/v1/messages`).
 *
 * `off` forces `thinking: { type: 'disabled' }` and drops any
 * `output_config.effort` the harness sent, so a CLI that cannot express "no
 * thinking" still gets a non-thinking turn. Otherwise the effort is written to
 * `output_config.effort` while any caller-supplied `thinking` block is kept.
 */
function applyAnthropicEffort(body: Record_, level: ThinkingLevel): Record_ {
  const next: Record_ = { ...body };

  if (level === 'off') {
    next.thinking = { type: 'disabled' };
    const existingOutputConfig = isRecord(next.output_config) ? next.output_config : null;
    if (existingOutputConfig && existingOutputConfig.effort !== undefined) {
      const { effort: _effort, ...rest } = existingOutputConfig;
      if (Object.keys(rest).length > 0) {
        next.output_config = rest;
      } else {
        delete next.output_config;
      }
    }
    return next;
  }

  const existingOutputConfig = isRecord(next.output_config) ? next.output_config : {};
  next.output_config = { ...existingOutputConfig, effort: level };
  return next;
}

/**
 * Rewrites a tunneled inference request body so the Strata instance honors the
 * provider's configured thinking level.
 *
 * Returns `null` when the request is not an inference call we should touch
 * (unknown path, non-JSON body, or no configured level), meaning the caller
 * should forward the original bytes unchanged.
 */
export function normalizeThinkingLevelInBody(
  rawBody: unknown,
  path: string,
  level: ThinkingLevel | null | undefined,
): Record_ | null {
  if (!level) return null;
  if (!isRecord(rawBody)) return null;

  const normalizedPath = path.split('?')[0] ?? path;

  if (OPENAI_EFFORT_PATHS.has(normalizedPath)) {
    return applyOpenAiEffort(rawBody, normalizedPath, level);
  }
  if (normalizedPath === ANTHROPIC_EFFORT_PATH) {
    return applyAnthropicEffort(rawBody, level);
  }
  return null;
}