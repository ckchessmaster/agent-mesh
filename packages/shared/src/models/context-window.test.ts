import { describe, expect, it } from 'vitest';
import { resolveModelContextWindow } from './context-window.js';

describe('resolveModelContextWindow', () => {
  it('prefers provider overrides, then harness/companion-reported limits, then built-in lookup', () => {
    expect(
      resolveModelContextWindow('claude-sonnet-4-5', {
        reported: 250_000,
        providerOverride: 128_000,
      }),
    ).toBe(128_000);
    expect(resolveModelContextWindow('claude-sonnet-4-5', { reported: 250_000 })).toBe(250_000);
    expect(resolveModelContextWindow('claude-sonnet-4-5', { providerOverride: 128_000 })).toBe(
      128_000,
    );
    expect(resolveModelContextWindow('claude-sonnet-4-5')).toBe(200_000);
  });

  it('ignores non-positive or non-finite overrides and falls through', () => {
    expect(resolveModelContextWindow('gpt-4o', { reported: 0 })).toBe(128_000);
    expect(resolveModelContextWindow('gpt-4o', { reported: -5 })).toBe(128_000);
    expect(resolveModelContextWindow('gpt-4o', { providerOverride: Number.NaN })).toBe(128_000);
    expect(resolveModelContextWindow(null, { reported: null, providerOverride: null })).toBeNull();
    expect(resolveModelContextWindow('   ')).toBeNull();
  });

  it('maps Claude models to 200k and 1M variants', () => {
    expect(resolveModelContextWindow('claude-3-5-sonnet-20241022')).toBe(200_000);
    expect(resolveModelContextWindow('claude-3.7-sonnet')).toBe(200_000);
    expect(resolveModelContextWindow('claude-opus-4-1')).toBe(200_000);
    expect(resolveModelContextWindow('claude-haiku-4-5')).toBe(200_000);
    expect(resolveModelContextWindow('claude-sonnet-4-5[1m]')).toBe(1_000_000);
    expect(resolveModelContextWindow('claude-opus-4-1-1m')).toBe(1_000_000);
  });

  it('maps OpenAI GPT-5 / o-series / Codex, GPT-4.1, and GPT-4o', () => {
    expect(resolveModelContextWindow('gpt-5')).toBe(400_000);
    expect(resolveModelContextWindow('openai/gpt-5-codex')).toBe(400_000);
    expect(resolveModelContextWindow('o3')).toBe(400_000);
    expect(resolveModelContextWindow('o4-mini')).toBe(400_000);
    expect(resolveModelContextWindow('gpt-4.1')).toBe(1_047_576);
    expect(resolveModelContextWindow('gpt-4o')).toBe(128_000);
    expect(resolveModelContextWindow('chatgpt-4o-latest')).toBe(128_000);
  });

  it('maps Gemini 2.x/3.x/4.x, Qwen3/Qwen4, and DeepSeek', () => {
    expect(resolveModelContextWindow('gemini-2.5-pro')).toBe(1_048_576);
    expect(resolveModelContextWindow('gemini-3-pro-preview')).toBe(1_048_576);
    expect(resolveModelContextWindow('gemini-4-hydrogen-high')).toBe(1_048_576);
    expect(resolveModelContextWindow('gemini-4-neon-high')).toBe(1_048_576);
    expect(resolveModelContextWindow('gemini-pro-orchestrator-neon')).toBe(1_048_576);
    expect(resolveModelContextWindow('gemini-1.5-pro')).toBeNull();
    expect(resolveModelContextWindow('qwen3-coder')).toBe(262_144);
    expect(resolveModelContextWindow('qwen4-35b-a3b')).toBe(262_144);
    expect(resolveModelContextWindow('deepseek-chat')).toBe(128_000);
  });

  it('returns null for unknown models', () => {
    expect(resolveModelContextWindow('mystery-model-x')).toBeNull();
    expect(resolveModelContextWindow(undefined)).toBeNull();
  });
});