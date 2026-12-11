/**
 * Resolves the effective context-window token limit for a model.
 *
 * Precedence:
 * 1. `providerOverride` — a manual per-provider override configured in AgentMesh
 *    (`provider_accounts.context_window_tokens`), useful when a user explicitly pins a limit.
 * 2. `reported` — a limit reported by the harness/CLI/companion itself (e.g. Claude CLI `modelUsage` or `aip` `/v1/models`).
 * 3. Built-in model prefix/substring lookup for common Claude / OpenAI / Gemini / Qwen / DeepSeek models.
 * 4. `null` when nothing matches (the UI then shows context fill without a max).
 */

export interface ContextWindowResolutionInput {
  /** Token limit reported by the harness/CLI/companion. */
  reported?: number | null;
  /** Manual per-provider override from the provider account config (highest precedence). */
  providerOverride?: number | null;
}

interface BuiltinContextWindowRule {
  test: (normalizedModelId: string) => boolean;
  tokens: number;
}

const CLAUDE_1M_VARIANT_RE = /(?:^|[^a-z0-9])1m(?:$|[^a-z0-9])/;
const OPENAI_O_SERIES_RE = /(?:^|[^a-z0-9])o[134](?:-mini)?(?:$|[^a-z0-9])/;
const GEMINI_MODERN_RE = /gemini(?:[-_\s/]*[2-9]|-pro-orchestrator)/;

/** Ordered most-specific first; each rule receives an already lowercased/trimmed model id. */
const BUILTIN_CONTEXT_WINDOWS: readonly BuiltinContextWindowRule[] = [
  // Claude 1M-context variants (e.g. `claude-sonnet-4-5[1m]`, `claude-opus-4-1-1m`)
  {
    test: (m) => m.includes('claude') && CLAUDE_1M_VARIANT_RE.test(m),
    tokens: 1_000_000,
  },
  // Claude 3.5 / 3.7 / 4.x (Opus, Sonnet, Haiku)
  { test: (m) => m.includes('claude'), tokens: 200_000 },
  // GPT-4.1 family
  { test: (m) => m.includes('gpt-4.1') || m.includes('gpt-4-1'), tokens: 1_047_576 },
  // GPT-4o family
  { test: (m) => m.includes('gpt-4o') || m.includes('gpt-4-o'), tokens: 128_000 },
  // GPT-5 / o-series reasoning models / Codex
  {
    test: (m) =>
      m.includes('gpt-5') || m.includes('codex') || OPENAI_O_SERIES_RE.test(m),
    tokens: 400_000,
  },
  // Gemini 2.x+ & Gemini Pro Orchestrator
  { test: (m) => m.includes('gemini') && GEMINI_MODERN_RE.test(m), tokens: 1_048_576 },
  // Qwen3 / Qwen4 (256K native context)
  { test: (m) => m.includes('qwen3') || m.includes('qwen4'), tokens: 262_144 },
  // DeepSeek V3 / R1 chat context
  { test: (m) => m.includes('deepseek'), tokens: 128_000 },
];

function sanitizePositiveInteger(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  return Math.floor(value);
}

export function resolveModelContextWindow(
  modelId: string | null | undefined,
  overrides: ContextWindowResolutionInput = {},
): number | null {
  const providerOverride = sanitizePositiveInteger(overrides.providerOverride);
  if (providerOverride !== null) {
    return providerOverride;
  }

  const reported = sanitizePositiveInteger(overrides.reported);
  if (reported !== null) {
    return reported;
  }

  const normalized = modelId?.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  for (const rule of BUILTIN_CONTEXT_WINDOWS) {
    if (rule.test(normalized)) {
      return rule.tokens;
    }
  }

  return null;
}