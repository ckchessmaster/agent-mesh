import { describe, expect, it } from 'vitest';
import { normalizeThinkingLevelInBody } from './thinking-normalize.js';

describe('normalizeThinkingLevelInBody', () => {
  it('passes through when no thinking level is configured', () => {
    expect(normalizeThinkingLevelInBody({ messages: [] }, '/v1/messages', null)).toBeNull();
    expect(normalizeThinkingLevelInBody({ messages: [] }, '/v1/messages', undefined)).toBeNull();
  });

  it('passes through non-inference paths and non-record bodies', () => {
    expect(normalizeThinkingLevelInBody({ foo: 1 }, '/v1/models', 'high')).toBeNull();
    expect(normalizeThinkingLevelInBody('not-json', '/v1/messages', 'high')).toBeNull();
    expect(normalizeThinkingLevelInBody([{ a: 1 }], '/v1/messages', 'high')).toBeNull();
  });

  it('injects reasoning_effort on /v1/chat/completions', () => {
    const out = normalizeThinkingLevelInBody(
      { model: 'qwen4', messages: [] },
      '/v1/chat/completions',
      'high',
    );
    expect(out).toMatchObject({ reasoning_effort: 'high' });
  });

  it('preserves an explicit caller-set reasoning_effort', () => {
    const out = normalizeThinkingLevelInBody(
      { reasoning_effort: 'low', messages: [] },
      '/v1/chat/completions',
      'high',
    );
    expect(out).toMatchObject({ reasoning_effort: 'low' });
  });

  it("maps off -> 'none' and disables chat-template thinking", () => {
    const out = normalizeThinkingLevelInBody({ messages: [] }, '/v1/chat/completions', 'off');
    expect(out).toMatchObject({
      reasoning_effort: 'none',
      chat_template_kwargs: { enable_thinking: false },
    });
  });

  it('keeps existing chat_template_kwargs when disabling thinking', () => {
    const out = normalizeThinkingLevelInBody(
      { chat_template_kwargs: { keep: true }, messages: [] },
      '/v1/chat/completions',
      'off',
    );
    expect(out).toMatchObject({
      chat_template_kwargs: { keep: true, enable_thinking: false },
    });
  });

  it("collapses max -> 'xhigh' and nests effort under reasoning for /v1/responses", () => {
    const out = normalizeThinkingLevelInBody({ input: [] }, '/v1/responses', 'max');
    expect(out).toMatchObject({ reasoning: { effort: 'xhigh' } });
    expect(out).not.toHaveProperty('reasoning_effort');
  });

  it('preserves an explicit /v1/responses reasoning.effort', () => {
    const out = normalizeThinkingLevelInBody(
      { reasoning: { effort: 'low', summary: 'auto' }, input: [] },
      '/v1/responses',
      'high',
    );
    expect(out).toMatchObject({ reasoning: { effort: 'low', summary: 'auto' } });
  });

  it("disables Anthropic thinking for off and strips output_config.effort", () => {
    const out = normalizeThinkingLevelInBody(
      { thinking: { type: 'enabled', budget_tokens: 512 }, output_config: { effort: 'high' } },
      '/v1/messages',
      'off',
    );
    expect(out).toMatchObject({ thinking: { type: 'disabled' } });
    expect(out).not.toHaveProperty('output_config');
  });

  it('keeps non-effort output_config keys when stripping effort for off', () => {
    const out = normalizeThinkingLevelInBody(
      { output_config: { effort: 'high', budget: 1024 } },
      '/v1/messages',
      'off',
    );
    expect(out).toMatchObject({ output_config: { budget: 1024 } });
  });

  it('writes output_config.effort for other levels and keeps caller thinking', () => {
    const out = normalizeThinkingLevelInBody(
      { thinking: { type: 'enabled', budget_tokens: 512 } },
      '/v1/messages',
      'xhigh',
    );
    expect(out).toMatchObject({
      thinking: { type: 'enabled', budget_tokens: 512 },
      output_config: { effort: 'xhigh' },
    });
  });

  it('strips query strings when matching inference paths', () => {
    const out = normalizeThinkingLevelInBody(
      { messages: [] },
      '/v1/chat/completions?stream=true',
      'medium',
    );
    expect(out).toMatchObject({ reasoning_effort: 'medium' });
  });
});