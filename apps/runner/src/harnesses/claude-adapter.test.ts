import { describe, expect, it, vi } from 'vitest';
import type { HarnessTurnRequest, TurnEventCallback } from './types.js';
import {
  ClaudeHarnessAdapter,
  isEmptyToolOutput,
  isAnthropicOfficialBaseUrl,
} from './claude-adapter.js';
import type { HarnessInvocationContext, HarnessParserContext } from './types.js';
import type { StagedMcpConfig } from './mcp-config.js';

function makeRequest(overrides: Partial<HarnessTurnRequest> = {}): HarnessTurnRequest {
  return {
    sessionId: 'sess-1',
    turnId: 'turn-1',
    worktreePath: '/workspaces/sessions/sess-1',
    harness: 'claude',
    accountId: 'acct-1',
    model: 'claude-sonnet-5',
    tier: 'medium',
    phase: 'implement',
    mode: 'autopilot',
    prompt: 'hello',
    attachmentPaths: [],
    homelabContextEnabled: false,
    homelabNamespaces: [],
    ...overrides,
  } as HarnessTurnRequest;
}

function makeInvocationContext(
  request: HarnessTurnRequest,
  overrides: Partial<HarnessInvocationContext> = {},
): HarnessInvocationContext {
  return {
    request,
    prompt: 'hello',
    stagedAttachments: [],
    stateRoot: '/tmp/state',
    baseEnv: {},
    ...overrides,
  } as HarnessInvocationContext;
}

function makeStagedMcpConfig(
  servers: Record<string, unknown>,
): StagedMcpConfig {
  return {
    servers: servers as StagedMcpConfig['servers'],
    nativeServers: {},
    customServers: [],
    browserProfileDir: null,
    skillsFilePath: null,
    claudeConfigPath: '/tmp/claude.json',
    copilotConfigPath: null,
    codexConfigArgs: [],
    agyMcpConfigPath: null,
    cleanup: async () => {},
  };
}

function makeParserContext(
  onWarning?: (message: string) => void,
): { ctx: HarnessParserContext; events: { type: string; toolName?: string; status?: string }[] } {
  const events: { type: string; toolName?: string; status?: string }[] = [];
  const emit = vi.fn((event: { type: string; toolName?: string; status?: string }) => {
    events.push({ type: event.type, toolName: event.toolName, status: event.status });
  }) as unknown as TurnEventCallback;
  return {
    ctx: {
      request: makeRequest(),
      emit,
      messageId: 'msg-1',
      ...(onWarning ? { onWarning } : {}),
    },
    events,
  };
}

describe('ClaudeHarnessAdapter ENABLE_TOOL_SEARCH defaulting', () => {
  const adapter = new ClaudeHarnessAdapter();

  it('classifies official vs custom Anthropic base URLs', () => {
    expect(isAnthropicOfficialBaseUrl(undefined)).toBe(true);
    expect(isAnthropicOfficialBaseUrl('')).toBe(true);
    expect(isAnthropicOfficialBaseUrl('https://api.anthropic.com')).toBe(true);
    expect(isAnthropicOfficialBaseUrl('https://api.anthropic.com/v1')).toBe(true);
    expect(isAnthropicOfficialBaseUrl('https://staging.anthropic.com')).toBe(true);
    expect(isAnthropicOfficialBaseUrl('https://anthropic.com.evil.test')).toBe(false);
    expect(isAnthropicOfficialBaseUrl('https://manage.local.chriskingdon.com')).toBe(false);
    expect(isAnthropicOfficialBaseUrl('https://openrouter.ai/api')).toBe(false);
    expect(isAnthropicOfficialBaseUrl('not a url')).toBe(false);
  });

  it.each([
    'https://polystrata.chloes-laptop.tailnet.ts.net',
    'https://openrouter.ai/api',
    'https://manage.local.chriskingdon.com',
  ])('defaults ENABLE_TOOL_SEARCH=false for custom base URL %s', async (baseUrl) => {
    const invocation = await adapter.buildInvocation(
      makeInvocationContext(makeRequest({ baseUrl })),
    );
    expect(invocation.env.ENABLE_TOOL_SEARCH).toBe('false');
  });

  it('defaults ENABLE_TOOL_SEARCH=false when ANTHROPIC_BASE_URL arrives via request.env', async () => {
    const invocation = await adapter.buildInvocation(
      makeInvocationContext(
        makeRequest({ env: { ANTHROPIC_BASE_URL: 'https://polystrata.internal:8080' } }),
      ),
    );
    expect(invocation.env.ENABLE_TOOL_SEARCH).toBe('false');
  });

  it('leaves ENABLE_TOOL_SEARCH unset for official Anthropic endpoints', async () => {
    const unset = await adapter.buildInvocation(makeInvocationContext(makeRequest()));
    expect(unset.env.ENABLE_TOOL_SEARCH).toBeUndefined();

    const official = await adapter.buildInvocation(
      makeInvocationContext(makeRequest({ baseUrl: 'https://api.anthropic.com' })),
    );
    expect(official.env.ENABLE_TOOL_SEARCH).toBeUndefined();
  });

  it('respects an explicit ENABLE_TOOL_SEARCH override on non-Anthropic backends', async () => {
    const invocation = await adapter.buildInvocation(
      makeInvocationContext(
        makeRequest({
          baseUrl: 'https://polystrata.internal:8080',
          env: { ENABLE_TOOL_SEARCH: 'true' },
        }),
      ),
    );
    expect(invocation.env.ENABLE_TOOL_SEARCH).toBe('true');
  });

  it('defaults ENABLE_TOOL_SEARCH=false when a commandPrefix wrapper injects ANTHROPIC_BASE_URL', async () => {
    // Wrappers like `aip` set ANTHROPIC_BASE_URL at runtime, so it is undefined
    // inside buildInvocation even though the backend is not api.anthropic.com.
    const invocation = await adapter.buildInvocation(
      makeInvocationContext(makeRequest({ commandPrefix: ['aip'] })),
    );
    expect(invocation.env.ENABLE_TOOL_SEARCH).toBe('false');
  });

  it('respects an explicit ENABLE_TOOL_SEARCH override when commandPrefix is set', async () => {
    const invocation = await adapter.buildInvocation(
      makeInvocationContext(
        makeRequest({
          commandPrefix: ['aip'],
          env: { ENABLE_TOOL_SEARCH: 'true' },
        }),
      ),
    );
    expect(invocation.env.ENABLE_TOOL_SEARCH).toBe('true');
  });

  it('leaves ENABLE_TOOL_SEARCH unset when baseEnv explicitly enables tool search without commandPrefix', async () => {
    const invocation = await adapter.buildInvocation(
      makeInvocationContext(makeRequest(), { baseEnv: { ENABLE_TOOL_SEARCH: 'true' } }),
    );
    expect(invocation.env.ENABLE_TOOL_SEARCH).toBe('true');
  });
});

describe('ClaudeHarnessAdapter Plan Mode MCP allowlist', () => {
  it('includes agentmesh-artifacts in --allowedTools for staged plan-safe servers', async () => {
    const adapter = new ClaudeHarnessAdapter();
    const invocation = await adapter.buildInvocation(
      makeInvocationContext(
        makeRequest({ mode: 'grill_me', phase: 'grill_me' }),
        {
          mcpConfig: makeStagedMcpConfig({ 'agentmesh-artifacts': { command: 'node' } }),
        },
      ),
    );
    expect(invocation.args).toContain('--allowedTools');
    const idx = invocation.args.indexOf('--allowedTools');
    expect(invocation.args[idx + 1]).toBe('WebFetch');
    expect(invocation.args).toContain('mcp__agentmesh-artifacts__*');
  });
});

describe('ClaudeHarnessAdapter MCP diagnostics', () => {
  const adapter = new ClaudeHarnessAdapter();

  it('classifies empty tool outputs', () => {
    expect(isEmptyToolOutput(undefined)).toBe(true);
    expect(isEmptyToolOutput(null)).toBe(true);
    expect(isEmptyToolOutput('')).toBe(true);
    expect(isEmptyToolOutput('   \n ')).toBe(true);
    expect(isEmptyToolOutput([])).toBe(true);
    expect(isEmptyToolOutput('ok')).toBe(false);
    expect(isEmptyToolOutput([{ type: 'text', text: 'ok' }])).toBe(false);
    expect(isEmptyToolOutput({ any: 'thing' })).toBe(false);
  });

  it('warns on non-connected MCP servers reported in system/init', () => {
    const onWarning = vi.fn();
    const { ctx } = makeParserContext(onWarning);
    const parser = adapter.createOutputParser(ctx);

    parser.feedStdoutLine(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        mcp_servers: [
          { name: 'homelab-manager', status: 'connected' },
          { name: 'agentmesh-memory', status: 'failed' },
          { name: 'broken-server', status: 'pending' },
        ],
      }),
    );

    expect(onWarning).toHaveBeenCalledTimes(2);
    expect(onWarning).toHaveBeenCalledWith('Claude CLI MCP server "agentmesh-memory" status: failed');
    expect(onWarning).toHaveBeenCalledWith('Claude CLI MCP server "broken-server" status: pending');
  });

  it('ignores system/init lines without mcp_servers or fully connected servers', () => {
    const onWarning = vi.fn();
    const { ctx } = makeParserContext(onWarning);
    const parser = adapter.createOutputParser(ctx);

    parser.feedStdoutLine(JSON.stringify({ type: 'system', subtype: 'init' }));
    parser.feedStdoutLine(
      JSON.stringify({
        type: 'system',
        subtype: 'init',
        mcp_servers: [{ name: 'ok-server', status: 'connected' }],
      }),
    );

    expect(onWarning).not.toHaveBeenCalled();
  });

  it('warns when an mcp__* tool result is silently empty', () => {
    const onWarning = vi.fn();
    const { ctx, events } = makeParserContext(onWarning);
    const parser = adapter.createOutputParser(ctx);

    parser.feedStdoutLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'tc-1', name: 'mcp__homelab-manager__list_hosts' }],
        },
      }),
    );
    parser.feedStdoutLine(
      JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: [] }],
        },
      }),
    );

    expect(onWarning).toHaveBeenCalledWith(
      'MCP tool "mcp__homelab-manager__list_hosts" (tc-1) returned an empty result',
    );
    // Turn continues normally: the tool_result is still emitted as completed.
    expect(events.some((e) => e.type === 'tool_result' && e.status === 'completed')).toBe(true);
  });

  it('does not warn for non-empty MCP results or empty non-MCP results', () => {
    const onWarning = vi.fn();
    const { ctx } = makeParserContext(onWarning);
    const parser = adapter.createOutputParser(ctx);

    parser.feedStdoutLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [{ type: 'tool_use', id: 'tc-2', name: 'mcp__homelab-manager__list_hosts' }],
        },
      }),
    );
    parser.feedStdoutLine(
      JSON.stringify({
        type: 'user',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'tc-2', content: [{ type: 'text', text: 'hosts' }] }],
        },
      }),
    );
    parser.feedStdoutLine(
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tc-3', name: 'Read' }] },
      }),
    );
    parser.feedStdoutLine(
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tc-3', content: '' }] },
      }),
    );

    expect(onWarning).not.toHaveBeenCalled();
  });
});