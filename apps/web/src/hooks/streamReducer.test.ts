import { describe, expect, it } from 'vitest';
import type { RunnerTurnEvent } from '@agentmesh/shared';
import {
  applyStreamEvent,
  createInitialStreamState,
  SSE_EVENT_TYPES,
} from './streamReducer';

const TS = '2026-12-01T15:00:00.000Z';

describe('streamReducer', () => {
  it('subscribes to all required SSE event types', () => {
    expect(SSE_EVENT_TYPES).toContain('assistant_delta');
    expect(SSE_EVENT_TYPES).toContain('thought_delta');
    expect(SSE_EVENT_TYPES).toContain('tool_call');
    expect(SSE_EVENT_TYPES).toContain('tool_result');
    expect(SSE_EVENT_TYPES).toContain('failover_notice');
    expect(SSE_EVENT_TYPES).toContain('model_switched');
    expect(SSE_EVENT_TYPES).toContain('artifact_updated');
    expect(SSE_EVENT_TYPES).toContain('ship_updated');
    expect(SSE_EVENT_TYPES).toContain('turn_completed');
    expect(SSE_EVENT_TYPES).toContain('turn_failed');
  });

  it('accumulates streaming deltas, thoughts, and tool calls through completion', () => {
    let state = createInitialStreamState();

    const events: RunnerTurnEvent[] = [
      {
        type: 'turn_started',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        harness: 'copilot',
        accountId: 'copilot',
        model: 'claude-sonnet-4.5',
        tier: 'workhorse',
        phase: 'implement',
      },
      {
        type: 'thought_delta',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        delta: 'Checking routes… ',
      },
      {
        type: 'tool_call',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        toolCallId: 'tc-1',
        toolName: 'read_file',
        input: { path: 'src/index.ts' },
      },
      {
        type: 'tool_result',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        toolCallId: 'tc-1',
        toolName: 'read_file',
        status: 'completed',
        output: { lines: 42 },
        durationMs: 120,
      },
      {
        type: 'assistant_delta',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        delta: 'Hello ',
      },
      {
        type: 'assistant_delta',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        delta: 'world!',
      },
    ];

    for (const ev of events) {
      state = applyStreamEvent(state, ev);
    }

    expect(state.isStreaming).toBe(true);
    expect(state.activeModel).toBe('claude-sonnet-4.5');
    expect(state.streamingThought).toBe('Checking routes… ');
    expect(state.streamingText).toBe('Hello world!');
    expect(state.liveToolCalls).toHaveLength(1);
    expect(state.liveToolCalls[0]).toMatchObject({
      toolName: 'read_file',
      status: 'completed',
      durationMs: 120,
    });

    state = applyStreamEvent(state, {
      type: 'turn_completed',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
    });

    expect(state.isStreaming).toBe(false);
    expect(state.streamingText).toBe('');
    expect(state.liveToolCalls).toHaveLength(0);
  });

  it('records inline failover and model_switched notices and error state', () => {
    let state = createInitialStreamState();

    state = applyStreamEvent(state, {
      type: 'failover_notice',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      fromAccountId: 'spence-qwen',
      toAccountId: 'openrouter-deepseek',
      fromHarness: 'codex',
      toHarness: 'codex',
      reason: 'Upstream 503',
      httpStatus: 503,
      cooldownSeconds: 30,
      attempt: 1,
    });

    state = applyStreamEvent(state, {
      type: 'model_switched',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      fromAccountId: 'spence-qwen',
      toAccountId: 'openrouter-deepseek',
      fromHarness: 'codex',
      toHarness: 'codex',
      toModel: 'deepseek-r1',
      reason: 'Auto failover',
    });

    expect(state.notices).toHaveLength(2);
    expect(state.notices[0]?.summary).toContain('Auto-switched spence-qwen → openrouter-deepseek (503)');
    expect(state.notices[1]?.summary).toContain('Switched model spence-qwen → openrouter-deepseek');
    expect(state.activeModel).toBe('deepseek-r1');

    state = applyStreamEvent(state, {
      type: 'turn_failed',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      error: 'All providers exhausted',
    });
    expect(state.isStreaming).toBe(false);
    expect(state.lastError).toBe('All providers exhausted');
  });
});
