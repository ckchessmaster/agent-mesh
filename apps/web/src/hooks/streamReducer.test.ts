import { describe, expect, it } from 'vitest';
import type { McpApprovalRequestDto, RunnerTurnEvent } from '@agentmesh/shared';
import {
  applyStreamEvent,
  createInitialStreamState,
  liveMcpApprovalFromDto,
  mergeHydratedMcpApprovals,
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
        tier: 'medium',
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
    expect(state.activity).toHaveLength(0);
    expect(state.turnStartedAt).toBeNull();
  });

  it('deduplicates replayed events by eventId across reconnects', () => {
    let state = createInitialStreamState();

    const startEv: RunnerTurnEvent = {
      eventId: 'ev-1',
      type: 'turn_started',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      harness: 'copilot',
      accountId: 'copilot',
      model: 'claude-sonnet-4.5',
      tier: 'medium',
      phase: 'implement',
    };
    const deltaEv: RunnerTurnEvent = {
      eventId: 'ev-2',
      type: 'assistant_delta',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      delta: 'Hello ',
    };
    const toolEv: RunnerTurnEvent = {
      eventId: 'ev-3',
      type: 'tool_call',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      toolCallId: 'tc-1',
      toolName: 'view',
      input: { path: 'src/App.tsx' },
    };

    state = applyStreamEvent(state, startEv);
    state = applyStreamEvent(state, deltaEv);
    state = applyStreamEvent(state, deltaEv); // duplicate replay
    expect(state.streamingText).toBe('Hello ');

    state = applyStreamEvent(state, toolEv);
    state = applyStreamEvent(state, toolEv); // duplicate replay
    state = applyStreamEvent(state, startEv); // duplicate turn_started replay should NOT wipe state!

    expect(state.liveToolCalls).toHaveLength(1);
    expect(state.activity).toHaveLength(2); // 1 demoted note + 1 tool
  });

  it('demotes pre-tool streamingText into activity notes and keeps trailing text clean', () => {
    let state = createInitialStreamState();

    const events: RunnerTurnEvent[] = [
      {
        eventId: 'e-1',
        type: 'turn_started',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        harness: 'copilot',
        accountId: 'copilot',
        model: 'claude-sonnet-4.5',
        tier: 'medium',
        phase: 'implement',
      },
      {
        eventId: 'e-2',
        type: 'assistant_delta',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        delta: 'Let me inspect the hook first.',
      },
      {
        eventId: 'e-3',
        type: 'tool_call',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        toolCallId: 'tc-1',
        toolName: 'view',
        input: { path: 'apps/web/src/hooks/useSessionStream.ts' },
      },
      {
        eventId: 'e-4',
        type: 'tool_result',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        toolCallId: 'tc-1',
        toolName: 'view',
        status: 'completed',
        durationMs: 45,
      },
      {
        eventId: 'e-5',
        type: 'assistant_delta',
        sessionId: 's1',
        turnId: 't1',
        timestamp: TS,
        delta: 'All done — SSE now preserves state across token refreshes.',
      },
    ];

    for (const ev of events) {
      state = applyStreamEvent(state, ev);
    }

    expect(state.streamingText).toBe('All done — SSE now preserves state across token refreshes.');
    expect(state.activity).toHaveLength(2);
    expect(state.activity[0]).toMatchObject({
      kind: 'note',
      text: 'Let me inspect the hook first.',
    });
    expect(state.activity[1]).toMatchObject({
      kind: 'tool',
      toolCallId: 'tc-1',
      toolName: 'view',
      status: 'completed',
      durationMs: 45,
    });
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

  it('records session_notice events for stale-session recovery and branch rollover', () => {
    let state = createInitialStreamState();
    state = applyStreamEvent(state, {
      type: 'session_notice',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      kind: 'session_recovered',
      summary: 'Previous runner conversation was missing; resumed from session history.',
    });
    state = applyStreamEvent(state, {
      type: 'session_notice',
      sessionId: 's1',
      turnId: 'patch-1',
      timestamp: TS,
      kind: 'branch_rolled_over',
      summary: 'Switched to follow-up branch agentmesh/s1-patch-1',
      detail: 'Branched from origin/main',
    });

    expect(state.notices).toHaveLength(2);
    expect(state.notices[0]).toMatchObject({ kind: 'session_recovered' });
    expect(state.notices[1]).toMatchObject({
      kind: 'branch_rolled_over',
      detail: 'Branched from origin/main',
    });
  });

  it('accumulates live context usage from usage_recorded events', () => {
    let state = createInitialStreamState();
    expect(state.contextUsage).toBeNull();

    state = applyStreamEvent(state, {
      type: 'usage_recorded',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      accountId: 'copilot',
      harness: 'claude',
      tier: 'medium',
      model: 'claude-sonnet-4.5',
      inputTokens: 1200,
      outputTokens: 340,
      cacheReadTokens: 40000,
      cacheWriteTokens: 2000,
      contextTokens: 43520,
      contextWindowTokens: 200000,
      estimatedCostUsd: 0.05,
      durationMs: 900,
    });

    expect(state.lastUsage).toMatchObject({
      inputTokens: 1200,
      outputTokens: 340,
      cacheReadTokens: 40000,
      cacheWriteTokens: 2000,
      contextTokens: 43520,
      contextWindowTokens: 200000,
    });
    expect(state.contextUsage).toMatchObject({
      currentContextTokens: 43520,
      contextWindowTokens: 200000,
      lastInputTokens: 1200,
      lastOutputTokens: 340,
      lastCacheReadTokens: 40000,
      lastCacheWriteTokens: 2000,
      totalInputTokens: 1200,
      totalOutputTokens: 340,
      totalCacheReadTokens: 40000,
      totalCacheWriteTokens: 2000,
      turnCount: 1,
      model: 'claude-sonnet-4.5',
      providerId: 'copilot',
      updatedAt: TS,
    });

    // Second turn accumulates totals and refreshes the latest snapshot
    state = applyStreamEvent(state, {
      type: 'usage_recorded',
      sessionId: 's1',
      turnId: 't2',
      timestamp: '2026-12-01T15:05:00.000Z',
      accountId: 'copilot',
      harness: 'claude',
      tier: 'medium',
      model: 'claude-sonnet-4.5',
      inputTokens: 800,
      outputTokens: 160,
      estimatedCostUsd: 0.03,
    });

    expect(state.contextUsage!.turnCount).toBe(2);
    expect(state.contextUsage!.currentContextTokens).toBe(43520);
    expect(state.contextUsage!.totalInputTokens).toBe(2000);
    expect(state.contextUsage!.totalOutputTokens).toBe(500);
    expect(state.contextUsage!.totalCostUsd).toBeCloseTo(0.08, 9);
    expect(state.contextUsage!.lastInputTokens).toBe(800);
    expect(state.contextUsage!.updatedAt).toBe('2026-12-01T15:05:00.000Z');
  });
});

describe('streamReducer cancellation hygiene', () => {
  const TS = '2026-12-01T15:00:00.000Z';

  it('ignores trailing events for a cancelled turn so streaming state never re-enters', () => {
    let state = createInitialStreamState();

    state = applyStreamEvent(state, {
      type: 'turn_started',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      harness: 'copilot',
      accountId: 'copilot',
      model: 'claude-sonnet-4.5',
      tier: 'medium',
      phase: 'chat',
    });
    state = applyStreamEvent(state, {
      type: 'thought_delta',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      delta: 'Thinking… ',
    });
    state = applyStreamEvent(state, {
      type: 'assistant_delta',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      delta: 'partial',
    });
    expect(state.isStreaming).toBe(true);

    state = applyStreamEvent(state, {
      type: 'turn_cancelled',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      reason: 'User stopped',
    });
    expect(state.isStreaming).toBe(false);
    expect(state.streamingText).toBe('');
    expect(state.streamingThought).toBe('');
    expect(state.liveToolCalls).toHaveLength(0);
    expect(state.activity).toHaveLength(0);
    expect(state.lastError).toBe('Cancelled: User stopped');
    expect(state.cancelledTurnIds).toContain('t1');

    // Trailing events for the cancelled turn must be ignored entirely
    state = applyStreamEvent(state, {
      type: 'assistant_delta',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      delta: 'trailing',
    });
    expect(state.isStreaming).toBe(false);
    expect(state.streamingText).toBe('');

    state = applyStreamEvent(state, {
      type: 'thought_delta',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      delta: 'trailing thought',
    });
    expect(state.isStreaming).toBe(false);
    expect(state.streamingThought).toBe('');

    state = applyStreamEvent(state, {
      type: 'tool_call',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      toolCallId: 'tc-late',
      toolName: 'bash',
    });
    expect(state.isStreaming).toBe(false);
    expect(state.liveToolCalls).toHaveLength(0);

    // A subsequent turn on a fresh turnId still streams normally
    state = applyStreamEvent(state, {
      type: 'turn_started',
      sessionId: 's1',
      turnId: 't2',
      timestamp: TS,
      harness: 'copilot',
      accountId: 'copilot',
      model: 'claude-sonnet-4.5',
      tier: 'medium',
      phase: 'chat',
    });
    expect(state.isStreaming).toBe(true);
    state = applyStreamEvent(state, {
      type: 'assistant_delta',
      sessionId: 's1',
      turnId: 't2',
      timestamp: TS,
      delta: 'fresh',
    });
    expect(state.streamingText).toBe('fresh');
  });

  it('bounds the cancelled-turn memory to the most recent entries', () => {
    let state = createInitialStreamState();
    for (let i = 0; i < 30; i += 1) {
      state = applyStreamEvent(state, {
        type: 'turn_cancelled',
        sessionId: 's1',
        turnId: `t-${i}`,
        timestamp: TS,
        reason: 'stop',
      });
    }
    expect(state.cancelledTurnIds).toHaveLength(20);
    expect(state.cancelledTurnIds[0]).toBe('t-10');
    expect(state.cancelledTurnIds).toContain('t-29');
  });

  it('suppresses lastError when turn_cancelled is superseded and ignores stale turn_cancelled events', () => {
    let state = createInitialStreamState();
    state = applyStreamEvent(state, {
      type: 'turn_started',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      harness: 'copilot',
      accountId: 'copilot',
      model: 'claude-sonnet-4.5',
      tier: 'medium',
      phase: 'chat',
    });

    state = applyStreamEvent(state, {
      type: 'turn_cancelled',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      reason: 'Interrupted to send message now',
      superseded: true,
    });
    expect(state.isStreaming).toBe(false);
    expect(state.lastError).toBeNull();
    expect(state.cancelledTurnIds).toContain('t1');

    // Start a new turn t2
    state = applyStreamEvent(state, {
      type: 'turn_started',
      sessionId: 's1',
      turnId: 't2',
      timestamp: TS,
      harness: 'copilot',
      accountId: 'copilot',
      model: 'claude-sonnet-4.5',
      tier: 'medium',
      phase: 'chat',
    });
    state = applyStreamEvent(state, {
      type: 'assistant_delta',
      sessionId: 's1',
      turnId: 't2',
      timestamp: TS,
      delta: 'active output',
    });

    // Late turn_cancelled from t1 must not clobber active turn t2
    state = applyStreamEvent(state, {
      type: 'turn_cancelled',
      sessionId: 's1',
      turnId: 't-old',
      timestamp: TS,
      reason: 'Late runner cancel',
    });
    expect(state.isStreaming).toBe(true);
    expect(state.activeTurnId).toBe('t2');
    expect(state.streamingText).toBe('active output');
    expect(state.lastError).toBeNull();
    expect(state.cancelledTurnIds).toContain('t-old');
  });
});

describe('streamReducer MCP approval gates', () => {
  const requested: RunnerTurnEvent = {
    type: 'mcp_approval_requested',
    sessionId: 's1',
    turnId: 't1',
    timestamp: TS,
    requestId: 'req-1',
    serverId: 'srv-1',
    serverName: 'github-mcp',
    toolName: 'create_issue',
    argsHash: 'a'.repeat(64),
    redactedArgs: { title: 'Hello' },
    expiresAt: '2026-12-01T15:10:00.000Z',
  };

  it('subscribes to the approval SSE event types', () => {
    expect(SSE_EVENT_TYPES).toContain('mcp_approval_requested');
    expect(SSE_EVENT_TYPES).toContain('mcp_approval_resolved');
  });

  it('adds a pending approval card and dedupes replays', () => {
    let state = applyStreamEvent(createInitialStreamState(), requested);
    expect(state.mcpApprovals).toHaveLength(1);
    expect(state.mcpApprovals[0]).toMatchObject({
      requestId: 'req-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      status: 'pending',
    });

    // Replayed frame (Last-Event-ID catch-up) must not duplicate the card.
    state = applyStreamEvent(state, { ...requested, eventId: 'evt-1' });
    state = applyStreamEvent(state, { ...requested, eventId: 'evt-1' });
    expect(state.mcpApprovals).toHaveLength(1);
  });

  it('marks the card resolved with decision + reason', () => {
    let state = applyStreamEvent(createInitialStreamState(), requested);
    state = applyStreamEvent(state, {
      type: 'mcp_approval_resolved',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      requestId: 'req-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      status: 'approved',
      decision: 'approve_session',
      reason: undefined,
    });
    expect(state.mcpApprovals[0]?.status).toBe('approved');
    expect(state.mcpApprovals[0]?.decision).toBe('approve_session');

    // Unknown requestId resolves are ignored.
    state = applyStreamEvent(state, {
      type: 'mcp_approval_resolved',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      requestId: 'req-unknown',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      status: 'denied',
    });
    expect(state.mcpApprovals).toHaveLength(1);
  });

  it('clears approval cards on turn start/complete and cancels pending on failure', () => {
    let state = applyStreamEvent(createInitialStreamState(), requested);
    state = applyStreamEvent(state, {
      type: 'turn_started',
      sessionId: 's1',
      turnId: 't2',
      timestamp: TS,
      harness: 'claude',
      accountId: 'acct-1',
      model: 'm',
      tier: 'high',
      phase: 'implement',
    });
    expect(state.mcpApprovals).toEqual([]);

    state = applyStreamEvent(createInitialStreamState(), requested);
    state = applyStreamEvent(state, {
      type: 'turn_failed',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      error: 'boom',
    });
    expect(state.mcpApprovals[0]?.status).toBe('cancelled');
  });

  it('cancels pending approval cards on turn_cancelled so they stop being actionable', () => {
    let state = applyStreamEvent(createInitialStreamState(), requested);
    state = applyStreamEvent(state, {
      type: 'turn_cancelled',
      sessionId: 's1',
      turnId: 't1',
      timestamp: TS,
      reason: 'user stop',
    });
    expect(state.mcpApprovals[0]?.status).toBe('cancelled');
    expect(state.isStreaming).toBe(false);
    expect(state.activeTurnId).toBeNull();
  });

  it('hydrates pending approval cards from server records on session load/reconnect', () => {
    const dto: McpApprovalRequestDto = {
      id: 'req-hydrated',
      sessionId: 's1',
      turnId: 't1',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      argsHash: 'b'.repeat(64),
      redactedArgs: { title: 'Hydrated' },
      status: 'pending',
      decision: null,
      reason: null,
      outcome: null,
      createdAt: TS,
      decidedAt: null,
      expiresAt: '2026-12-01T15:10:00.000Z',
    };
    const live = liveMcpApprovalFromDto(dto);
    expect(live).toMatchObject({
      requestId: 'req-hydrated',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      status: 'pending',
    });

    // Fresh state: hydration appends the card (survives a page refresh / push
    // deep link where the SSE request frame is no longer observable).
    let state = mergeHydratedMcpApprovals(createInitialStreamState(), [live]);
    expect(state.mcpApprovals).toHaveLength(1);
    expect(state.mcpApprovals[0]?.requestId).toBe('req-hydrated');

    // Re-hydration must not duplicate a card already seen on the stream.
    state = mergeHydratedMcpApprovals(
      applyStreamEvent(createInitialStreamState(), requested),
      [live],
    );
    expect(state.mcpApprovals).toHaveLength(2);

    // Server is authoritative: a resolved record refreshes an existing card.
    const resolved: McpApprovalRequestDto = { ...dto, id: 'req-1', status: 'approved', decision: 'approve_once' };
    state = mergeHydratedMcpApprovals(
      applyStreamEvent(createInitialStreamState(), requested),
      [liveMcpApprovalFromDto(resolved)],
    );
    expect(state.mcpApprovals).toHaveLength(1);
    expect(state.mcpApprovals[0]?.status).toBe('approved');
    expect(state.mcpApprovals[0]?.decision).toBe('approve_once');
  });
});
