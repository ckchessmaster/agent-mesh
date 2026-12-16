import type { ThinkingLevel } from './schemas/domain.js';

/**
 * Maps AgentMesh's normalized `ThinkingLevel` onto each CLI harness's native
 * effort vocabulary, and onto the OpenAI-compatible inference vocabulary used by
 * the Strata proxy.
 *
 * The CLIs disagree on how (and whether) "no thinking" is expressed:
 *
 * - **claude** — `--effort` accepts `low | medium | high | xhigh | max` only;
 *   there is no `off`/`none` value, so `off` means "omit the flag" and callers
 *   enforce disabling themselves (the Strata proxy sends
 *   `thinking: { type: 'disabled' }` for `kind: 'strata'` providers).
 * - **codex** — `-c model_reasoning_effort=<level>`; `off` maps to `none`, and
 *   `max` is not a Codex value so it collapses to `xhigh`.
 * - **copilot** — `--reasoning-effort <none|minimal|low|medium|high|xhigh|max>`;
 *   only `off -> none` differs.
 * - **agy** — `--effort <none|low|medium|high|xhigh|max>`; only `off -> none`.
 *   (The `agy acp` transport conveys model/mode over the ACP protocol rather
 *   than CLI args, so the flag applies to the stream-json transport.)
 */

/** Claude CLI `--effort` value. Returns `null` when the flag must be omitted. */
export function claudeEffortArg(level: ThinkingLevel | null | undefined): string | null {
  if (!level || level === 'off') return null;
  return level;
}

/** Codex `model_reasoning_effort` config value. Returns `null` to keep Codex's default. */
export function codexReasoningEffort(level: ThinkingLevel | null | undefined): string | null {
  if (!level) return null;
  if (level === 'off') return 'none';
  if (level === 'max') return 'xhigh';
  return level;
}

/** Copilot CLI `--reasoning-effort` value. Returns `null` to keep the CLI default. */
export function copilotReasoningEffort(level: ThinkingLevel | null | undefined): string | null {
  if (!level) return null;
  if (level === 'off') return 'none';
  return level;
}

/** Antigravity CLI `--effort` value. Returns `null` to keep the CLI default. */
export function agyEffortArg(level: ThinkingLevel | null | undefined): string | null {
  if (!level) return null;
  if (level === 'off') return 'none';
  return level;
}

/**
 * Maps a normalized thinking level onto the `reasoning_effort` vocabulary used
 * by OpenAI-compatible inference endpoints (Strata `/v1/chat/completions` and
 * `/v1/responses`). `off` becomes `none`; `max` collapses to `xhigh`.
 */
export function openAiReasoningEffort(level: ThinkingLevel | null | undefined): string | null {
  if (!level) return null;
  if (level === 'off') return 'none';
  if (level === 'max') return 'xhigh';
  return level;
}