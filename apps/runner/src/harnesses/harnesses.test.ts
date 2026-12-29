import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RunnerTurnEventSchema,
  type HarnessType,
  type RunnerTurnEvent,
} from '@agentmesh/shared';
import { isProcessAlive } from '../process/kill-tree.js';
import type { TurnExecutionRequest } from '../runner-daemon.js';
import {
  HarnessTurnExecutor,
  classifyHarnessError,
  clearAipContextWindowCache,
  clearDiscoveredModelContextWindowCache,
  extractCorruptDatabasePaths,
  isStandaloneQuotaOrRateLimitText,
  isolateCopilotEnvironment,
  quarantineCorruptCodexState,
  recordDiscoveredModelContextWindows,
  type HarnessTurnRequest,
} from './index.js';
import {
  formatPromptWithContext,
  stageProjectFiles,
  type StageSkippedFile,
} from './attachments.js';

const execFileAsync = promisify(execFile);

async function writeStubCli(
  dir: string,
  name: string,
  bodyJs: string,
): Promise<string> {
  const filename = name.endsWith('.cjs') ? name : `${name}.cjs`;
  const filePath = path.join(dir, filename);
  const content = `#!${process.execPath}\n${bodyJs}\n`;
  await fs.writeFile(filePath, content, { encoding: 'utf8', mode: 0o755 });
  await fs.chmod(filePath, 0o755);
  return filePath;
}

function makeTurnRequest(
  worktreePath: string,
  overrides: Partial<HarnessTurnRequest> = {},
): HarnessTurnRequest {
  return {
    type: 'dispatch_turn',
    requestId: 'req-1',
    sessionId: 'sess-1',
    turnId: 'turn-1',
    repoLocalPath: worktreePath,
    repoRemoteUrl: 'https://github.com/acme/repo.git',
    worktreePath,
    branchName: 'mesh/sess-1',
    baseBranch: 'main',
    harness: 'claude',
    accountId: 'acct-1',
    model: 'claude-sonnet-4-5',
    tier: 'medium',
    phase: 'implement',
    mode: 'autopilot',
    prompt: 'Implement the feature',
    attachmentPaths: [],
    runnerId: 'runner-test',
    ...overrides,
  };
}

describe('CLI Harness Adapters & HarnessTurnExecutor', () => {
  let rootDir: string;
  let binDir: string;
  let worktreeDir: string;
  let stateDir: string;

  beforeEach(async () => {
    clearAipContextWindowCache();
    clearDiscoveredModelContextWindowCache();
    rootDir = path.resolve(
      process.cwd(),
      `.test-tmp-harnesses-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    );
    binDir = path.join(rootDir, 'bin');
    worktreeDir = path.join(rootDir, 'worktree');
    stateDir = path.join(rootDir, 'state');
    await Promise.all([
      fs.mkdir(binDir, { recursive: true }),
      fs.mkdir(worktreeDir, { recursive: true }),
      fs.mkdir(stateDir, { recursive: true }),
    ]);
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('claude adapter: streams JSONL events, captures session_id & usage, passes --resume and custom ANTHROPIC_BASE_URL', async () => {
    const captureFile = path.join(rootDir, 'claude-capture.json');
    const stubBin = await writeStubCli(
      binDir,
      'fake-claude',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        argv: process.argv.slice(2),
        env: {
          ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
          ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
          CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
        },
      }));
      const lines = [
        { type: 'system', subtype: 'init', session_id: 'claude-sess-xyz' },
        {
          type: 'assistant',
          session_id: 'claude-sess-xyz',
          message: {
            content: [
              { type: 'thinking', thinking: 'Planning edits...' },
              { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'npm test' } },
              { type: 'text', text: 'All tests pass.' },
            ],
          },
        },
        {
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'tu_1', content: 'ok', is_error: false },
            ],
          },
        },
        {
          type: 'result',
          subtype: 'success',
          session_id: 'claude-sess-xyz',
          result: 'All tests pass.',
          duration_ms: 420,
          total_cost_usd: 0.0125,
          usage: {
            input_tokens: 1200,
            output_tokens: 350,
            cache_read_input_tokens: 800,
            cache_creation_input_tokens: 100,
          },
        },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubBin },
    });

    const events: RunnerTurnEvent[] = [];
    const req = makeTurnRequest(worktreeDir, {
      harness: 'claude',
      model: 'qwen3.8-flash-next',
      mode: 'autopilot',
      externalSessionId: 'prev-claude-sess',
      cliProfile: 'onprem-qwen',
      baseUrl: 'http://127.0.0.1:11434/anthropic',
      env: { ANTHROPIC_AUTH_TOKEN: 'spence-token-123' },
    });

    const result = await executor.executeTurn(
      req,
      (e) => {
        RunnerTurnEventSchema.parse(e);
        events.push(e);
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    expect(result.externalSessionId).toBe('claude-sess-xyz');
    expect(result.finalText).toBe('All tests pass.');
    expect(result.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 350,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
      estimatedCostUsd: 0.0125,
      contextBreakdown: expect.objectContaining({
        source: 'estimated',
        items: expect.any(Array),
      }),
    });

    const captured = JSON.parse(await fs.readFile(captureFile, 'utf8'));
    expect(captured.argv).toContain('-p');
    expect(captured.argv).toContain('--output-format');
    expect(captured.argv).toContain('stream-json');
    expect(captured.argv).toContain('--verbose');
    expect(captured.argv).toContain('--resume');
    expect(captured.argv).toContain('prev-claude-sess');
    expect(captured.argv).toContain('--model');
    expect(captured.argv).toContain('qwen3.8-flash-next');
    expect(captured.argv).toContain('--dangerously-skip-permissions');
    expect(captured.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:11434/anthropic');
    expect(captured.env.ANTHROPIC_AUTH_TOKEN).toBe('spence-token-123');
    expect(captured.env.CLAUDE_CONFIG_DIR).toContain(path.join('claude', 'onprem-qwen'));

    const types = events.map((e) => e.type);
    expect(types).toContain('turn_started');
    expect(types).toContain('thought_delta');
    expect(types).toContain('tool_call');
    expect(types).toContain('tool_result');
    expect(types).toContain('assistant_delta');
    expect(types).toContain('usage_recorded');
    expect(types).toContain('assistant_message');
    expect(types).toContain('turn_completed');
  });

  it('claude adapter: derives contextTokens from the last assistant step and contextWindowTokens from result.modelUsage', async () => {
    const stubBin = await writeStubCli(
      binDir,
      'fake-claude-ctx',
      `
      const lines = [
        { type: 'system', subtype: 'init', session_id: 'claude-sess-ctx' },
        {
          type: 'assistant',
          session_id: 'claude-sess-ctx',
          message: {
            content: [{ type: 'text', text: 'Step one.' }],
            usage: {
              input_tokens: 1000,
              output_tokens: 120,
              cache_read_input_tokens: 30000,
              cache_creation_input_tokens: 2000,
            },
          },
        },
        {
          type: 'assistant',
          session_id: 'claude-sess-ctx',
          message: {
            content: [{ type: 'text', text: 'Step two.' }],
            usage: {
              input_tokens: 500,
              output_tokens: 180,
              cache_read_input_tokens: 34500,
              cache_creation_input_tokens: 0,
            },
          },
        },
        {
          type: 'result',
          subtype: 'success',
          session_id: 'claude-sess-ctx',
          result: 'Step two.',
          duration_ms: 900,
          total_cost_usd: 0.02,
          usage: {
            input_tokens: 1500,
            output_tokens: 300,
            cache_read_input_tokens: 64500,
            cache_creation_input_tokens: 2000,
          },
          modelUsage: {
            'claude-sonnet-4-5': {
              inputTokens: 1500,
              outputTokens: 300,
              cacheReadInputTokens: 64500,
              cacheCreationInputTokens: 2000,
              contextWindow: 200000,
            },
          },
        },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubBin },
    });

    const events: RunnerTurnEvent[] = [];
    const req = makeTurnRequest(worktreeDir, { harness: 'claude' });

    const result = await executor.executeTurn(
      req,
      (e) => {
        RunnerTurnEventSchema.parse(e);
        events.push(e);
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    // Aggregate turn usage from `result.usage`, but context fill from the LAST assistant step
    // (500 + 34500 + 0 = 35000), plus the harness-reported context window.
    expect(result.usage).toEqual({
      inputTokens: 1500,
      outputTokens: 300,
      cacheReadTokens: 64500,
      cacheWriteTokens: 2000,
      estimatedCostUsd: 0.02,
      contextTokens: 35000,
      contextWindowTokens: 200000,
      contextBreakdown: expect.objectContaining({
        source: 'estimated',
        items: expect.any(Array),
      }),
    });

    const usageEvents = events.filter((e) => e.type === 'usage_recorded');
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]).toMatchObject({ contextTokens: 35000, contextWindowTokens: 200000 });
  });

  it('codex adapter: parses thread.started, item.completed, turn.completed and passes resume + OPENAI_BASE_URL', async () => {
    const captureFile = path.join(rootDir, 'codex-capture.json');
    const stubBin = await writeStubCli(
      binDir,
      'fake-codex',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        argv: process.argv.slice(2),
        env: {
          OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
          OPENAI_API_KEY: process.env.OPENAI_API_KEY,
          CODEX_HOME: process.env.CODEX_HOME,
        },
      }));
      const lines = [
        { type: 'thread.started', thread_id: 'thr_codex_999' },
        { type: 'turn.started' },
        { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'Checking repo status' } },
        { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'git status', status: 'in_progress' } },
        { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'git status', aggregated_output: 'clean', exit_code: 0, status: 'completed' } },
        { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Codex finished cleanly.' } },
        { type: 'turn.completed', usage: { input_tokens: 900, cached_input_tokens: 200, output_tokens: 150 } },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubBin },
    });

    const events: RunnerTurnEvent[] = [];
    const req = makeTurnRequest(worktreeDir, {
      harness: 'codex',
      model: 'gpt-5.3-codex',
      externalSessionId: 'thr_old_1',
      cliProfile: 'codex-work',
      baseUrl: 'http://127.0.0.1:11434/v1',
      env: { OPENAI_API_KEY: 'sk-local-key' },
    });

    const result = await executor.executeTurn(
      req,
      (e) => {
        RunnerTurnEventSchema.parse(e);
        events.push(e);
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    expect(result.externalSessionId).toBe('thr_codex_999');
    expect(result.finalText).toBe('Codex finished cleanly.');
    expect(result.usage).toEqual({
      inputTokens: 900,
      outputTokens: 150,
      cacheReadTokens: 200,
      cacheWriteTokens: 0,
      estimatedCostUsd: 0,
      // Multi-step tool turn without explicit context_tokens leaves contextTokens undefined
      contextBreakdown: expect.objectContaining({
        source: 'estimated',
        items: expect.any(Array),
      }),
    });

    const captured = JSON.parse(await fs.readFile(captureFile, 'utf8'));
    expect(captured.argv.slice(0, 7)).toEqual([
      'exec',
      '--json',
      '-m',
      'gpt-5.3-codex',
      '--dangerously-bypass-approvals-and-sandbox',
      'resume',
      'thr_old_1',
    ]);
    expect(captured.argv).not.toContain('--full-auto');
    expect(captured.env.OPENAI_BASE_URL).toBe('http://127.0.0.1:11434/v1');
    expect(captured.env.OPENAI_API_KEY).toBe('sk-local-key');
    expect(captured.env.CODEX_HOME).toContain(path.join('codex', 'codex-work'));

    const toolCall = events.find((e) => e.type === 'tool_call');
    const toolResult = events.find((e) => e.type === 'tool_result');
    expect(toolCall?.type === 'tool_call' && toolCall.toolName).toBe('command_execution');
    expect(toolResult?.type === 'tool_result' && toolResult.status).toBe('completed');
  });

  it('copilot adapter: strips GH_TOKEN/GITHUB_TOKEN & classic ghp_ PATs, injects only Copilot OAuth token, and parses JSONL stream', async () => {
    const captureFile = path.join(rootDir, 'copilot-capture.json');
    const stubBin = await writeStubCli(
      binDir,
      'fake-copilot',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        argv: process.argv.slice(2),
        env: {
          GH_TOKEN: process.env.GH_TOKEN ?? null,
          GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
          COPILOT_GITHUB_TOKEN: process.env.COPILOT_GITHUB_TOKEN ?? null,
          AGENTMESH_PERSONA_GITHUB_TOKEN: process.env.AGENTMESH_PERSONA_GITHUB_TOKEN ?? null,
          COPILOT_HOME: process.env.COPILOT_HOME ?? null,
        },
      }));
      const lines = [
        { type: 'session.start', data: { sessionId: 'cop-sess-42' } },
        { type: 'assistant.reasoning_delta', data: { deltaContent: 'Analyzing diff...' } },
        { type: 'tool.execution_start', data: { toolCallId: 'tc_1', toolName: 'view', arguments: { path: 'README.md' } } },
        { type: 'tool.execution_complete', data: { toolCallId: 'tc_1', toolName: 'view', success: true, result: '# Repo' } },
        { type: 'assistant.message_delta', data: { deltaContent: 'Hello ' } },
        { type: 'assistant.message_delta', data: { deltaContent: 'from Copilot!' } },
        { type: 'result', data: { usage: { inputTokens: 400, outputTokens: 80, cacheReadTokens: 50 } } },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { copilot: stubBin },
      baseEnv: {
        ...process.env,
        GH_TOKEN: 'ghp_classic_pat_must_never_leak',
        GITHUB_TOKEN: 'ghp_another_classic_pat',
        COPILOT_GITHUB_TOKEN: 'ghp_poisoned_classic_pat',
      },
    });

    const events: RunnerTurnEvent[] = [];
    const req = makeTurnRequest(worktreeDir, {
      harness: 'copilot',
      model: 'claude-sonnet-4.5',
      mode: 'autopilot',
      externalSessionId: 'cop-prev-1',
      cliProfile: 'copilot-pro',
      env: {
        COPILOT_OAUTH_TOKEN: 'gho_valid_copilot_oauth_token_123',
      },
    });

    const result = await executor.executeTurn(
      req,
      (e) => {
        RunnerTurnEventSchema.parse(e);
        events.push(e);
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    expect(result.externalSessionId).toBe('cop-sess-42');
    expect(result.finalText).toBe('Hello from Copilot!');
    expect(result.usage?.inputTokens).toBe(400);
    expect(result.usage?.outputTokens).toBe(80);

    const captured = JSON.parse(await fs.readFile(captureFile, 'utf8'));
    // Auth isolation verification
    expect(captured.env.GH_TOKEN).toBeNull();
    expect(captured.env.GITHUB_TOKEN).toBeNull();
    expect(captured.env.COPILOT_GITHUB_TOKEN).toBe('gho_valid_copilot_oauth_token_123');
    expect(captured.env.AGENTMESH_PERSONA_GITHUB_TOKEN).toBe('ghp_classic_pat_must_never_leak');
    expect(captured.env.COPILOT_HOME).toContain(path.join('copilot', 'copilot-pro'));

    // Flags verification
    expect(captured.argv).toContain('--resume');
    expect(captured.argv).toContain('cop-prev-1');
    expect(captured.argv).toContain('--model');
    expect(captured.argv).toContain('claude-sonnet-4.5');
    expect(captured.argv).toContain('--allow-all');
    expect(captured.argv).toContain('--autopilot');

    // Also verify isolateCopilotEnvironment strips poisoned classic PAT when no OAuth token is present
    const strippedEnv = await isolateCopilotEnvironment({
      baseEnv: {
        GH_TOKEN: 'ghp_repo_pat',
        GITHUB_TOKEN: 'ghp_repo_pat',
        COPILOT_GITHUB_TOKEN: 'ghp_repo_pat',
      },
      stateRoot: stateDir,
    });
    expect(strippedEnv.GH_TOKEN).toBeUndefined();
    expect(strippedEnv.GITHUB_TOKEN).toBeUndefined();
    expect(strippedEnv.COPILOT_GITHUB_TOKEN).toBeUndefined();
  });

  it('agy adapter: isolates XDG_CONFIG_HOME/HOME under STATE_ROOT, passes --resume & OAuth token, and parses stream-json', async () => {
    const captureFile = path.join(rootDir, 'agy-capture.json');
    const stubBin = await writeStubCli(
      binDir,
      'fake-agy',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        argv: process.argv.slice(2),
        env: {
          ANTIGRAVITY_OAUTH_TOKEN: process.env.ANTIGRAVITY_OAUTH_TOKEN ?? null,
          XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
          HOME: process.env.HOME ?? null,
        },
      }));
      const lines = [
        { event: 'init', conversation_id: 'agy-conv-777' },
        { event: 'step_update', step_update: { step_type: 'agent_response', thinking_delta: 'Thinking in agy...' } },
        { event: 'step_update', step_update: { step_type: 'tool', step_id: 'st-1', tool_name: 'read_file', state: 'RUNNING', tool_info: { parameters: { path: 'src/app.ts' } } } },
        { event: 'step_update', step_update: { step_type: 'tool', step_id: 'st-1', tool_name: 'read_file', state: 'DONE', tool_info: { output: 'export const x = 1;' } } },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Agy completed the task.', state: 'DONE', usage: { input_tokens: 550, output_tokens: 120 } } },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
    });

    const events: RunnerTurnEvent[] = [];
    const req = makeTurnRequest(worktreeDir, {
      harness: 'agy',
      model: 'gemini-3-pro',
      externalSessionId: 'agy-conv-old',
      cliProfile: 'agy-account-2',
      env: { ANTIGRAVITY_OAUTH_TOKEN: 'agy-oauth-secret' },
    });

    const result = await executor.executeTurn(
      req,
      (e) => {
        RunnerTurnEventSchema.parse(e);
        events.push(e);
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    expect(result.externalSessionId).toBe('agy-conv-777');
    expect(result.finalText).toBe('Agy completed the task.');
    expect(result.usage?.inputTokens).toBe(550);
    expect(result.usage?.outputTokens).toBe(120);

    const captured = JSON.parse(await fs.readFile(captureFile, 'utf8'));
    expect(captured.argv).toContain('--resume');
    expect(captured.argv).toContain('agy-conv-old');
    expect(captured.argv).toContain('--model');
    expect(captured.argv).toContain('gemini-3-pro');
    expect(captured.argv).toContain('--output-format');
    expect(captured.argv).toContain('stream-json');
    expect(captured.env.ANTIGRAVITY_OAUTH_TOKEN).toBe('agy-oauth-secret');
    expect(captured.env.XDG_CONFIG_HOME).toContain(path.join(stateDir, 'agy', 'agy-account-2'));
    expect(captured.env.HOME).toContain(path.join(stateDir, 'agy', 'agy-account-2'));
    expect(events.some((e) => e.type === 'thought_delta')).toBe(true);
    expect(events.some((e) => e.type === 'tool_call')).toBe(true);
    expect(events.some((e) => e.type === 'tool_result')).toBe(true);
    expect(events.some((e) => e.type === 'usage_recorded')).toBe(true);
  });

  it('agy adapter: inherits default HOME and XDG_CONFIG_HOME when cliProfile is not set', async () => {
    const adapter = new HarnessTurnExecutor({
      stateRoot: stateDir,
      baseEnv: {
        ...process.env,
        HOME: '/root',
        XDG_CONFIG_HOME: '/root/.config',
      },
    }).getAdapter('agy');

    const invocation = await adapter.buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'agy',
        accountId: 'acct-default-agy',
        model: 'gemini-3-pro',
        cliProfile: undefined,
      }),
      prompt: 'Hello agy',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {
        HOME: '/root',
        XDG_CONFIG_HOME: '/root/.config',
      },
    });

    expect(invocation.env.HOME).toBe('/root');
    expect(invocation.env.XDG_CONFIG_HOME).toBe('/root/.config');
  });

  it('agy adapter: enforces read-only plan mode for interactive/grill_me, correlates tool updates without step_id, and fails empty turn after tool failure', async () => {
    const adapter = new HarnessTurnExecutor({ stateRoot: stateDir }).getAdapter('agy');
    const interactiveInv = await adapter.buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'agy',
        mode: 'interactive',
        model: 'gemini-pro-orchestrator-neon',
      }),
      prompt: 'Check k8s',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(interactiveInv.args).toContain('--mode');
    expect(interactiveInv.args).toContain('plan');
    expect(interactiveInv.args).toContain('--dangerously-skip-permissions');
    expect(interactiveInv.args).not.toContain('accept-edits');

    const grillInv = await adapter.buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'agy',
        mode: 'grill_me',
        model: 'gemini-pro-orchestrator-neon',
      }),
      prompt: 'Plan k8s',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(grillInv.args).toContain('--mode');
    expect(grillInv.args).toContain('plan');
    expect(grillInv.args).toContain('--dangerously-skip-permissions');

    const autopilotInv = await adapter.buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'agy',
        mode: 'autopilot',
        model: 'gemini-pro-orchestrator-neon',
      }),
      prompt: 'Apply k8s',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(autopilotInv.args).toContain('--mode');
    expect(autopilotInv.args).toContain('accept-edits');
    expect(autopilotInv.args).toContain('--dangerously-skip-permissions');

    const stubAgy = await writeStubCli(
      binDir,
      'fake-agy-no-step-id',
      `
      const lines = [
        { event: 'init', conversation_id: 'agy-conv-err' },
        { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', state: 'RUNNING', tool_info: { parameters: { CommandLine: 'kubectl get pods' } } } },
        { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', state: 'RUNNING', tool_info: { parameters: { CommandLine: 'ls -la' } } } },
        { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', state: 'FAILED', error_message: 'permission check failed', tool_info: {} } },
        { event: 'step_update', step_update: { step_type: 'tool', tool_name: 'run_command', state: 'CANCELED', tool_info: {} } },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubAgy },
    });

    const events: RunnerTurnEvent[] = [];
    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'agy',
        mode: 'interactive',
        model: 'gemini-pro-orchestrator-neon',
      }),
      (e) => {
        RunnerTurnEventSchema.parse(e);
        events.push(e);
      },
      new AbortController().signal,
    );

    const toolCalls = events.filter((e) => e.type === 'tool_call');
    const toolResults = events.filter((e) => e.type === 'tool_result');
    expect(toolCalls).toHaveLength(2);
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]).toMatchObject({
      toolCallId: toolCalls[0]?.type === 'tool_call' ? toolCalls[0].toolCallId : '',
      status: 'failed',
      error: 'permission check failed',
    });
    expect(toolResults[1]).toMatchObject({
      toolCallId: toolCalls[1]?.type === 'tool_call' ? toolCalls[1].toolCallId : '',
      status: 'failed',
      error: 'Tool execution canceled',
    });
    expect(res.status).toBe('failed');
    expect(res.error).toContain('Turn ended without a response after tool failure');
    expect(res.error).toContain('permission check failed');

    // Verify nested tool_info.error.message and nested result.denied_actions / usage extraction
    const stubAgyNested = await writeStubCli(
      binDir,
      'fake-agy-nested-error',
      `
      const lines = [
        { event: 'init', conversation_id: 'agy-conv-nested' },
        { event: 'step_update', step_update: { step_index: 2, step_type: 'tool', tool_name: 'run_command', state: 'ACTIVE', tool_info: { parameters: { CommandLine: 'git status' } } } },
        { event: 'step_update', step_update: { step_index: 2, step_type: 'tool', tool_name: 'run_command', state: 'ERROR', tool_info: { error: { type: 'TOOL_ERROR', message: 'user denied permission to run command: git status' } } } },
        { event: 'result', result: { conversation_id: 'agy-conv-nested', status: 'SUCCESS', response: '', usage: { input_tokens: 100, output_tokens: 20 }, denied_actions: [{ action: 'command', display_name: 'Bash' }] } },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
      `,
    );

    const nestedExecutor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubAgyNested },
    });
    const nestedEvents: RunnerTurnEvent[] = [];
    const nestedRes = await nestedExecutor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'agy',
        mode: 'grill_me',
        model: 'gemini-4-hydrogen-high',
      }),
      (e) => {
        RunnerTurnEventSchema.parse(e);
        nestedEvents.push(e);
      },
      new AbortController().signal,
    );
    expect(nestedRes.status).toBe('failed');
    expect(nestedRes.usage?.inputTokens).toBe(100);
    expect(nestedRes.error).toContain('Agy denied permission for Bash in headless mode');
    const nestedToolRes = nestedEvents.find((e) => e.type === 'tool_result');
    expect(nestedToolRes).toMatchObject({
      type: 'tool_result',
      status: 'failed',
      error: 'user denied permission to run command: git status',
    });
  });

  it('classifies HTTP 503, 429, quota_exhausted, companion_offline, and 401 auth_failed errors accurately', async () => {
    const stub503 = await writeStubCli(
      binDir,
      'fail-503',
      `process.stderr.write('Error: HTTP 503 Service Unavailable - upstream overloaded\\n'); process.exit(1);`,
    );
    const stub429 = await writeStubCli(
      binDir,
      'fail-429',
      `process.stderr.write('API Error 429 Too Many Requests: rate_limit_exceeded\\n'); process.exit(1);`,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stub503, codex: stub429 },
    });

    const events503: RunnerTurnEvent[] = [];
    const res503 = await executor.executeTurn(
      makeTurnRequest(worktreeDir, { harness: 'claude' }),
      (e) => events503.push(e),
      new AbortController().signal,
    );
    expect(res503.status).toBe('failed');
    expect(res503.errorCode).toBe('service_unavailable');
    expect(res503.httpStatus).toBe(503);
    expect(
      events503.some(
        (e) => e.type === 'turn_failed' && e.errorCode === 'service_unavailable' && e.httpStatus === 503,
      ),
    ).toBe(true);

    const res429 = await executor.executeTurn(
      makeTurnRequest(worktreeDir, { harness: 'codex' }),
      () => {},
      new AbortController().signal,
    );
    expect(res429.status).toBe('failed');
    expect(res429.errorCode).toBe('rate_limited');
    expect(res429.httpStatus).toBe(429);

    // Direct classifier checks for companion_offline, quota_exhausted, auth_failed
    expect(
      classifyHarnessError({
        exitCode: 1,
        signal: null,
        aborted: false,
        stderr: 'fetch failed: connect ECONNREFUSED 127.0.0.1:11434',
        stdout: '',
        baseUrl: 'http://127.0.0.1:11434/v1',
      }),
    ).toMatchObject({ errorCode: 'companion_offline', httpStatus: 503, retryable: true });

    expect(
      classifyHarnessError({
        exitCode: 1,
        signal: null,
        aborted: false,
        stderr: 'insufficient_quota: credit balance depleted',
        stdout: '',
      }),
    ).toMatchObject({ errorCode: 'quota_exhausted', httpStatus: 429, retryable: true });

    expect(
      classifyHarnessError({
        exitCode: 1,
        signal: null,
        aborted: false,
        stderr: 'HTTP 401 Unauthorized: invalid_api_key',
        stdout: '',
      }),
    ).toMatchObject({ errorCode: 'auth_failed', httpStatus: 401, retryable: false });

    expect(
      classifyHarnessError({
        exitCode: 1,
        signal: null,
        aborted: false,
        stderr: 'aip: credential corrupt storage',
        stdout: '',
      }),
    ).toMatchObject({ errorCode: 'auth_failed', httpStatus: 401, retryable: false });
  });

  it('kills the entire subprocess tree (including grandchild) on AbortSignal cancellation', async () => {
    const childPidFile = path.join(rootDir, 'grandchild.pid');
    const stubHang = await writeStubCli(
      binDir,
      'hang-cli',
      `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      fs.writeFileSync(${JSON.stringify(childPidFile)}, String(grandchild.pid));
      process.stdout.write(JSON.stringify({ type: 'system', session_id: 'hang-1' }) + '\\n');
      setInterval(() => {}, 1000);
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubHang },
      killGraceMs: 250,
    });

    const controller = new AbortController();
    const events: RunnerTurnEvent[] = [];

    const turnPromise = executor.executeTurn(
      makeTurnRequest(worktreeDir, { harness: 'claude' }),
      (e) => events.push(e),
      controller.signal,
    );

    // Wait until grandchild PID is written
    let grandchildPid = 0;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        const raw = (await fs.readFile(childPidFile, 'utf8')).trim();
        if (raw) {
          grandchildPid = Number.parseInt(raw, 10);
          break;
        }
      } catch {
        // Keep waiting
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(grandchildPid).toBeGreaterThan(0);
    expect(isProcessAlive(grandchildPid)).toBe(true);

    controller.abort('User clicked stop');
    const result = await turnPromise;

    expect(result.status).toBe('cancelled');
    expect(result.errorCode).toBe('cancelled');
    expect(events.some((e) => e.type === 'turn_cancelled')).toBe(true);
    expect(isProcessAlive(grandchildPid)).toBe(false);
  });

  it('drops post-cancel artifact extraction and trailing events emitted while killing the subprocess', async () => {
    const stubCancelledWriter = await writeStubCli(
      binDir,
      'cancelled-spec-writer',
      `
      const fs = require('node:fs');
      const path = require('node:path');
      const specDir = path.join(process.cwd(), '.agentmesh');
      fs.mkdirSync(specDir, { recursive: true });
      fs.writeFileSync(
        path.join(specDir, 'spec.md'),
        '# Cancelled Spec\\n\\nwritten mid-turn\\n',
      );
      process.stdout.write(JSON.stringify({ type: 'system', session_id: 'cancelled-sess' }) + '\\n');
      setInterval(() => {}, 1000);
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubCancelledWriter },
      killGraceMs: 250,
    });

    const controller = new AbortController();
    const events: RunnerTurnEvent[] = [];
    const turnPromise = executor.executeTurn(
      makeTurnRequest(worktreeDir, { harness: 'claude' }),
      (e) => events.push(e),
      controller.signal,
    );

    // Wait until the stub wrote spec.md into the worktree
    const specFile = path.join(worktreeDir, '.agentmesh', 'spec.md');
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      try {
        await fs.access(specFile);
        break;
      } catch {
        // Keep waiting
      }
      await new Promise((r) => setTimeout(r, 30));
    }

    controller.abort('User clicked stop');
    const result = await turnPromise;

    expect(result.status).toBe('cancelled');
    // The terminal turn_cancelled event still goes out, but the artifact
    // extraction that runs after the kill is suppressed for cancelled turns.
    expect(events.some((e) => e.type === 'turn_cancelled')).toBe(true);
    expect(events.some((e) => e.type === 'artifact_updated')).toBe(false);
  });

  it('detects newly created & updated .agentmesh/spec.md living artifacts and emits artifact_updated', async () => {
    const stubSpecWriter = await writeStubCli(
      binDir,
      'spec-writer',
      `
      const fs = require('node:fs');
      const path = require('node:path');
      const specDir = path.join(process.cwd(), '.agentmesh');
      fs.mkdirSync(specDir, { recursive: true });
      const marker = process.env.SPEC_VERSION || 'v1';
      fs.writeFileSync(
        path.join(specDir, 'spec.md'),
        '# Checkout Flow Spec\\n\\nRevision: ' + marker + '\\n',
      );
      process.stdout.write(JSON.stringify({
        type: 'result',
        session_id: 'spec-sess',
        result: 'Updated spec ' + marker,
      }) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubSpecWriter },
    });

    const events1: RunnerTurnEvent[] = [];
    const res1 = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'claude',
        env: { SPEC_VERSION: 'v1' },
      }),
      (e) => {
        RunnerTurnEventSchema.parse(e);
        events1.push(e);
      },
      new AbortController().signal,
    );
    expect(res1.status).toBe('completed');

    const artifact1 = events1.find((e) => e.type === 'artifact_updated');
    expect(artifact1?.type).toBe('artifact_updated');
    if (artifact1?.type === 'artifact_updated') {
      expect(artifact1.kind).toBe('spec');
      expect(artifact1.title).toBe('Checkout Flow Spec');
      expect(artifact1.version).toBe(1);
      expect(artifact1.content).toContain('Revision: v1');
    }

    // Second turn modifies spec.md -> version increments to 2
    const events2: RunnerTurnEvent[] = [];
    await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'claude',
        turnId: 'turn-2',
        env: { SPEC_VERSION: 'v2' },
      }),
      (e) => events2.push(e),
      new AbortController().signal,
    );
    const artifact2 = events2.find((e) => e.type === 'artifact_updated');
    expect(artifact2?.type === 'artifact_updated' && artifact2.version).toBe(2);
    expect(artifact2?.type === 'artifact_updated' && artifact2.content).toContain('Revision: v2');
  });

  it('stages local & HTTP screenshot attachments under .agentmesh/attachments/ and excludes them from git status', async () => {
    // Initialize a real git repo in worktreeDir to verify git status stays clean
    await execFileAsync('git', ['init'], { cwd: worktreeDir });

    const localShot = path.join(rootDir, 'local-bug.png');
    await fs.writeFile(localShot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));

    // Start local HTTP server serving a second screenshot
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02]));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const remoteUrl = `http://127.0.0.1:${port}/downloads/ui-screenshot.png`;

    try {
      const promptCapture = path.join(rootDir, 'prompt-capture.txt');
      const stubBin = await writeStubCli(
        binDir,
        'attach-cli',
        `
        const fs = require('node:fs');
        fs.writeFileSync(${JSON.stringify(promptCapture)}, JSON.stringify(process.argv.slice(2)));
        process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }) + '\\n');
        `,
      );

      const executor = new HarnessTurnExecutor({
        stateRoot: stateDir,
        binaryOverrides: { codex: stubBin },
      });

      const inlineBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xaa, 0xbb]);
      const req: HarnessTurnRequest = makeTurnRequest(worktreeDir, {
        harness: 'codex' as HarnessType,
        attachmentPaths: [localShot],
        attachments: [
          { url: remoteUrl, filename: 'ui-screenshot.png' },
          {
            filename: 'pasted-inline.png',
            mimeType: 'image/png',
            contentBase64: inlineBytes.toString('base64'),
          },
        ],
      });

      const res = await executor.executeTurn(
        req as TurnExecutionRequest,
        () => {},
        new AbortController().signal,
      );
      expect(res.status).toBe('completed');

      const stagedFiles = await fs.readdir(
        path.join(worktreeDir, '.agentmesh', 'attachments'),
      );
      expect(stagedFiles).toContain('local-bug.png');
      expect(stagedFiles).toContain('ui-screenshot.png');
      expect(stagedFiles).toContain('pasted-inline.png');
      const stagedInline = await fs.readFile(
        path.join(worktreeDir, '.agentmesh', 'attachments', 'pasted-inline.png'),
      );
      expect(stagedInline.equals(inlineBytes)).toBe(true);

      // Codex receives native -i flags for image attachments AND prompt mentions staged paths
      const argv: string[] = JSON.parse(await fs.readFile(promptCapture, 'utf8'));
      expect(argv).toContain('-i');
      expect(argv.some((a) => a.includes('local-bug.png'))).toBe(true);
      expect(argv.some((a) => a.includes('ui-screenshot.png'))).toBe(true);
      expect(argv.some((a) => a.includes('pasted-inline.png'))).toBe(true);

      // Verify git status is completely clean (screenshots excluded via .git/info/exclude)
      const { stdout: gitStatus } = await execFileAsync(
        'git',
        ['status', '--porcelain'],
        { cwd: worktreeDir },
      );
      expect(gitStatus.trim()).toBe('');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('stages projectContext files under .agentmesh/project-files/, injects instructions, and clears stale files', async () => {
    await execFileAsync('git', ['init'], { cwd: worktreeDir });

    const promptCapture = path.join(rootDir, 'proj-prompt.txt');
    const stubBin = await writeStubCli(
      binDir,
      'proj-cli',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(promptCapture)}, JSON.stringify(process.argv.slice(2)));
      process.stdout.write(JSON.stringify({ type: 'result', session_id: 'proj-s1', result: 'ok' }) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubBin },
    });

    const req1 = makeTurnRequest(worktreeDir, {
      harness: 'claude',
      projectContext: {
        projectId: 'proj-1',
        projectName: 'Home Server',
        instructions: 'Always use namespace homelab.',
        files: [
          {
            filename: 'notes.md',
            contentUtf8: '# Notes\nHello',
          },
          {
            filename: 'data.bin',
            contentBase64: Buffer.from('hello-bytes').toString('base64'),
          },
        ],
      },
    } as Partial<TurnExecutionRequest>);

    const res1 = await executor.executeTurn(req1, () => {}, new AbortController().signal);
    expect(res1.status).toBe('completed');

    const projFilesDir = path.join(worktreeDir, '.agentmesh', 'project-files');
    const staged = await fs.readdir(projFilesDir);
    expect(staged.sort()).toEqual(['data.bin', 'notes.md']);
    expect(await fs.readFile(path.join(projFilesDir, 'notes.md'), 'utf8')).toBe('# Notes\nHello');
    expect(await fs.readFile(path.join(projFilesDir, 'data.bin'), 'utf8')).toBe('hello-bytes');

    const argv: string[] = JSON.parse(await fs.readFile(promptCapture, 'utf8'));
    const joinedArgv = argv.join(' ');
    expect(joinedArgv).toContain('Project Instructions (Home Server)');
    expect(joinedArgv).toContain('Always use namespace homelab.');
    expect(joinedArgv).toContain('notes.md');

    const { stdout: gitStatus } = await execFileAsync(
      'git',
      ['status', '--porcelain'],
      { cwd: worktreeDir },
    );
    expect(gitStatus.trim()).toBe('');

    // Next turn without project files removes stale .agentmesh/project-files/
    const req2 = makeTurnRequest(worktreeDir, {
      harness: 'claude',
      turnId: 'turn-proj-2',
      projectContext: {
        projectId: 'proj-1',
        projectName: 'Home Server',
        instructions: 'Always use namespace homelab.',
        files: [],
      },
    } as Partial<TurnExecutionRequest>);
    await executor.executeTurn(req2, () => {}, new AbortController().signal);
    await expect(fs.access(projFilesDir)).rejects.toThrow();
  });

  it('injects server-provided projectContext.skippedFiles into the composed prompt as a warning', async () => {
    await execFileAsync('git', ['init'], { cwd: worktreeDir });

    const promptCapture = path.join(rootDir, 'skipped-prompt.txt');
    const stubBin = await writeStubCli(
      binDir,
      'skipped-cli',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(promptCapture)}, JSON.stringify(process.argv.slice(2)));
      process.stdout.write(JSON.stringify({ type: 'result', session_id: 'skip-s1', result: 'ok' }) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubBin },
    });

    // A valid file is staged alongside a server-reported skipped file.
    const req = makeTurnRequest(worktreeDir, {
      harness: 'claude',
      projectContext: {
        projectId: 'proj-1',
        projectName: 'Home Server',
        instructions: null,
        files: [{ filename: 'notes.md', contentUtf8: '# Notes' }],
        skippedFiles: [
          { filename: 'big-spec.pdf', reason: 'exceeds max staging size (31457280 > 26214400 bytes)' },
        ],
      },
    } as Partial<TurnExecutionRequest>);

    const res = await executor.executeTurn(req, () => {}, new AbortController().signal);
    expect(res.status).toBe('completed');

    const argv: string[] = JSON.parse(await fs.readFile(promptCapture, 'utf8'));
    const joinedArgv = argv.join(' ');
    expect(joinedArgv).toContain('Project knowledge files staged on disk');
    expect(joinedArgv).toContain('notes.md');
    expect(joinedArgv).toContain('could not be staged on disk');
    expect(joinedArgv).toContain('big-spec.pdf');
    expect(joinedArgv).toContain('exceeds max staging size');
  });

  it('still warns when every selected project file was skipped (no staged files, no instructions)', async () => {
    await execFileAsync('git', ['init'], { cwd: worktreeDir });

    const promptCapture = path.join(rootDir, 'skipped-only-prompt.txt');
    const stubBin = await writeStubCli(
      binDir,
      'skipped-only-cli',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(promptCapture)}, JSON.stringify(process.argv.slice(2)));
      process.stdout.write(JSON.stringify({ type: 'result', session_id: 'skip-s2', result: 'ok' }) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubBin },
    });

    const req = makeTurnRequest(worktreeDir, {
      harness: 'claude',
      projectContext: {
        projectId: 'proj-1',
        projectName: 'Home Server',
        instructions: null,
        files: [],
        skippedFiles: [{ filename: 'missing.pdf', reason: 'file object not found in storage' }],
      },
    } as Partial<TurnExecutionRequest>);

    const res = await executor.executeTurn(req, () => {}, new AbortController().signal);
    expect(res.status).toBe('completed');

    const argv: string[] = JSON.parse(await fs.readFile(promptCapture, 'utf8'));
    const joinedArgv = argv.join(' ');
    expect(joinedArgv).not.toContain('Project knowledge files staged on disk');
    expect(joinedArgv).toContain('could not be staged on disk');
    expect(joinedArgv).toContain('missing.pdf');
    expect(joinedArgv).toContain('file object not found in storage');
  });

  it('stageProjectFiles reports missing payload/URL and failed downloads via onSkipped while staging siblings', async () => {
    const skipped: StageSkippedFile[] = [];
    const fetchImpl = vi.fn(async () => new Response('boom', { status: 500 }));

    const staged = await stageProjectFiles(
      worktreeDir,
      [
        { filename: 'good.md', contentUtf8: '# Good' },
        { filename: 'no-payload.pdf' }, // no contentBase64, contentUtf8, or url
        { filename: 'remote.pdf', url: 'https://example.com/remote.pdf' }, // download fails
      ],
      {
        fetchImpl: fetchImpl as unknown as typeof fetch,
        onSkipped: (entry) => skipped.push(entry),
      },
    );

    // The valid sibling is still staged on disk.
    expect(staged).toHaveLength(1);
    const projFilesDir = path.join(worktreeDir, '.agentmesh', 'project-files');
    expect((await fs.readdir(projFilesDir)).sort()).toEqual(['good.md']);

    // Both problematic files are reported with clear, distinct reasons.
    expect(skipped).toHaveLength(2);
    const noPayload = skipped.find((s) => s.filename === 'no-payload.pdf');
    const remote = skipped.find((s) => s.filename === 'remote.pdf');
    expect(noPayload?.reason).toContain('no file payload or download URL provided');
    expect(remote?.reason).toContain('failed to stage on disk');
    expect(remote?.reason).toContain('500');
  });

  it('formatPromptWithContext renders a skipped-project-files warning block', () => {
    const prompt = formatPromptWithContext(
      'Do the thing',
      null,
      [],
      {
        projectName: 'Home Server',
        stagedProjectFiles: [path.join(worktreeDir, '.agentmesh', 'project-files', 'notes.md')],
        skippedProjectFiles: [
          { filename: 'big.pdf', reason: 'exceeds max staging size' },
          { filename: 'gone.pdf', reason: 'file object not found in storage' },
        ],
      },
    );
    expect(prompt).toContain('Project knowledge files staged on disk');
    expect(prompt).toContain('notes.md');
    expect(prompt).toContain('could not be staged on disk');
    expect(prompt).toContain('- big.pdf: exceeds max staging size');
    expect(prompt).toContain('- gone.pdf: file object not found in storage');
    expect(prompt).toContain('Do the thing');
  });

  it('enforces consistent Plan (read-only) vs Autopilot CLI flags across all 4 harnesses', async () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });

    for (const planMode of ['grill_me', 'interactive'] as const) {
      const copilotPlan = await executor.getAdapter('copilot').buildInvocation({
        request: makeTurnRequest(worktreeDir, { harness: 'copilot', mode: planMode }),
        prompt: 'Inspect repo',
        stagedAttachments: [],
        stateRoot: stateDir,
        baseEnv: {},
      });
      expect(copilotPlan.args).toContain('--mode');
      expect(copilotPlan.args).toContain('plan');
      expect(copilotPlan.args).toContain('--allow-all-paths');
      expect(copilotPlan.args).toContain('--allow-all-urls');
      expect(copilotPlan.args).toContain('--allow-tool');
      expect(copilotPlan.args[copilotPlan.args.indexOf('--allow-tool') + 1]).toBe('shell');
      expect(copilotPlan.args).not.toContain('--allow-all');
      expect(copilotPlan.args).not.toContain('--allow-all-tools');
      expect(copilotPlan.args).not.toContain('--autopilot');

      const claudePlan = await executor.getAdapter('claude').buildInvocation({
        request: makeTurnRequest(worktreeDir, { harness: 'claude', mode: planMode }),
        prompt: 'Inspect repo',
        stagedAttachments: [],
        stateRoot: stateDir,
        baseEnv: {},
      });
      expect(claudePlan.args).toContain('--permission-mode');
      expect(claudePlan.args).toContain('plan');
      expect(claudePlan.args).not.toContain('--dangerously-skip-permissions');
      // Headless Plan Mode pre-approves web research tools even with no MCP servers staged.
      const claudeAllowedIdx = claudePlan.args.indexOf('--allowedTools');
      expect(claudeAllowedIdx).toBeGreaterThan(-1);
      expect(claudePlan.args[claudeAllowedIdx + 1]).toBe('WebFetch');
      expect(claudePlan.args[claudeAllowedIdx + 2]).toBe('WebSearch');
      expect(claudePlan.args.slice(-2)).toEqual(['--', 'Inspect repo']);

      const codexPlan = await executor.getAdapter('codex').buildInvocation({
        request: makeTurnRequest(worktreeDir, {
          harness: 'codex',
          mode: planMode,
          externalSessionId: 'thr_plan_1',
        }),
        prompt: 'Inspect repo',
        stagedAttachments: [],
        stateRoot: stateDir,
        baseEnv: {},
      });
      expect(codexPlan.args).toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(
        codexPlan.args.indexOf('--dangerously-bypass-approvals-and-sandbox'),
      ).toBeLessThan(codexPlan.args.indexOf('resume'));
      expect(codexPlan.args).not.toContain('--sandbox');
      expect(codexPlan.args).not.toContain('--full-auto');

      const codexPlanSandboxed = await executor.getAdapter('codex').buildInvocation({
        request: makeTurnRequest(worktreeDir, {
          harness: 'codex',
          mode: planMode,
          externalSessionId: 'thr_plan_sandbox_1',
          env: { CODEX_BYPASS_SANDBOX: 'false' },
        }),
        prompt: 'Inspect repo',
        stagedAttachments: [],
        stateRoot: stateDir,
        baseEnv: {},
      });
      expect(codexPlanSandboxed.args).toContain('--sandbox');
      expect(codexPlanSandboxed.args).toContain('read-only');
      expect(codexPlanSandboxed.args.indexOf('--sandbox')).toBeLessThan(
        codexPlanSandboxed.args.indexOf('resume'),
      );
      expect(codexPlanSandboxed.args).not.toContain('--full-auto');
      expect(codexPlanSandboxed.args).not.toContain(
        '--dangerously-bypass-approvals-and-sandbox',
      );

      const codexPlanBaseEnvSandboxed = await executor.getAdapter('codex').buildInvocation({
        request: makeTurnRequest(worktreeDir, {
          harness: 'codex',
          mode: planMode,
          externalSessionId: 'thr_plan_base_sandbox_1',
        }),
        prompt: 'Inspect repo',
        stagedAttachments: [],
        stateRoot: stateDir,
        baseEnv: { CODEX_BYPASS_SANDBOX: 'false' },
      });
      expect(codexPlanBaseEnvSandboxed.args).toContain('--sandbox');
      expect(codexPlanBaseEnvSandboxed.args).toContain('read-only');
      expect(codexPlanBaseEnvSandboxed.args).not.toContain(
        '--dangerously-bypass-approvals-and-sandbox',
      );

      const agyPlan = await executor.getAdapter('agy').buildInvocation({
        request: makeTurnRequest(worktreeDir, { harness: 'agy', mode: planMode }),
        prompt: 'Inspect repo',
        stagedAttachments: [],
        stateRoot: stateDir,
        baseEnv: {},
      });
      expect(agyPlan.args).toContain('--mode');
      expect(agyPlan.args).toContain('plan');
      expect(agyPlan.args).toContain('--dangerously-skip-permissions');
      expect(agyPlan.args).not.toContain('accept-edits');
    }

    const copilotAutopilot = await executor.getAdapter('copilot').buildInvocation({
      request: makeTurnRequest(worktreeDir, { harness: 'copilot', mode: 'autopilot' }),
      prompt: 'Implement',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(copilotAutopilot.args).toContain('--allow-all');
    expect(copilotAutopilot.args).toContain('--autopilot');
    expect(copilotAutopilot.args).not.toContain('--allow-tool');
    expect(copilotAutopilot.args).not.toContain('--allow-all-tools');
    expect(copilotAutopilot.args).not.toContain('--mode');

    const agyAutopilot = await executor.getAdapter('agy').buildInvocation({
      request: makeTurnRequest(worktreeDir, { harness: 'agy', mode: 'autopilot' }),
      prompt: 'Implement',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(agyAutopilot.args).toContain('--mode');
    expect(agyAutopilot.args).toContain('accept-edits');
    expect(agyAutopilot.args).toContain('--dangerously-skip-permissions');
    expect(agyAutopilot.args).not.toContain('auto');

    const codexAutopilotDefault = await executor.getAdapter('codex').buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'codex',
        mode: 'autopilot',
      }),
      prompt: 'Implement',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(codexAutopilotDefault.args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(codexAutopilotDefault.args).not.toContain('--full-auto');
    expect(codexAutopilotDefault.args).not.toContain('--sandbox');

    const codexAutopilotSandboxed = await executor.getAdapter('codex').buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'codex',
        mode: 'autopilot',
        externalSessionId: 'thr_sandbox_1',
        env: { CODEX_BYPASS_SANDBOX: 'false' },
      }),
      prompt: 'Implement',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(codexAutopilotSandboxed.args).toContain('--sandbox');
    expect(codexAutopilotSandboxed.args).toContain('workspace-write');
    expect(codexAutopilotSandboxed.args.indexOf('--sandbox')).toBeLessThan(
      codexAutopilotSandboxed.args.indexOf('resume'),
    );
    expect(codexAutopilotSandboxed.args).not.toContain('--full-auto');
    expect(codexAutopilotSandboxed.args).not.toContain(
      '--dangerously-bypass-approvals-and-sandbox',
    );

    const codexAutopilotBypass = await executor.getAdapter('codex').buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'codex',
        mode: 'autopilot',
        env: { CODEX_BYPASS_SANDBOX: 'true' },
      }),
      prompt: 'Implement',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(codexAutopilotBypass.args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(codexAutopilotBypass.args).not.toContain('--sandbox');
  });

  it('separates multi-step turns cleanly and returns only the clean post-tool final reply across all 4 harnesses', async () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });

    // 1. Copilot: delta narration -> tool -> delta narration -> tool -> non-delta assistant.message + consecutive step
    {
      const events: RunnerTurnEvent[] = [];
      const parser = executor.getAdapter('copilot').createOutputParser({
        request: makeTurnRequest(worktreeDir, { harness: 'copilot' }),
        emit: (e) => events.push(e),
        messageId: 'msg-cop-1',
      });
      const lines = [
        { type: 'assistant.message_delta', data: { deltaContent: 'Checking the API.' } },
        { type: 'assistant.message', data: { content: 'Checking the API.' } },
        { type: 'tool.execution_start', data: { toolCallId: 't1', toolName: 'view', arguments: { path: 'a.ts' } } },
        { type: 'tool.execution_complete', data: { toolCallId: 't1', toolName: 'view', success: true, result: 'ok' } },
        { type: 'assistant.message_delta', data: { deltaContent: 'Now checking tests.' } },
        { type: 'tool.execution_start', data: { toolCallId: 't2', toolName: 'bash', arguments: { cmd: 'npm test' } } },
        { type: 'tool.execution_complete', data: { toolCallId: 't2', toolName: 'bash', success: true, result: 'pass' } },
        { type: 'assistant.message', data: { content: 'Got it, tests pass.' } },
        { type: 'assistant.message_delta', data: { deltaContent: 'Ready to ship.' } },
        { type: 'assistant.message', data: { content: 'Ready to ship.' } },
      ];
      for (const l of lines) parser.feedStdoutLine(JSON.stringify(l));
      const summary = parser.finalize(0, null);

      expect(summary.finalText).toBe('Got it, tests pass.\n\nReady to ship.');
      const streamed = events
        .filter((e) => e.type === 'assistant_delta')
        .map((e) => e.delta)
        .join('');
      expect(streamed).toContain('Got it, tests pass.\n\nReady to ship.');
      expect(streamed).not.toContain('pass.Ready');
    }

    // 2. Claude: streamed narration -> tool_use -> non-streamed narration -> tool_use -> final reply
    {
      const events: RunnerTurnEvent[] = [];
      const parser = executor.getAdapter('claude').createOutputParser({
        request: makeTurnRequest(worktreeDir, { harness: 'claude' }),
        emit: (e) => events.push(e),
        messageId: 'msg-claude-1',
      });
      const lines = [
        { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Inspecting files.' } } },
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Inspecting files.' },
              { type: 'tool_use', id: 'tu1', name: 'Read', input: { path: 'x.ts' } },
            ],
          },
        },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } },
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Running build now.' },
              { type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'npm run build' } },
            ],
          },
        },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', content: 'built' }] } },
        {
          type: 'assistant',
          message: {
            content: [{ type: 'text', text: 'Build succeeded cleanly.' }],
          },
        },
      ];
      for (const l of lines) parser.feedStdoutLine(JSON.stringify(l));
      const summary = parser.finalize(0, null);
      expect(summary.finalText).toBe('Build succeeded cleanly.');
    }

    // 3. Codex: narration -> tool -> narration -> tool -> two consecutive final messages
    {
      const events: RunnerTurnEvent[] = [];
      const parser = executor.getAdapter('codex').createOutputParser({
        request: makeTurnRequest(worktreeDir, { harness: 'codex' }),
        emit: (e) => events.push(e),
        messageId: 'msg-codex-1',
      });
      const lines = [
        { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Checking git diff.' } },
        { type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'git diff' } },
        { type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'git diff', exit_code: 0, status: 'completed' } },
        { type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'Running unit tests.' } },
        { type: 'item.started', item: { id: 'c2', type: 'command_execution', command: 'npm test' } },
        { type: 'item.completed', item: { id: 'c2', type: 'command_execution', command: 'npm test', exit_code: 0, status: 'completed' } },
        { type: 'item.completed', item: { id: 'm3', type: 'agent_message', text: 'All tests passed.' } },
        { type: 'item.completed', item: { id: 'm4', type: 'agent_message', text: 'No regressions found.' } },
      ];
      for (const l of lines) parser.feedStdoutLine(JSON.stringify(l));
      const summary = parser.finalize(0, null);
      expect(summary.finalText).toBe('All tests passed.\n\nNo regressions found.');
    }

    // 4. Agy: narration -> tool -> narration -> tool -> final reply + fallback when no text follows final tool
    {
      const parser = executor.getAdapter('agy').createOutputParser({
        request: makeTurnRequest(worktreeDir, { harness: 'agy' }),
        emit: () => {},
        messageId: 'msg-agy-1',
      });
      const lines = [
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Opening file.', state: 'DONE' } },
        { event: 'step_update', step_update: { step_type: 'tool', step_id: 's1', tool_name: 'read_file', state: 'RUNNING', tool_info: {} } },
        { event: 'step_update', step_update: { step_type: 'tool', step_id: 's1', tool_name: 'read_file', state: 'DONE', tool_info: { output: 'ok' } } },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Editing config.', state: 'DONE' } },
        { event: 'step_update', step_update: { step_type: 'tool', step_id: 's2', tool_name: 'edit_file', state: 'RUNNING', tool_info: {} } },
        { event: 'step_update', step_update: { step_type: 'tool', step_id: 's2', tool_name: 'edit_file', state: 'DONE', tool_info: { output: 'ok' } } },
        { event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'Config updated.', state: 'DONE' } },
      ];
      for (const l of lines) parser.feedStdoutLine(JSON.stringify(l));
      expect(parser.finalize(0, null).finalText).toBe('Config updated.');

      // Fallback to last non-empty step when no text follows the final tool
      const fallbackParser = executor.getAdapter('agy').createOutputParser({
        request: makeTurnRequest(worktreeDir, { harness: 'agy' }),
        emit: () => {},
        messageId: 'msg-agy-2',
      });
      for (const l of lines.slice(0, 6)) fallbackParser.feedStdoutLine(JSON.stringify(l));
      expect(fallbackParser.finalize(0, null).finalText).toBe('Editing config.');
    }
  });

  it('wraps Plan (grill_me) prompts with design-tree interview instructions and captures inline <agentmesh_artifact> & Copilot session-state plan.md', async () => {
    const capturedArgvPath = path.join(rootDir, 'plan-argv.json');
    const stubPlanCli = await writeStubCli(
      binDir,
      'plan-cli',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(capturedArgvPath)}, JSON.stringify(process.argv.slice(2)));
      process.stdout.write(JSON.stringify({
        type: 'assistant.message',
        sessionId: 'cop-sess-plan-1',
        data: {
          content: 'Plan ready.\\n\\n<agentmesh_artifact name="plan.md">\\n# Quota Plan\\nStep 1\\n</agentmesh_artifact>'
        }
      }) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { copilot: stubPlanCli },
    });

    const events: RunnerTurnEvent[] = [];
    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'copilot',
        mode: 'grill_me',
        phase: 'grill_me',
        prompt: 'Show remaining quota',
      }),
      (e) => events.push(e),
      new AbortController().signal,
    );

    expect(res.status).toBe('completed');
    expect(res.finalText).toBe('Plan ready.');

    const argv: string[] = JSON.parse(await fs.readFile(capturedArgvPath, 'utf8'));
    const sentPrompt = argv[argv.indexOf('-p') + 1] ?? '';
    expect(sentPrompt).toContain('AgentMesh Plan Mode (grill-me)');
    expect(sentPrompt).toContain('Do NOT call ask_user');
    expect(sentPrompt).toContain('Show remaining quota');

    const artifactEv = events.find((e) => e.type === 'artifact_updated');
    expect(artifactEv).toMatchObject({
      type: 'artifact_updated',
      kind: 'plan',
      title: 'plan.md',
      content: '# Quota Plan\nStep 1',
    });

    // Verify Chat/Autopilot mode does NOT prepend grill-me prompt
    await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'copilot',
        mode: 'autopilot',
        phase: 'chat',
        prompt: 'Quick question',
      }),
      () => {},
      new AbortController().signal,
    );
    const chatArgv: string[] = JSON.parse(await fs.readFile(capturedArgvPath, 'utf8'));
    const chatPrompt = chatArgv[chatArgv.indexOf('-p') + 1] ?? '';
    expect(chatPrompt).not.toContain('AgentMesh Plan Mode (grill-me)');
    expect(chatPrompt).toBe('Quick question');
  });

  it('syncs fresh agy brain plan.md/spec.md artifacts, skips stale/unrelated files, and lets inline artifacts take precedence', async () => {
    const agyHome = path.join(rootDir, 'agy-home');
    const brainDir = path.join(agyHome, '.gemini', 'antigravity-cli', 'brain', 'agy-conv-sync');
    await fs.mkdir(brainDir, { recursive: true });

    // Stale plan file (should be ignored)
    const stalePlanPath = path.join(brainDir, 'plan.md');
    await fs.writeFile(stalePlanPath, '# Stale Plan', 'utf8');
    const oldTime = new Date(Date.now() - 60_000);
    await fs.utimes(stalePlanPath, oldTime, oldTime);

    // Unrelated markdown file (should be ignored)
    await fs.writeFile(path.join(brainDir, 'walkthrough.md'), '# Walkthrough', 'utf8');

    const stubAgy = await writeStubCli(
      binDir,
      'fake-agy-brain-sync',
      `
      const fs = require('node:fs');
      const path = require('node:path');
      const dir = ${JSON.stringify(brainDir)};
      fs.writeFileSync(path.join(dir, 'design_spec.md'), '# Fresh Spec\\nDetails here.', 'utf8');
      process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'agy-conv-sync' }) + '\\n');
      process.stdout.write(JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'agy-conv-sync',
          status: 'SUCCESS',
          response: 'Done.\\n\\n<agentmesh_artifact name="plan.md">\\n# Inline Plan\\nWins.\\n</agentmesh_artifact>',
        },
      }) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubAgy },
      baseEnv: {
        ...process.env,
        HOME: agyHome,
        AGENTMESH_AUTH_SYNC: 'false',
        AGENTMESH_AGY_TRANSPORT: 'stream-json',
      },
    });

    const events: RunnerTurnEvent[] = [];
    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'agy',
        mode: 'plan',
        phase: 'grill_me',
        env: { HOME: agyHome, AGENTMESH_AGY_TRANSPORT: 'stream-json' },
      }),
      (e) => events.push(e),
      new AbortController().signal,
    );

    expect(res.status).toBe('completed');
    const artifacts = events.filter((e) => e.type === 'artifact_updated');
    expect(artifacts).toHaveLength(2);
    expect(artifacts.find((a) => a.kind === 'plan')).toMatchObject({
      title: 'plan.md',
      content: '# Inline Plan\nWins.',
    });
    expect(artifacts.find((a) => a.kind === 'spec')).toMatchObject({
      title: 'spec.md',
      content: '# Fresh Spec\nDetails here.',
    });
  });

  it('classifies missing native conversation/session errors as session_not_found only when resuming', () => {
    const agyMissing = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: '',
      stdout: '',
      parsedError: 'conversation "9c1f7608-b63c-4a20-9918-7c9cea3bc1c5" not found',
      resumingSessionId: '9c1f7608-b63c-4a20-9918-7c9cea3bc1c5',
    });
    expect(agyMissing.errorCode).toBe('session_not_found');
    expect(agyMissing.retryable).toBe(true);

    const claudeMissing = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'No conversation found with session ID: abc-123',
      stdout: '',
      resumingSessionId: 'abc-123',
    });
    expect(claudeMissing.errorCode).toBe('session_not_found');

    const codexMissing = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'no rollout found for thread thread-42',
      stdout: '',
      resumingSessionId: 'thread-42',
    });
    expect(codexMissing.errorCode).toBe('session_not_found');

    const copilotMissing = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'Error: could not find session sess-xyz',
      stdout: '',
      resumingSessionId: 'sess-xyz',
    });
    expect(copilotMissing.errorCode).toBe('session_not_found');

    // Copilot CLI reports vault-wiped session state as unloadable/corrupted
    const copilotCorrupt = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr:
        "Error: Session '9d2005a0-1234-4abc-9def-0123456789ab' was found but could not be loaded. Error: Session file is corrupted or incompatible",
      stdout: '',
      resumingSessionId: '9d2005a0-1234-4abc-9def-0123456789ab',
    });
    expect(copilotCorrupt.errorCode).toBe('session_not_found');
    expect(copilotCorrupt.retryable).toBe(true);

    const copilotCorruptStandalone = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'Error: Session file is corrupted or incompatible',
      stdout: '',
      resumingSessionId: '9d2005a0',
    });
    expect(copilotCorruptStandalone.errorCode).toBe('session_not_found');

    // Without resumingSessionId, generic process error is preserved
    const nonResuming = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'conversation "foo" not found',
      stdout: '',
    });
    expect(nonResuming.errorCode).toBe('process_error');

    // Corrupted-session text without a resume target is NOT misclassified
    const nonResumingCorrupt = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr:
        "Error: Session 'abc' was found but could not be loaded. Error: Session file is corrupted or incompatible",
      stdout: '',
    });
    expect(nonResumingCorrupt.errorCode).toBe('process_error');
  });

  it('classifies VRAM/KV-cache exhaustion and context-overflow 400 errors as retryable vram_exhausted / context_overflow', () => {
    const strataVram = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: '',
      stdout: '',
      parsedError:
        'API Error: 400 not enough VRAM to grow the attention cache to 180224 rows (550 MiB more needed; free VRAM: 210 MiB)',
    });
    expect(strataVram.errorCode).toBe('vram_exhausted');
    expect(strataVram.httpStatus).toBe(400);
    expect(strataVram.retryable).toBe(true);

    const cudaOom = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'RuntimeError: CUDA out of memory. Tried to allocate 2.00 GiB',
      stdout: '',
    });
    expect(cudaOom.errorCode).toBe('vram_exhausted');
    expect(cudaOom.retryable).toBe(true);

    const kvCacheFull = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'llama_cache: kv cache is full and cannot grow further',
      stdout: '',
    });
    expect(kvCacheFull.errorCode).toBe('vram_exhausted');

    const anthropicOverflow = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: '',
      stdout: '',
      parsedError:
        'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 213992 tokens > 200000 maximum"}}',
    });
    expect(anthropicOverflow.errorCode).toBe('context_overflow');
    expect(anthropicOverflow.httpStatus).toBe(400);
    expect(anthropicOverflow.retryable).toBe(true);

    const openaiOverflow = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr:
        "This model's maximum context length is 128000 tokens. However, your messages resulted in 152204 tokens.",
      stdout: '',
    });
    expect(openaiOverflow.errorCode).toBe('context_overflow');
    expect(openaiOverflow.retryable).toBe(true);

    const contextLengthExceeded = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'upstream returned code: context_length_exceeded',
      stdout: '',
    });
    expect(contextLengthExceeded.errorCode).toBe('context_overflow');

    // A generic HTTP 400 (bad request, invalid tool schema, etc.) is NOT misclassified
    const generic400 = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'API Error: 400 invalid_request_error: tools[3].input_schema is malformed',
      stdout: '',
    });
    expect(generic400.errorCode).toBe('process_error');
    expect(generic400.httpStatus).toBeNull();
  });

  it('preserves leading error lines when stderr contains a CLI usage/help dump', () => {
    const classified = classifyHarnessError({
      exitCode: 2,
      signal: null,
      aborted: false,
      stdout: '',
      stderr: [
        'flag provided but not defined: -effort',
        'Usage of agy:',
        '  --model  Model for the current CLI session',
        '  --mode   Execution mode',
        'Available subcommands:',
        '  help     Show help for subcommands',
        '  install  Configure environment paths and shell settings',
        '  models   List available models',
        '  plugin   Manage plugins',
        '  plugins  Alias for plugin',
        '  update   Update CLI',
      ].join('\n'),
    });
    expect(classified.errorCode).toBe('process_error');
    expect(classified.message).toContain('flag provided but not defined: -effort');
    expect(classified.message).toContain('Usage of agy:');
    expect(classified.message).not.toContain('update   Update CLI');
  });

  it('detects standalone quota/rate-limit assistant text as quota_exhausted (429) while guarding against normal replies', () => {
    const agyQuotaNotice =
      '⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 50h21m18s.';

    expect(isStandaloneQuotaOrRateLimitText(agyQuotaNotice)).toBe(true);
    expect(isStandaloneQuotaOrRateLimitText('Error: quota exceeded for this model.')).toBe(true);
    expect(isStandaloneQuotaOrRateLimitText('Rate limit exceeded, please retry later.')).toBe(true);
    expect(isStandaloneQuotaOrRateLimitText('You are out of credits.')).toBe(true);

    // Guardrails: normal assistant replies that merely discuss quota/rate limits
    const longDiscussion = `I checked the provider status. ${'The quota reached its limit earlier today but the team resolved it. '.repeat(10)}`;
    expect(longDiscussion.length).toBeGreaterThan(600);
    expect(isStandaloneQuotaOrRateLimitText(longDiscussion)).toBe(false);

    const codeFenceReply =
      'The CLI printed this error, so I wrapped the retry:\n```text\n⚠️ Individual quota reached. Resets in 50h21m18s.\n```\nI have added handling for it now.';
    expect(isStandaloneQuotaOrRateLimitText(codeFenceReply)).toBe(false);

    const manyLines = ['Line about quota reached.', 'a', 'b', 'c', 'd', 'e', 'f'].join('\n');
    expect(isStandaloneQuotaOrRateLimitText(manyLines)).toBe(false);

    expect(isStandaloneQuotaOrRateLimitText('All tests pass.')).toBe(false);
    expect(isStandaloneQuotaOrRateLimitText(null)).toBe(false);

    // classifyHarnessError maps the standalone notice to quota_exhausted / 429 / retryable
    const classified = classifyHarnessError({
      exitCode: 0,
      signal: null,
      aborted: false,
      stderr: '',
      stdout: '',
      parsedError: agyQuotaNotice,
    });
    expect(classified.errorCode).toBe('quota_exhausted');
    expect(classified.httpStatus).toBe(429);
    expect(classified.retryable).toBe(true);
  });

  it('executeTurn fails the turn with quota_exhausted when a harness emits a standalone quota notice as assistant text and exits 0', async () => {
    const quotaNotice =
      '⚠️ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 50h21m18s.';
    await writeStubCli(
      binDir,
      'fake-claude-quota',
      `
      const lines = [
        { type: 'system', subtype: 'init', session_id: 'claude-sess-quota' },
        {
          type: 'assistant',
          session_id: 'claude-sess-quota',
          message: { content: [{ type: 'text', text: ${JSON.stringify(quotaNotice)} }] },
        },
        {
          type: 'result',
          subtype: 'success',
          session_id: 'claude-sess-quota',
          result: ${JSON.stringify(quotaNotice)},
          duration_ms: 120,
          total_cost_usd: 0,
          usage: { input_tokens: 10, output_tokens: 20 },
        },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
      process.exit(0);
      `,
    );
    const stubBin = path.join(binDir, 'fake-claude-quota.cjs');

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubBin },
    });

    const events: RunnerTurnEvent[] = [];
    const req = makeTurnRequest(worktreeDir, { harness: 'claude' });
    const result = await executor.executeTurn(
      req,
      (e) => {
        RunnerTurnEventSchema.parse(e);
        events.push(e);
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('failed');
    expect(result.errorCode).toBe('quota_exhausted');
    expect(result.httpStatus).toBe(429);
    expect(result.finalText).toBe(quotaNotice);

    const failedEvent = events.find((e) => e.type === 'turn_failed');
    expect(failedEvent).toBeDefined();
    expect(failedEvent).toMatchObject({
      errorCode: 'quota_exhausted',
      httpStatus: 429,
      retryable: true,
    });
    expect(events.some((e) => e.type === 'turn_completed')).toBe(false);
  });

  it('executeTurn does not fail a normal turn that mentions quota after tool calls', async () => {
    await writeStubCli(
      binDir,
      'fake-claude-quota-mention',
      `
      const lines = [
        { type: 'system', subtype: 'init', session_id: 'claude-sess-quota-ok' },
        {
          type: 'assistant',
          session_id: 'claude-sess-quota-ok',
          message: {
            content: [
              { type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'npm test' } },
            ],
          },
        },
        {
          type: 'user',
          session_id: 'claude-sess-quota-ok',
          message: {
            content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok', is_error: false }],
          },
        },
        {
          type: 'assistant',
          session_id: 'claude-sess-quota-ok',
          message: {
            content: [
              { type: 'text', text: 'All tests pass. I also checked the provider dashboard because the quota reached its cap yesterday, but everything is healthy now.' },
            ],
          },
        },
        {
          type: 'result',
          subtype: 'success',
          session_id: 'claude-sess-quota-ok',
          result: 'All tests pass. I also checked the provider dashboard because the quota reached its cap yesterday, but everything is healthy now.',
          duration_ms: 500,
          total_cost_usd: 0.01,
          usage: { input_tokens: 100, output_tokens: 50 },
        },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
      process.exit(0);
      `,
    );
    const stubBin = path.join(binDir, 'fake-claude-quota-mention.cjs');

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubBin },
    });

    const req = makeTurnRequest(worktreeDir, { harness: 'claude' });
    const result = await executor.executeTurn(req, () => {}, new AbortController().signal);

    expect(result.status).toBe('completed');
  });

  it('classifies Codex SQLite corruption as corrupt_state and quarantines corrupt DBs + sidecars', async () => {
    const sampleStderr = [
      '2026-12-10T21:49:19.783038Z ERROR codex_state::sqlite: SQLite quick check detected corruption database=/root/.codex/thread_history_1.sqlite',
      'Error: thread/resume: thread/resume failed: failed to list thread history: thread-store internal error: failed to access thread history: error returned from database: (code: 11) database disk image is malformed (code -32603)',
    ].join('\n');

    const classified = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: sampleStderr,
      stdout: '',
      resumingSessionId: 'thread-abc',
    });
    expect(classified.errorCode).toBe('corrupt_state');
    expect(classified.retryable).toBe(true);

    // Also classified as corrupt_state when not resuming
    const nonResuming = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: sampleStderr,
      stdout: '',
    });
    expect(nonResuming.errorCode).toBe('corrupt_state');
    expect(extractCorruptDatabasePaths(sampleStderr)).toEqual([
      '/root/.codex/thread_history_1.sqlite',
    ]);

    // End-to-end quarantine via HarnessTurnExecutor + mirror cleanup
    const fakeHome = path.join(rootDir, 'fake-home');
    const codexDir = path.join(fakeHome, '.codex');
    const pvcCodexDir = path.join(stateDir, '.codex');
    await fs.mkdir(codexDir, { recursive: true });
    await fs.mkdir(pvcCodexDir, { recursive: true });

    const corruptDb = path.join(codexDir, 'thread_history_1.sqlite');
    const pvcMirrorDb = path.join(pvcCodexDir, 'thread_history_1.sqlite');
    const authJson = path.join(codexDir, 'auth.json');

    await fs.writeFile(corruptDb, 'corrupt-bytes', 'utf8');
    await fs.writeFile(`${corruptDb}-wal`, 'wal-bytes', 'utf8');
    await fs.writeFile(`${corruptDb}-shm`, 'shm-bytes', 'utf8');
    await fs.writeFile(pvcMirrorDb, 'corrupt-pvc-bytes', 'utf8');
    await fs.writeFile(`${pvcMirrorDb}-wal`, 'pvc-wal-bytes', 'utf8');
    await fs.writeFile(authJson, '{"ok":true}', 'utf8');

    const stubCodex = await writeStubCli(
      binDir,
      'codex-corrupt',
      `
console.error("ERROR codex_state::sqlite: SQLite quick check detected corruption database=" + ${JSON.stringify(corruptDb)});
console.error("Error: thread/resume: error returned from database: (code: 11) database disk image is malformed");
process.exit(1);
`,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubCodex },
      baseEnv: { ...process.env, HOME: fakeHome },
      enableNativeContextProbe: false,
    });

    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        model: 'gpt-5.3-codex',
        externalSessionId: 'thread-corrupt-1',
      }),
      () => {},
      new AbortController().signal,
    );

    expect(result.status).toBe('failed');
    expect(result.errorCode).toBe('corrupt_state');

    // Corrupt DB + sidecars were quarantined in both active home and PVC mirror
    await expect(fs.access(corruptDb)).rejects.toThrow();
    await expect(fs.access(`${corruptDb}-wal`)).rejects.toThrow();
    await expect(fs.access(`${corruptDb}-shm`)).rejects.toThrow();
    await expect(fs.access(pvcMirrorDb)).rejects.toThrow();
    await expect(fs.access(`${pvcMirrorDb}-wal`)).rejects.toThrow();

    // Auth file untouched, backups created under corrupt-backups/
    await expect(fs.access(authJson)).resolves.toBeUndefined();
    const backups = await fs.readdir(path.join(codexDir, 'corrupt-backups'));
    expect(backups.some((f) => f.startsWith('thread_history_1.sqlite.corrupt.'))).toBe(true);
    const pvcBackups = await fs.readdir(path.join(pvcCodexDir, 'corrupt-backups'));
    expect(pvcBackups.some((f) => f.startsWith('thread_history_1.sqlite.corrupt.'))).toBe(true);

    // Direct helper ignores paths outside allowed Codex directories
    const outsideFile = path.join(rootDir, 'outside.sqlite');
    await fs.writeFile(outsideFile, 'keep-me', 'utf8');
    const outRes = await quarantineCorruptCodexState({
      outputText: `SQLite quick check detected corruption database=${outsideFile}`,
      homeDir: fakeHome,
      stateRoot: stateDir,
    });
    expect(outRes.quarantinedPaths).toEqual([]);
    await expect(fs.access(outsideFile)).resolves.toBeUndefined();
  });

  it('wraps codex and claude invocations with commandPrefix when allowed and rejects disallowed binaries', async () => {
    const argvLogPath = path.join(rootDir, 'wrapper-argv.json');
    const aipScriptPath = await writeStubCli(
      binDir,
      'aip-impl',
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      fs.writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(args));
      if (args[0] === 'codex') {
        process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th-wrap-1' }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Wrapped codex ok' } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 4 } }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({ type: 'result', session_id: 'cl-wrap-1', result: 'Wrapped claude ok' }) + '\\n');
      }
      `,
    );
    const aipBinPath = path.join(binDir, 'aip');
    await fs.writeFile(
      aipBinPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(aipScriptPath)} "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    await fs.chmod(aipBinPath, 0o755);

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      allowedWrapperBinaries: ['aip'],
      baseEnv: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      },
    });

    // 1. Codex wrapped with ['aip'] -> aip codex exec --json ...
    const codexRes = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        model: 'gpt-5',
        commandPrefix: ['aip'],
      }),
      () => {},
      new AbortController().signal,
    );
    expect(codexRes.status).toBe('completed');
    expect(codexRes.finalText).toBe('Wrapped codex ok');
    expect(codexRes.externalSessionId).toBe('th-wrap-1');
    const codexArgv: string[] = JSON.parse(await fs.readFile(argvLogPath, 'utf8'));
    expect(codexArgv[0]).toBe('codex');
    expect(codexArgv[1]).toBe('exec');
    expect(codexArgv).toContain('--json');
    expect(codexArgv).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(codexArgv).not.toContain('--full-auto');

    // 2. Claude wrapped with ['aip', '--tag=ts'] -> aip --tag=ts claude -p ...
    const claudeRes = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'claude',
        model: 'sonnet',
        commandPrefix: ['aip', '--tag=ts'],
      }),
      () => {},
      new AbortController().signal,
    );
    expect(claudeRes.status).toBe('completed');
    expect(claudeRes.finalText).toBe('Wrapped claude ok');
    const claudeArgv: string[] = JSON.parse(await fs.readFile(argvLogPath, 'utf8'));
    expect(claudeArgv[0]).toBe('--tag=ts');
    expect(claudeArgv[1]).toBe('claude');
    expect(claudeArgv).toContain('-p');

    // 3. Disallowed wrapper binary is rejected before spawn
    const deniedEvents: RunnerTurnEvent[] = [];
    const deniedRes = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        commandPrefix: ['not-allowed-bin'],
      }),
      (e) => deniedEvents.push(e),
      new AbortController().signal,
    );
    expect(deniedRes.status).toBe('failed');
    expect(deniedRes.error).toContain('ALLOWED_WRAPPER_BINARIES');
    expect(deniedEvents.some((e) => e.type === 'turn_failed')).toBe(true);

    // 4. Wildcard '*' in allowlist is ignored (strict deny-by-default)
    const wildcardExecutor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      allowedWrapperBinaries: ['*'],
    });
    const wildcardDenied = await wildcardExecutor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        commandPrefix: ['aip'],
      }),
      () => {},
      new AbortController().signal,
    );
    expect(wildcardDenied.status).toBe('failed');
    expect(wildcardDenied.error).toContain('ALLOWED_WRAPPER_BINARIES');
  });

  it('keeps bare harness command and prepends discovered binary dir to PATH when getBinaryOverride is set with commandPrefix', async () => {
    const capturePath = path.join(rootDir, 'override-wrap-capture.json');
    const wrapperScript = await writeStubCli(
      binDir,
      'wrapper-impl',
      `
      const fs = require('node:fs');
      const args = process.argv.slice(2);
      fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
        args,
        PATH: process.env.PATH,
        Path: process.env.Path,
      }));
      if (args[0] === 'codex') {
        process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th-ovr-1' }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Bare codex ok' } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 2 } }) + '\\n');
      } else {
        process.stdout.write(JSON.stringify({ type: 'result', session_id: 'cl-ovr-1', result: 'Bare claude ok' }) + '\\n');
      }
      `,
    );
    const wrapperBin = path.join(binDir, 'custom-wrapper');
    await fs.writeFile(
      wrapperBin,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(wrapperScript)} "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
    await fs.chmod(wrapperBin, 0o755);

    const directBinDir = path.join(rootDir, 'direct-bin');
    await fs.mkdir(directBinDir, { recursive: true });
    const directCodexStub = await writeStubCli(
      directBinDir,
      'direct-codex',
      `
      process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th-direct-1' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Direct override ok' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 3, output_tokens: 1 } }) + '\\n');
      `,
    );

    // 1. POSIX getBinaryOverride + commandPrefix -> bare 'codex' + discovered dir prepended to PATH
    const posixExecutor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      allowedWrapperBinaries: ['custom-wrapper'],
      getBinaryOverride: (h) => (h === 'codex' ? '/opt/custom-harnesses/bin/codex' : directCodexStub),
      baseEnv: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      },
    });

    const posixRes = await posixExecutor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        model: 'gpt-5',
        commandPrefix: ['custom-wrapper'],
      }),
      () => {},
      new AbortController().signal,
    );
    expect(posixRes.status).toBe('completed');
    expect(posixRes.finalText).toBe('Bare codex ok');
    const posixCaptured = JSON.parse(await fs.readFile(capturePath, 'utf8'));
    expect(posixCaptured.args[0]).toBe('codex');
    expect(posixCaptured.args[1]).toBe('exec');
    expect(posixCaptured.PATH.split(path.delimiter)[0]).toBe('/opt/custom-harnesses/bin');

    // 2. Windows .cmd getBinaryOverride + commandPrefix -> bare 'claude' + Path casing preserved
    const winExecutor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      platform: 'win32',
      allowedWrapperBinaries: ['custom-wrapper'],
      getBinaryOverride: () => 'C:\\Users\\chris\\AppData\\Roaming\\npm\\claude.cmd',
      baseEnv: {
        Path: 'C:\\Windows\\System32',
        PATH: binDir,
      },
    });

    const winRes = await winExecutor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'claude',
        model: 'sonnet',
        commandPrefix: ['custom-wrapper'],
      }),
      () => {},
      new AbortController().signal,
    );
    expect(winRes.status).toBe('completed');
    expect(winRes.finalText).toBe('Bare claude ok');
    const winCaptured = JSON.parse(await fs.readFile(capturePath, 'utf8'));
    expect(winCaptured.args[0]).toBe('claude');
    expect(winCaptured.args).toContain('-p');
    expect(winCaptured.Path).toBe(
      'C:\\Users\\chris\\AppData\\Roaming\\npm;C:\\Windows\\System32',
    );

    // 3. Non-wrapped turn still executes the getBinaryOverride path directly
    const directExecutor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      getBinaryOverride: () => directCodexStub,
    });
    const directRes = await directExecutor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        model: 'gpt-5',
      }),
      () => {},
      new AbortController().signal,
    );
    expect(directRes.status).toBe('completed');
    expect(directRes.finalText).toBe('Direct override ok');
  });

  it('copilot adapter: surfaces task_complete summary and passes --max-autopilot-continues in autopilot mode', async () => {
    const argvLogPath = path.join(rootDir, 'copilot-autopilot-argv.json');
    const stubCopilot = await writeStubCli(
      binDir,
      'stub-copilot-tc',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(process.argv.slice(2)));
      const events = [
        { type: 'assistant.message', sessionId: 'cop-tc-1', data: { content: 'Re-running tests across workspaces.' } },
        { type: 'tool.execution_start', data: { toolCallId: 'tc-bash', toolName: 'bash', arguments: { command: 'npm test' } } },
        { type: 'tool.execution_complete', data: { toolCallId: 'tc-bash', toolName: 'bash', success: true, result: 'ok' } },
        { type: 'tool.execution_start', data: { toolCallId: 'tc-done', toolName: 'task_complete', arguments: { summary: 'All 42 tests and helm lint passed.' } } },
        { type: 'tool.execution_complete', data: { toolCallId: 'tc-done', toolName: 'task_complete', success: true, result: 'All 42 tests and helm lint passed.' } },
      ];
      for (const ev of events) process.stdout.write(JSON.stringify(ev) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { copilot: stubCopilot },
    });

    // Case A: task_complete called right after tool calls with no trailing text
    const emitted: RunnerTurnEvent[] = [];
    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'copilot',
        model: 'gpt-5',
        mode: 'autopilot',
        maxAutopilotContinues: 25,
      }),
      (ev) => emitted.push(ev),
      new AbortController().signal,
    );

    expect(res.status).toBe('completed');
    expect(res.finalText).toBe('All 42 tests and helm lint passed.');
    const deltas = emitted
      .filter((e): e is Extract<RunnerTurnEvent, { type: 'assistant_delta' }> => e.type === 'assistant_delta')
      .map((e) => e.delta);
    expect(deltas).toContain('All 42 tests and helm lint passed.');

    const argv: string[] = JSON.parse(await fs.readFile(argvLogPath, 'utf8'));
    const flagIdx = argv.indexOf('--max-autopilot-continues');
    expect(flagIdx).toBeGreaterThan(-1);
    expect(argv[flagIdx + 1]).toBe('25');

    // Plan mode must NOT pass --max-autopilot-continues
    const planInv = await executor.getAdapter('copilot').buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'copilot',
        mode: 'grill_me',
        maxAutopilotContinues: 25,
      }),
      prompt: 'Plan it',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: process.env,
    });
    expect(planInv.args).not.toContain('--max-autopilot-continues');

    // Case B: visible post-tool response followed by complementary task_complete summary
    const parser = executor.getAdapter('copilot').createOutputParser({
      request: makeTurnRequest(worktreeDir, { harness: 'copilot' }),
      emit: () => {},
      messageId: 'msg-cop-case-b',
    });
    const caseBLines = [
      { type: 'tool.execution_start', data: { toolCallId: 't1', toolName: 'view', arguments: { path: 'a.ts' } } },
      { type: 'tool.execution_complete', data: { toolCallId: 't1', toolName: 'view', success: true, result: 'ok' } },
      { type: 'assistant.message', data: { content: 'Root cause is in copilot-adapter.ts.' } },
      { type: 'tool.execution_start', data: { toolCallId: 't2', toolName: 'task_complete', arguments: { summary: 'Analysis complete.' } } },
      { type: 'tool.execution_complete', data: { toolCallId: 't2', toolName: 'task_complete', success: true, result: 'Analysis complete.' } },
    ];
    for (const line of caseBLines) {
      parser.feedStdoutLine(JSON.stringify(line));
    }
    const summaryB = parser.finalize(0, null);
    expect(summaryB.finalText).toBe('Root cause is in copilot-adapter.ts.\n\nAnalysis complete.');
  });

  it('codex adapter: places -- after -i image flags on fresh and resume turns so prompt is not swallowed', async () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });
    const adapter = executor.getAdapter('codex');

    const freshInv = await adapter.buildInvocation({
      request: makeTurnRequest(worktreeDir, { harness: 'codex', model: 'gpt-5', mode: 'grill_me' }),
      prompt: 'Inspect screenshot',
      stagedAttachments: ['/tmp/shot1.png', '/tmp/notes.txt', '/tmp/shot2.jpg'],
      stateRoot: stateDir,
      baseEnv: process.env,
    });
    expect(freshInv.args).toEqual([
      'exec',
      '--json',
      '-m',
      'gpt-5',
      '--dangerously-bypass-approvals-and-sandbox',
      '-i',
      '/tmp/shot1.png',
      '-i',
      '/tmp/shot2.jpg',
      '--',
      'Inspect screenshot',
    ]);

    const resumeInv = await adapter.buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'codex',
        model: 'gpt-5',
        mode: 'grill_me',
        externalSessionId: 'thr_abc_123',
      }),
      prompt: 'Follow-up screenshot',
      stagedAttachments: ['/tmp/shot1.png'],
      stateRoot: stateDir,
      baseEnv: process.env,
    });
    expect(resumeInv.args).toEqual([
      'exec',
      '--json',
      '-m',
      'gpt-5',
      '--dangerously-bypass-approvals-and-sandbox',
      'resume',
      '-i',
      '/tmp/shot1.png',
      '--',
      'thr_abc_123',
      'Follow-up screenshot',
    ]);
  });

  it('classifies Codex Reconnecting/Connection failed and transport errors as 503 while preserving 401 auth_failed', () => {
    const customReconnect = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: '',
      stdout: '',
      parsedError: 'Reconnecting... waiting for network (Connection failed: error sending request)',
      baseUrl: 'http://spence.tail123.ts.net:8080/v1',
    });
    expect(customReconnect).toMatchObject({
      errorCode: 'companion_offline',
      httpStatus: 503,
      retryable: true,
    });

    for (const msg of ['connect ETIMEDOUT 100.64.0.1:8080', 'getaddrinfo ENOTFOUND spence', 'socket hang up']) {
      const noBase = classifyHarnessError({
        exitCode: 1,
        signal: null,
        aborted: false,
        stderr: msg,
        stdout: '',
      });
      expect(noBase).toMatchObject({
        errorCode: 'service_unavailable',
        httpStatus: 503,
        retryable: true,
      });

      const withBase = classifyHarnessError({
        exitCode: 1,
        signal: null,
        aborted: false,
        stderr: msg,
        stdout: '',
        baseUrl: 'http://spence:8080/v1',
      });
      expect(withBase).toMatchObject({
        errorCode: 'companion_offline',
        httpStatus: 503,
        retryable: true,
      });
    }

    const authReconnect = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'Reconnecting... 3/5 (unexpected status 401 Unauthorized: Missing bearer)',
      stdout: '',
      baseUrl: 'http://spence:8080/v1',
    });
    expect(authReconnect).toMatchObject({
      errorCode: 'auth_failed',
      httpStatus: 401,
      retryable: false,
    });
  });

  it('pre-flight check fails fast on unreachable, timed-out, or non-2xx custom baseUrl, forwards Bearer auth, proceeds on 2xx, and honors preflightRequired', async () => {
    const markerFile = path.join(rootDir, 'cli-ran.txt');
    const stubBin = await writeStubCli(
      binDir,
      'preflight-codex',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(markerFile)}, 'ran');
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok' } }) + '\\n');
      `,
    );

    // 1. Network error -> fails fast without spawning CLI
    const rejectFetch = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));
    const failExec = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubBin },
      enableBaseUrlPreflight: true,
      preflightTimeoutMs: 500,
      fetchImpl: rejectFetch as unknown as typeof fetch,
    });
    const offlineRes = await failExec.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        baseUrl: 'http://workstation.tail123.ts.net:8080/v1',
        httpTimeoutMs: 180_000,
      }),
      () => {},
      new AbortController().signal,
    );
    expect(offlineRes).toMatchObject({
      status: 'failed',
      errorCode: 'preflight_unreachable',
      httpStatus: 503,
    });
    await expect(fs.access(markerFile)).rejects.toThrow();

    // 2. Hanging /v1/models times out in preflightTimeoutMs (not 180s httpTimeoutMs)
    const hangFetch = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true },
        );
      });
    });
    const timeoutExec = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubBin },
      enableBaseUrlPreflight: true,
      preflightTimeoutMs: 50,
      fetchImpl: hangFetch as unknown as typeof fetch,
    });
    const startMs = Date.now();
    const timeoutRes = await timeoutExec.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        baseUrl: 'http://workstation.tail123.ts.net:8080/v1',
        httpTimeoutMs: 180_000,
      }),
      () => {},
      new AbortController().signal,
    );
    expect(Date.now() - startMs).toBeLessThan(2_000);
    expect(timeoutRes).toMatchObject({
      status: 'failed',
      errorCode: 'preflight_unreachable',
      httpStatus: 503,
    });
    expect(timeoutRes.error).toContain('timed out after 50ms');
    await expect(fs.access(markerFile)).rejects.toThrow();

    // 3. Non-2xx statuses (401, 403, 404, 405, 429, 503) -> fail fast without spawning CLI
    for (const status of [401, 403, 404, 405, 429, 503]) {
      await fs.rm(markerFile, { force: true });
      const fetchBad = vi.fn().mockResolvedValue(new Response('not ready', { status }));
      const execBad = new HarnessTurnExecutor({
        stateRoot: stateDir,
        binaryOverrides: { codex: stubBin },
        enableBaseUrlPreflight: true,
        fetchImpl: fetchBad as unknown as typeof fetch,
      });
      const resBad = await execBad.executeTurn(
        makeTurnRequest(worktreeDir, {
          harness: 'codex',
          baseUrl: 'http://workstation.tail123.ts.net:8080/v1',
        }),
        () => {},
        new AbortController().signal,
      );
      expect(resBad).toMatchObject({
        status: 'failed',
        errorCode: 'preflight_unreachable',
        httpStatus: status,
      });
      await expect(fs.access(markerFile)).rejects.toThrow();
    }

    // 4. HTTP 200 -> sends Authorization: Bearer header and proceeds to spawn CLI
    await fs.rm(markerFile, { force: true });
    const fetchOk = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [] }), { status: 200 }));
    const execOk = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubBin },
      enableBaseUrlPreflight: true,
      fetchImpl: fetchOk as unknown as typeof fetch,
    });
    const resOk = await execOk.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        baseUrl: 'http://workstation.tail123.ts.net:8080/v1',
        env: { OPENAI_API_KEY: 'local-bearer-secret' },
      }),
      () => {},
      new AbortController().signal,
    );
    expect(resOk.status).toBe('completed');
    expect(fetchOk).toHaveBeenCalledWith(
      'http://workstation.tail123.ts.net:8080/v1/models',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer local-bearer-secret',
        }),
      }),
    );
    await expect(fs.access(markerFile)).resolves.toBeUndefined();

    // 5. Cloud host (openrouter.ai) without preflightRequired -> skips pre-flight check
    const cloudFetch = vi.fn();
    const execCloud = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubBin },
      enableBaseUrlPreflight: true,
      fetchImpl: cloudFetch as unknown as typeof fetch,
    });
    const cloudRes = await execCloud.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        baseUrl: 'https://openrouter.ai/api/v1',
      }),
      () => {},
      new AbortController().signal,
    );
    expect(cloudRes.status).toBe('completed');
    expect(cloudFetch).not.toHaveBeenCalled();

    // 6. Cloud host WITH preflightRequired: true -> executes pre-flight probe
    const flaggedFetch = vi
      .fn()
      .mockResolvedValue(new Response('service unavailable', { status: 503 }));
    const execFlagged = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubBin },
      enableBaseUrlPreflight: true,
      fetchImpl: flaggedFetch as unknown as typeof fetch,
    });
    const flaggedRes = await execFlagged.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        baseUrl: 'https://api.openai.com/v1',
        preflightRequired: true,
      }),
      () => {},
      new AbortController().signal,
    );
    expect(flaggedRes).toMatchObject({
      status: 'failed',
      errorCode: 'preflight_unreachable',
      httpStatus: 503,
    });
    expect(flaggedFetch).toHaveBeenCalledTimes(1);
  });

  it('pre-flight healthCheckCommand fails fast on unreachable or unauthenticated companion, and proceeds on exit 0', async () => {
    const markerFile = path.join(rootDir, 'cmd-preflight-cli-ran.txt');
    const stubBin = await writeStubCli(
      binDir,
      'preflight-cmd-codex',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(markerFile)}, 'ran');
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok' } }) + '\\n');
      `,
    );

    // 1. Companion command fails with transport error -> companion_offline (503) without spawning CLI
    const offlineExec = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubBin },
      allowedWrapperBinaries: ['aip'],
      enableBaseUrlPreflight: true,
      preflightExecImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Connection failed: error sending request',
        timedOut: false,
        aborted: false,
      }),
    });
    const offlineRes = await offlineExec.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        baseUrl: null,
        healthCheckCommand: ['aip', 'status'],
      }),
      () => {},
      new AbortController().signal,
    );
    expect(offlineRes).toMatchObject({
      status: 'failed',
      errorCode: 'companion_offline',
      httpStatus: 503,
    });
    await expect(fs.access(markerFile)).rejects.toThrow();

    // 2. Companion command reports not logged in -> auth_failed (401) without spawning CLI
    const authExec = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubBin },
      allowedWrapperBinaries: ['aip'],
      enableBaseUrlPreflight: true,
      preflightExecImpl: async () => ({
        exitCode: 1,
        stdout: '',
        stderr: 'Not logged in. Please sign in.',
        timedOut: false,
        aborted: false,
      }),
    });
    const authRes = await authExec.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        baseUrl: null,
        healthCheckCommand: ['aip', 'status'],
      }),
      () => {},
      new AbortController().signal,
    );
    expect(authRes).toMatchObject({
      status: 'failed',
      errorCode: 'auth_failed',
      httpStatus: 401,
    });
    await expect(fs.access(markerFile)).rejects.toThrow();

    // 3. Companion command exits 0 -> proceeds to spawn CLI
    const okExec = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubBin },
      allowedWrapperBinaries: ['aip'],
      enableBaseUrlPreflight: true,
      preflightExecImpl: async () => ({
        exitCode: 0,
        stdout: 'signed in',
        stderr: '',
        timedOut: false,
        aborted: false,
      }),
    });
    const okRes = await okExec.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        baseUrl: null,
        healthCheckCommand: ['aip', 'status'],
      }),
      () => {},
      new AbortController().signal,
    );
    expect(okRes.status).toBe('completed');
    await expect(fs.access(markerFile)).resolves.toBeUndefined();
  });

  it('claude adapter: normalizes OpenRouter /api/v1 baseUrl to /api and sets ANTHROPIC_API_KEY empty', async () => {
    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
    });
    const inv = await executor.getAdapter('claude').buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'claude',
        model: 'anthropic/claude-sonnet-4.5',
        baseUrl: 'https://openrouter.ai/api/v1',
        env: { OPENROUTER_API_KEY: 'sk-or-test-123' },
      }),
      prompt: 'hi',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });

    expect(inv.env.ANTHROPIC_BASE_URL).toBe('https://openrouter.ai/api');
    expect(inv.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-or-test-123');
    expect(inv.env.ANTHROPIC_API_KEY).toBe('');
  });

  async function buildClaudeInvocation(
    executor: HarnessTurnExecutor,
    overrides: Partial<HarnessTurnRequest> = {},
    baseEnv: NodeJS.ProcessEnv = {},
  ) {
    return executor.getAdapter('claude').buildInvocation({
      request: makeTurnRequest(worktreeDir, { harness: 'claude', ...overrides }),
      prompt: 'hi',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv,
    });
  }

  function withUid<T>(uid: number, fn: () => Promise<T>): Promise<T> {
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(uid);
    return fn().finally(() => spy.mockRestore());
  }

  it('claude adapter: sets IS_SANDBOX=1 for Autopilot invocations running as root only', async () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });

    const asRoot = await withUid(0, () =>
      buildClaudeInvocation(executor, { mode: 'autopilot' }),
    );
    expect(asRoot.args).toContain('--dangerously-skip-permissions');
    expect(asRoot.env.IS_SANDBOX).toBe('1');

    const asNonRoot = await withUid(1000, () =>
      buildClaudeInvocation(executor, { mode: 'autopilot' }),
    );
    expect(asNonRoot.args).toContain('--dangerously-skip-permissions');
    expect(asNonRoot.env.IS_SANDBOX).toBeUndefined();
  });

  it('claude adapter: never sets IS_SANDBOX in Plan mode', async () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });

    const inv = await withUid(0, () =>
      buildClaudeInvocation(executor, { mode: 'grill_me' }),
    );
    expect(inv.args).toContain('--permission-mode');
    expect(inv.args).toContain('plan');
    expect(inv.args).not.toContain('--dangerously-skip-permissions');
    expect(inv.env.IS_SANDBOX).toBeUndefined();
  });

  it('claude adapter: respects an explicit IS_SANDBOX override from baseEnv or request env', async () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });

    const fromBaseEnv = await withUid(0, () =>
      buildClaudeInvocation(
        executor,
        { mode: 'autopilot' },
        { IS_SANDBOX: '0' },
      ),
    );
    expect(fromBaseEnv.env.IS_SANDBOX).toBe('0');

    const fromRequestEnv = await withUid(0, () =>
      buildClaudeInvocation(executor, {
        mode: 'autopilot',
        env: { IS_SANDBOX: 'false' },
      }),
    );
    expect(fromRequestEnv.env.IS_SANDBOX).toBe('false');
  });

  it('claude adapter: forces ANTHROPIC_API_KEY empty for OpenRouter even when auth vars are pre-populated', async () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });

    const strayKey = await buildClaudeInvocation(
      executor,
      {
        harness: 'claude',
        mode: 'autopilot',
        baseUrl: 'https://openrouter.ai/api',
        env: { OPENROUTER_API_KEY: 'sk-or-test-456' },
      },
      { ANTHROPIC_API_KEY: 'sk-ant-stray-from-host' },
    );
    expect(strayKey.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-or-test-456');
    expect(strayKey.env.ANTHROPIC_API_KEY).toBe('');

    const explicitToken = await buildClaudeInvocation(executor, {
      harness: 'claude',
      mode: 'autopilot',
      baseUrl: 'https://openrouter.ai/api',
      env: { ANTHROPIC_AUTH_TOKEN: 'sk-or-explicit-token' },
    });
    expect(explicitToken.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-or-explicit-token');
    expect(explicitToken.env.ANTHROPIC_API_KEY).toBe('');

    const inheritedToken = await buildClaudeInvocation(
      executor,
      {
        harness: 'claude',
        mode: 'autopilot',
        baseUrl: 'https://openrouter.ai/api',
      },
      { ANTHROPIC_AUTH_TOKEN: 'sk-or-inherited-token' },
    );
    expect(inheritedToken.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-or-inherited-token');
    expect(inheritedToken.env.ANTHROPIC_API_KEY).toBe('');
  });

  it('claude adapter: leaves non-OpenRouter fallback auth behavior unchanged', async () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });

    const inv = await buildClaudeInvocation(
      executor,
      {
        harness: 'claude',
        mode: 'autopilot',
        env: { API_KEY: 'sk-custom-proxy' },
      },
      { ANTHROPIC_API_KEY: 'sk-ant-existing' },
    );
    // Existing auth vars win: no fallback injection happens at all.
    expect(inv.env.ANTHROPIC_API_KEY).toBe('sk-ant-existing');
    expect(inv.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();

    const fresh = await buildClaudeInvocation(executor, {
      harness: 'claude',
      mode: 'autopilot',
      env: { API_KEY: 'sk-custom-proxy' },
    });
    expect(fresh.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-custom-proxy');
    expect(fresh.env.ANTHROPIC_API_KEY).toBe('sk-custom-proxy');
  });

  it('classifies DESKTOP_* errors as desktop_error and emits unique screenshot artifacts + cleans up agy plugin files', async () => {
    const classified = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'DESKTOP_WINDOW_NOT_FOUND: Notepad window missing',
      stdout: '',
    });
    expect(classified.errorCode).toBe('desktop_error');
    expect(classified.retryable).toBe(false);

    const captureFile = path.join(rootDir, 'agy-cu-capture.json');
    const stubBin = await writeStubCli(
      binDir,
      'fake-agy-cu',
      `
      const fs = require('node:fs');
      const path = require('node:path');
      const pluginConfigExists = fs.existsSync(path.join(process.cwd(), '.agents', 'plugins', 'am', 'mcp_config.json'));
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        pluginConfigExists,
        mcpEnv: process.env.AGENTMESH_MCP_CONFIG_PATH,
      }));
      const shotsDir = path.join(process.cwd(), '.agentmesh', 'screenshots');
      fs.mkdirSync(shotsDir, { recursive: true });
      fs.writeFileSync(path.join(shotsDir, 'shot-1.png'), Buffer.from('img1'));
      fs.writeFileSync(path.join(shotsDir, 'shot-2.png'), Buffer.from('img2'));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Done desktop check', session_id: 'agy-cu-1' }));
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
      platform: 'win32',
    });

    const events: RunnerTurnEvent[] = [];
    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'agy',
        computerUse: true,
      }),
      (ev) => events.push(ev),
      new AbortController().signal,
    );

    expect(res.status).toBe('completed');
    const captured = JSON.parse(await fs.readFile(captureFile, 'utf8')) as {
      pluginConfigExists: boolean;
      mcpEnv: string;
    };
    // The legacy stream-json fallback stages the short-name `am` plugin and
    // points AGENTMESH_MCP_CONFIG_PATH at its manifest.
    expect(captured.pluginConfigExists).toBe(true);
    expect(captured.mcpEnv).toMatch(/am[/\\]mcp_config\.json$/);

    // Ephemeral .agents/ plugin directory must be removed after turn exit
    await expect(fs.stat(path.join(worktreeDir, '.agents'))).rejects.toThrow();

    // Two distinct screenshot artifacts emitted
    const screenshotEvents = events.filter(
      (e): e is Extract<RunnerTurnEvent, { type: 'artifact_updated' }> =>
        e.type === 'artifact_updated' && e.kind === 'screenshot',
    );
    expect(screenshotEvents).toHaveLength(2);
    expect(new Set(screenshotEvents.map((e) => e.artifactId)).size).toBe(2);
  });

  it('agy acp transport mounts MCP servers over the ACP pipe and leaves no .agents/ directory in the worktree', async () => {
    const captureFile = path.join(rootDir, 'agy-acp-clean-capture.json');
    const stubBin = await writeStubCli(
      binDir,
      'fake-agy-acp-clean',
      `
      const fs = require('node:fs');
      const path = require('node:path');
      const readline = require('node:readline');
      const capturePath = ${JSON.stringify(captureFile)};
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
        } else if (msg.method === 'session/new') {
          const mcpServers = msg.params?.mcpServers ?? [];
          fs.writeFileSync(capturePath, JSON.stringify({
            agentsDirExists: fs.existsSync(path.join(process.cwd(), '.agents')),
            mcpServerNames: mcpServers.map((s) => s.name),
          }));
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-acp-clean-1' } });
        } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') {
          process.exit(0);
        }
      });
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
      platform: 'linux',
    });

    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'agy',
        model: '',
        computerUse: true,
      }),
      () => {},
      new AbortController().signal,
    );

    expect(res.status).toBe('completed');
    const captured = JSON.parse(await fs.readFile(captureFile, 'utf8')) as {
      agentsDirExists: boolean;
      mcpServerNames: string[];
    };
    // Servers ride the ACP JSON-RPC pipe; nothing is staged in the worktree
    // during or after the turn.
    expect(captured.agentsDirExists).toBe(false);
    expect(captured.mcpServerNames).toContain('playwright');
    await expect(fs.stat(path.join(worktreeDir, '.agents'))).rejects.toThrow();
  });

  it('stages the agentmesh-memory MCP server and injects memory guidance when memoryContext is enabled', async () => {
    const captureFile = path.join(rootDir, 'memory-mcp-capture.json');
    const stubBin = await writeStubCli(
      binDir,
      'fake-claude-memory',
      `
      const fs = require('node:fs');
      const argv = process.argv.slice(2);
      const mcpIdx = argv.indexOf('--mcp-config');
      const mcpConfigPath = mcpIdx >= 0 ? argv[mcpIdx + 1] : null;
      const mcpConfig = mcpConfigPath && fs.existsSync(mcpConfigPath)
        ? JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'))
        : null;
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        prompt: argv[argv.length - 1],
        mcpConfigPath,
        mcpConfig,
      }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Memory check done', session_id: 'sess-1' }));
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubBin },
      serverWsUrl: 'wss://mesh.example.com/ws/runner',
    });

    const promptBlock = '[AgentMesh Memory]\n- (mem-1) [global · pinned] Always run typecheck\n[/AgentMesh Memory]';
    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'claude',
        memoryContext: {
          enabled: true,
          projectId: 'proj-1',
          promptBlock,
          apiBaseUrl: null,
          turnToken: 'turn-tok-abc',
        },
      }),
      () => {},
      new AbortController().signal,
    );

    expect(res.status).toBe('completed');
    const captured = JSON.parse(await fs.readFile(captureFile, 'utf8')) as {
      prompt: string;
      mcpConfigPath: string | null;
      mcpConfig: { mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> } | null;
    };

    // Memory MCP server staged with scoped env (API URL derived from the server WS URL)
    const memoryServer = captured.mcpConfig?.mcpServers['agentmesh-memory'];
    expect(memoryServer).toBeDefined();
    expect(memoryServer!.args).toContain('--memory-mcp-server');
    expect(memoryServer!.env?.AGENTMESH_MEMORY_API_URL).toBe('https://mesh.example.com');
    expect(memoryServer!.env?.AGENTMESH_MEMORY_TURN_TOKEN).toBe('turn-tok-abc');
    expect(memoryServer!.env?.AGENTMESH_MEMORY_PROJECT_ID).toBe('proj-1');
    expect(memoryServer!.env?.AGENTMESH_MEMORY_SESSION_ID).toBe('sess-1');
    expect(memoryServer!.env?.AGENTMESH_MEMORY_TURN_ID).toBe('turn-1');

    // Prompt injection: guidance + loaded memory block
    expect(captured.prompt).toContain('[AgentMesh Memory Enabled]');
    expect(captured.prompt).toContain('memory_search');
    expect(captured.prompt).toContain('memory_save');
    expect(captured.prompt).toContain(promptBlock);
    expect(captured.prompt).toContain('Implement the feature');

    // Staged MCP config file cleaned up after the turn
    await expect(fs.stat(captured.mcpConfigPath!)).rejects.toThrow();
  });

  it('stages agentmesh-skills MCP server + catalog snapshot and injects [AgentMesh Auto-Trigger Skills] prompt block', async () => {
    const captureFile = path.join(rootDir, 'skills-mcp-capture.json');
    const stubBin = await writeStubCli(
      binDir,
      'fake-claude-skills',
      `
      const fs = require('node:fs');
      const argv = process.argv.slice(2);
      const mcpIdx = argv.indexOf('--mcp-config');
      const mcpConfigPath = mcpIdx >= 0 ? argv[mcpIdx + 1] : null;
      const mcpConfig = mcpConfigPath && fs.existsSync(mcpConfigPath)
        ? JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'))
        : null;
      const skillsFile = mcpConfig?.mcpServers?.['agentmesh-skills']?.env?.AGENTMESH_SKILLS_FILE ?? null;
      const skillsSnapshot = skillsFile && fs.existsSync(skillsFile)
        ? JSON.parse(fs.readFileSync(skillsFile, 'utf8'))
        : null;
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        prompt: argv[argv.length - 1],
        mcpConfigPath,
        mcpConfig,
        skillsFile,
        skillsSnapshot,
      }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Skills check done', session_id: 'sess-1' }));
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubBin },
    });

    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'claude',
        skillContext: {
          skills: [
            {
              id: 'skill-1',
              name: 'Memory Manager',
              description: 'Save and search durable memories.',
              slashCommand: '/memory',
              projectId: null,
              content: 'FULL_MEMORY_INSTRUCTIONS',
            },
          ],
        },
      }),
      () => {},
      new AbortController().signal,
    );

    expect(res.status).toBe('completed');
    const captured = JSON.parse(await fs.readFile(captureFile, 'utf8')) as {
      prompt: string;
      mcpConfigPath: string | null;
      mcpConfig: { mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }> } | null;
      skillsFile: string | null;
      skillsSnapshot: { skills: Array<{ name: string; content: string }> } | null;
    };

    const skillsServer = captured.mcpConfig?.mcpServers['agentmesh-skills'];
    expect(skillsServer).toBeDefined();
    expect(skillsServer!.args).toContain('--skills-mcp-server');
    expect(captured.skillsSnapshot?.skills[0]?.name).toBe('Memory Manager');
    expect(captured.skillsSnapshot?.skills[0]?.content).toBe('FULL_MEMORY_INSTRUCTIONS');

    // Catalog prompt lists name, slashCommand, and description, but NOT full body
    expect(captured.prompt).toContain('[AgentMesh Auto-Trigger Skills]');
    expect(captured.prompt).toContain('- Memory Manager (/memory): Save and search durable memories.');
    expect(captured.prompt).not.toContain('FULL_MEMORY_INSTRUCTIONS');

    // Both MCP config and staged skills snapshot are cleaned up after the turn
    await expect(fs.stat(captured.mcpConfigPath!)).rejects.toThrow();
    await expect(fs.stat(captured.skillsFile!)).rejects.toThrow();
  });

  it('does not stage memory MCP or inject memory guidance when memory is disabled or tokenless', async () => {
    const captureFile = path.join(rootDir, 'memory-mcp-off-capture.json');
    const stubBin = await writeStubCli(
      binDir,
      'fake-claude-memory-off',
      `
      const fs = require('node:fs');
      const argv = process.argv.slice(2);
      const mcpIdx = argv.indexOf('--mcp-config');
      const mcpConfigPath = mcpIdx >= 0 ? argv[mcpIdx + 1] : null;
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        prompt: argv[argv.length - 1],
        mcpConfigPath,
      }));
      console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Done', session_id: 'sess-1' }));
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stubBin },
    });

    // memoryEnabled context but no turn token -> no memory server
    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'claude',
        memoryContext: {
          enabled: true,
          projectId: null,
          promptBlock: null,
          apiBaseUrl: 'http://server.local:5000',
          turnToken: null,
        },
      }),
      () => {},
      new AbortController().signal,
    );
    expect(res.status).toBe('completed');

    const captured = JSON.parse(await fs.readFile(captureFile, 'utf8')) as {
      prompt: string;
      mcpConfigPath: string | null;
    };
    expect(captured.prompt).not.toContain('[AgentMesh Memory Enabled]');
    expect(captured.mcpConfigPath).toBeNull();
  });

  it('resolves per-model contextWindowTokens for aip-wrapped claude and codex turns', async () => {
    const server = http.createServer((req, res) => {
      if (req.url === '/v1/models' && req.headers.authorization === 'Bearer aip-turn-tok') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              { id: 'qwen4-35b-a3b', context_length: 1_000_000 },
              { id: 'qwen3.8-flash-next', max_model_len: 512_000 },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const aipImplPath = await writeStubCli(
        binDir,
        'aip-ctx-impl',
        `
        const args = process.argv.slice(2);
        if (args[0] === 'claude-settings') {
          process.stdout.write(JSON.stringify({ env: { ANTHROPIC_BASE_URL: ${JSON.stringify(baseUrl)} } }) + '\\n');
          process.exit(0);
        }
        if (args[0] === 'token') {
          process.stdout.write('aip-turn-tok\\n');
          process.exit(0);
        }
        if (args[0] === 'claude') {
          // Claude CLI reports a hardcoded 200000 modelUsage window; aip lookup should override with 1_000_000
          process.stdout.write(JSON.stringify({
            type: 'result',
            subtype: 'success',
            session_id: 'cl-aip-1',
            result: 'Claude via aip ok',
            usage: { input_tokens: 1200, output_tokens: 100, cache_read_input_tokens: 8000 },
            modelUsage: { 'qwen4-35b-a3b': { contextWindow: 200000 } },
          }) + '\\n');
          process.exit(0);
        }
        if (args[0] === 'codex') {
          process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'cd-aip-1' }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Codex via aip ok' } }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 900, output_tokens: 50, cached_input_tokens: 3000 } }) + '\\n');
          process.exit(0);
        }
        process.exit(1);
        `,
      );
      const aipBin = path.join(binDir, 'aip');
      await fs.writeFile(
        aipBin,
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(aipImplPath)} "$@"\n`,
        { encoding: 'utf8', mode: 0o755 },
      );
      await fs.chmod(aipBin, 0o755);

      const executor = new HarnessTurnExecutor({
        stateRoot: stateDir,
        allowedWrapperBinaries: ['aip'],
        baseEnv: {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        },
      });

      const claudeEvents: RunnerTurnEvent[] = [];
      const claudeRes = await executor.executeTurn(
        makeTurnRequest(worktreeDir, {
          harness: 'claude',
          model: 'qwen4-35b-a3b',
          commandPrefix: ['aip'],
        }),
        (e) => {
          RunnerTurnEventSchema.parse(e);
          claudeEvents.push(e);
        },
        new AbortController().signal,
      );
      expect(claudeRes.status).toBe('completed');
      expect(claudeRes.usage?.contextWindowTokens).toBe(1_000_000);
      const claudeUsageEvt = claudeEvents.find((e) => e.type === 'usage_recorded');
      expect(claudeUsageEvt?.type === 'usage_recorded' && claudeUsageEvt.contextWindowTokens).toBe(
        1_000_000,
      );

      const codexEvents: RunnerTurnEvent[] = [];
      const codexRes = await executor.executeTurn(
        makeTurnRequest(worktreeDir, {
          harness: 'codex',
          model: 'qwen3.8-flash-next',
          commandPrefix: ['aip'],
        }),
        (e) => {
          RunnerTurnEventSchema.parse(e);
          codexEvents.push(e);
        },
        new AbortController().signal,
      );
      expect(codexRes.status).toBe('completed');
      expect(codexRes.usage?.contextWindowTokens).toBe(512_000);
      const codexUsageEvt = codexEvents.find((e) => e.type === 'usage_recorded');
      expect(codexUsageEvt?.type === 'usage_recorded' && codexUsageEvt.contextWindowTokens).toBe(
        512_000,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('propagates httpTimeoutMs to Codex stream_idle_timeout_ms + OPENAI_TIMEOUT (without forcing wire_api="chat") and Claude API_TIMEOUT_MS', async () => {
    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      baseEnv: {},
    });

    const codexInv = await executor.getAdapter('codex').buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'codex',
        model: 'local-model',
        baseUrl: 'http://my-workstation:8080/v1',
        httpTimeoutMs: 180_000,
        env: { OPENAI_API_KEY: 'local-key' },
      }),
      prompt: 'Analyze repo',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(codexInv.args).toContain('-c');
    expect(codexInv.args).toContain('model_providers.openai.stream_idle_timeout_ms=180000');
    expect(codexInv.args.join(' ')).not.toContain('wire_api');
    expect(codexInv.env.OPENAI_TIMEOUT).toBe('180000');
    expect(codexInv.env.OPENAI_BASE_URL).toBe('http://my-workstation:8080/v1');

    const claudeInv = await executor.getAdapter('claude').buildInvocation({
      request: makeTurnRequest(worktreeDir, {
        harness: 'claude',
        model: 'local-model',
        baseUrl: 'http://my-workstation:8080',
        httpTimeoutMs: 180_000,
        env: { API_KEY: 'local-key' },
      }),
      prompt: 'Analyze repo',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(claudeInv.env.API_TIMEOUT_MS).toBe('180000');
    expect(claudeInv.env.ANTHROPIC_BASE_URL).toBe('http://my-workstation:8080');
  });

  it('prevents contextTokens inflation and cache-read double-counting across agy, copilot, and codex adapters', () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });

    // 1. Agy: preserves lastStepContextTokens from step_update (without double-counting
    // cacheReadTokens on Gemini/OpenAI-style input_tokens) even when result reports cumulative totals.
    const agyParser = executor.getAdapter('agy').createOutputParser({
      request: makeTurnRequest(worktreeDir, { harness: 'agy' }),
      emit: () => {},
      messageId: 'msg-agy-ctx',
    });
    for (const ev of [
      {
        event: 'step_update',
        step_update: {
          step_type: 'agent_response',
          text_delta: 'Running tool...',
          state: 'DONE',
          usage: { input_tokens: 10_000, cache_read_tokens: 6_000, output_tokens: 100 },
        },
      },
      {
        event: 'step_update',
        step_update: { step_type: 'tool', step_id: 't1', tool_name: 'bash', state: 'DONE' },
      },
      {
        event: 'step_update',
        step_update: {
          step_type: 'agent_response',
          text_delta: 'Done.',
          state: 'DONE',
          usage: { input_tokens: 14_500, cache_read_tokens: 9_000, output_tokens: 200 },
        },
      },
      {
        event: 'result',
        usage: { input_tokens: 17_010_000, cache_read_tokens: 12_000_000, output_tokens: 5_000 },
      },
    ]) {
      agyParser.feedStdoutLine(JSON.stringify(ev));
    }
    const agySummary = agyParser.finalize(0, null);
    expect(agySummary.usage?.contextTokens).toBe(14_500);
    expect(agySummary.usage?.inputTokens).toBe(17_010_000);

    // 2. Copilot: preserves lastStepContextTokens from assistant.message / assistant.usage
    // and leaves contextTokens undefined when sawAnyTool is true without per-step usage.
    const copilotEvents: RunnerTurnEvent[] = [];
    const copilotParser = executor.getAdapter('copilot').createOutputParser({
      request: makeTurnRequest(worktreeDir, { harness: 'copilot' }),
      emit: (e) => copilotEvents.push(e),
      messageId: 'msg-cop-ctx',
    });
    for (const ev of [
      {
        type: 'assistant.message',
        data: { content: 'Step 1', usage: { inputTokens: 8_000, cacheReadTokens: 5_000, outputTokens: 50 } },
      },
      { type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'view' } },
      { type: 'tool.execution_complete', data: { toolCallId: 'c1', toolName: 'view', success: true } },
      {
        type: 'assistant.usage',
        data: { inputTokens: 12_200, cacheReadTokens: 8_000, outputTokens: 120 },
      },
      {
        type: 'session.usage',
        data: { inputTokens: 250_000, cacheReadTokens: 180_000, outputTokens: 2_000 },
      },
    ]) {
      copilotParser.feedStdoutLine(JSON.stringify(ev));
    }
    const copilotSummary = copilotParser.finalize(0, null);
    expect(copilotSummary.usage?.contextTokens).toBe(12_200);
    expect(copilotEvents.find((e) => e.type === 'usage_recorded')).toMatchObject({
      contextTokens: 12_200,
      inputTokens: 250_000,
    });

    const copilotNoStepParser = executor.getAdapter('copilot').createOutputParser({
      request: makeTurnRequest(worktreeDir, { harness: 'copilot' }),
      emit: () => {},
      messageId: 'msg-cop-nostep',
    });
    for (const ev of [
      { type: 'tool.execution_start', data: { toolCallId: 'c1', toolName: 'bash' } },
      { type: 'tool.execution_complete', data: { toolCallId: 'c1', toolName: 'bash', success: true } },
      { type: 'result', data: { usage: { inputTokens: 95_000, cacheReadTokens: 70_000, outputTokens: 900 } } },
    ]) {
      copilotNoStepParser.feedStdoutLine(JSON.stringify(ev));
    }
    expect(copilotNoStepParser.finalize(0, null).usage?.contextTokens).toBeUndefined();

    // 3. Codex: single-step turn derives contextTokens = inputTokens without adding cached_input_tokens
    const codexSingleParser = executor.getAdapter('codex').createOutputParser({
      request: makeTurnRequest(worktreeDir, { harness: 'codex' }),
      emit: () => {},
      messageId: 'msg-codex-single',
    });
    codexSingleParser.feedStdoutLine(
      JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Hi' } }),
    );
    codexSingleParser.feedStdoutLine(
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 9_000, cached_input_tokens: 4_000, output_tokens: 120 },
      }),
    );
    expect(codexSingleParser.finalize(0, null).usage?.contextTokens).toBe(9_000);
  });

  it('propagates discovered model contextWindowTokens and reasoningChars into usage_recorded and breakdown', async () => {
    recordDiscoveredModelContextWindows('codex', [
      {
        id: 'future-custom-codex',
        displayName: 'Future Custom Codex',
        description: null,
        source: 'cli',
        contextWindowTokens: 768_000,
      },
    ]);

    const stubBin = await writeStubCli(
      binDir,
      'fake-codex-discovered',
      `
      const lines = [
        { type: 'thread.started', thread_id: 'thr_disc_1' },
        { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'Thinking deeply about context accounting across many tokens.' } },
        { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Done.' } },
        { type: 'turn.completed', usage: { input_tokens: 10_000, cached_input_tokens: 2_000, output_tokens: 150 } },
      ];
      for (const l of lines) process.stdout.write(JSON.stringify(l) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { codex: stubBin },
    });

    const events: RunnerTurnEvent[] = [];
    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        model: 'future-custom-codex',
      }),
      (e) => {
        RunnerTurnEventSchema.parse(e);
        events.push(e);
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    expect(result.usage?.contextWindowTokens).toBe(768_000);
    const usageEvt = events.find((e) => e.type === 'usage_recorded');
    expect(usageEvt?.type === 'usage_recorded' && usageEvt.contextWindowTokens).toBe(768_000);

    const breakdownItems = result.usage?.contextBreakdown?.items ?? [];
    expect(breakdownItems.some((i) => i.key === 'reasoning')).toBe(true);
    expect(breakdownItems.some((i) => i.key === 'unattributed')).toBe(true);
    expect(breakdownItems.some((i) => i.key === 'system_prompt')).toBe(false);
  });

  it('isolates GH_CONFIG_DIR in isolateCopilotEnvironment and enriches model_unavailable diagnostics', async () => {
    const defaultEnv = await isolateCopilotEnvironment({
      baseEnv: {},
      stateRoot: stateDir,
    });
    expect(defaultEnv.GH_CONFIG_DIR).toBe(path.join(stateDir, '.copilot-gh-iso'));

    const profileEnv = await isolateCopilotEnvironment({
      baseEnv: {},
      stateRoot: stateDir,
      cliProfile: 'beeline-work',
    });
    expect(profileEnv.GH_CONFIG_DIR).toBe(
      path.join(stateDir, 'copilot', 'beeline-work', '.gh-iso'),
    );

    const explicitEnv = await isolateCopilotEnvironment({
      baseEnv: {},
      requestEnv: { GH_CONFIG_DIR: '/custom/gh-config' },
      stateRoot: stateDir,
    });
    expect(explicitEnv.GH_CONFIG_DIR).toBe('/custom/gh-config');

    const classified = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'Execution failed: Model "gemini-4-neon" is not available.',
      stdout: '',
    });
    expect(classified.errorCode).toBe('model_unavailable');
    expect(classified.httpStatus).toBe(400);
    expect(classified.retryable).toBe(true);

    const fakeHome = path.join(rootDir, 'win-home');
    await fs.mkdir(path.join(fakeHome, '.copilot'), { recursive: true });
    await fs.writeFile(
      path.join(fakeHome, '.copilot', 'config.json'),
      JSON.stringify({ lastLoggedInUser: { login: 'chris-personal' } }),
    );
    const stubCopilot = await writeStubCli(
      binDir,
      'fail-copilot-model',
      `
      process.stderr.write('Execution failed: Model "gemini-4-neon" is not available.\\n');
      process.exit(1);
      `,
    );
    const { COPILOT_HOME: _ignoredCopilotHome, ...cleanEnv } = process.env;
    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { copilot: stubCopilot },
      baseEnv: { ...cleanEnv, HOME: fakeHome },
    });
    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'copilot',
        model: 'gemini-4-neon',
        runnerId: 'Chris Desktop',
      }),
      () => {},
      new AbortController().signal,
    );
    expect(res.status).toBe('failed');
    expect(res.errorCode).toBe('model_unavailable');
    expect(res.error).toContain('Chris Desktop');
    expect(res.error).toContain('chris-personal');
    expect(res.error).toContain('copilot update');
  });

  it('classifies "API Error: 503" with colon as 503 service_unavailable and caps Claude SDK retries', async () => {
    const classified = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: 'API Error: 503 The model server (titanium) is offline',
      stdout: '',
    });
    expect(classified).toMatchObject({
      errorCode: 'service_unavailable',
      httpStatus: 503,
      retryable: true,
    });

    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });
    const claudeInv = await executor.getAdapter('claude').buildInvocation({
      request: makeTurnRequest(worktreeDir, { harness: 'claude', mode: 'autopilot' }),
      prompt: 'hi',
      stagedAttachments: [],
      stateRoot: stateDir,
      baseEnv: {},
    });
    expect(claudeInv.env.ANTHROPIC_MAX_RETRIES).toBe('1');
    expect(claudeInv.env.CLAUDE_CODE_MAX_RETRIES).toBe('1');
  });

  it('strips inherited NODE_ENV=production from subprocess env while honoring explicit request.env.NODE_ENV', async () => {
    const captureEnvPath = path.join(rootDir, 'captured-node-env.json');
    const stub = await writeStubCli(
      binDir,
      'capture-node-env',
      `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(captureEnvPath)}, JSON.stringify({ nodeEnv: process.env.NODE_ENV ?? null }));
      process.stdout.write(JSON.stringify({ type: 'result', result: 'ok' }) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { claude: stub },
      baseEnv: { ...process.env, NODE_ENV: 'production' },
    });

    await executor.executeTurn(
      makeTurnRequest(worktreeDir, { harness: 'claude' }),
      () => {},
      new AbortController().signal,
    );
    expect(JSON.parse(await fs.readFile(captureEnvPath, 'utf8')).nodeEnv).toBeNull();

    await executor.executeTurn(
      makeTurnRequest(worktreeDir, { harness: 'claude', env: { NODE_ENV: 'development' } }),
      () => {},
      new AbortController().signal,
    );
    expect(JSON.parse(await fs.readFile(captureEnvPath, 'utf8')).nodeEnv).toBe('development');
  });

  it('parses Copilot CLI assistant.message outputTokens and session.usage_checkpoint prompt_tokens', async () => {
    const stubCopilot = await writeStubCli(
      binDir,
      'copilot-usage-checkpoint',
      `
      const events = [
        { type: 'session.start', data: { sessionId: 'cop-usage-1' } },
        { type: 'assistant.message_delta', data: { deltaContent: 'ok' } },
        { type: 'assistant.message', data: { messageId: 'msg-1', content: 'ok', outputTokens: 41 } },
        {
          type: 'session.usage_checkpoint',
          data: {
            totalPremiumRequests: 0.33,
            promptCacheBreakState: [
              {
                conversation: 'main',
                lastActiveModel: 'claude-haiku-4.5',
                models: {
                  'claude-haiku-4.5': {
                    model_call_id: 'call-1',
                    prompt_tokens: 21176,
                    cache_read: 5000,
                    cache_write: 16176,
                  },
                },
              },
            ],
          },
        },
        { type: 'result', sessionId: 'cop-usage-1', exitCode: 0, usage: { premiumRequests: 0.33 } },
      ];
      for (const ev of events) {
        process.stdout.write(JSON.stringify(ev) + '\\n');
      }
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { copilot: stubCopilot },
    });
    const events: RunnerTurnEvent[] = [];
    const res = await executor.executeTurn(
      makeTurnRequest(worktreeDir, { harness: 'copilot', model: 'claude-haiku-4.5' }),
      (ev) => events.push(ev),
      new AbortController().signal,
    );

    expect(res.status).toBe('completed');
    expect(res.usage).toMatchObject({
      inputTokens: 21176,
      outputTokens: 41,
      cacheReadTokens: 5000,
      cacheWriteTokens: 16176,
      contextTokens: 21176,
    });
    const usageEv = events.find((e) => e.type === 'usage_recorded');
    expect(usageEv).toMatchObject({
      type: 'usage_recorded',
      inputTokens: 21176,
      outputTokens: 41,
    });
  });

  it('pipes prompts exceeding 4000 chars via stdin across all 4 adapters to avoid ENAMETOOLONG', async () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });
    const shortPrompt = 'Short prompt';
    const longPrompt = 'x'.repeat(4_500);

    for (const harness of ['copilot', 'claude', 'codex', 'agy'] as const) {
      const adapter = executor.getAdapter(harness);
      const shortInv = await adapter.buildInvocation({
        request: makeTurnRequest(worktreeDir, { harness }),
        prompt: shortPrompt,
        stagedAttachments: [],
        stateRoot: stateDir,
        baseEnv: {},
      });
      expect(shortInv.stdin).toBeUndefined();
      expect(shortInv.args).toContain(shortPrompt);

      const longInv = await adapter.buildInvocation({
        request: makeTurnRequest(worktreeDir, { harness }),
        prompt: longPrompt,
        stagedAttachments: [],
        stateRoot: stateDir,
        baseEnv: {},
      });
      expect(longInv.stdin).toBe(longPrompt);
      expect(longInv.args).not.toContain(longPrompt);
      if (harness === 'copilot') {
        expect(longInv.args).not.toContain('-p');
      } else if (harness === 'agy') {
        expect(longInv.args).not.toContain('-p');
        expect(longInv.args).toContain('--print');
        expect(longInv.args).toContain('--output-format');
        expect(longInv.args).toContain('stream-json');
      } else if (harness === 'claude') {
        expect(longInv.args).toContain('-p');
      } else if (harness === 'codex') {
        expect(longInv.args[longInv.args.length - 1]).toBe('-');
      }
    }

    // Verify HarnessTurnExecutor pipes stdin into the spawned process
    const stdinCapturePath = path.join(rootDir, 'stdin-capture.txt');
    const stubCopilot = await writeStubCli(
      binDir,
      'stub-copilot-stdin',
      `
      const fs = require('node:fs');
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => { data += chunk; });
      process.stdin.on('end', () => {
        fs.writeFileSync(${JSON.stringify(stdinCapturePath)}, data);
        process.stdout.write(JSON.stringify({ type: 'assistant.message', sessionId: 'cop-stdin-1', data: { content: 'Read from stdin' } }) + '\\n');
      });
      `,
    );

    let copilotStubBin = stubCopilot;
    if (process.platform === 'win32') {
      copilotStubBin = path.join(binDir, 'stub-copilot-stdin.cmd');
      await fs.writeFile(
        copilotStubBin,
        `@echo off\r\n"${process.execPath}" "${stubCopilot}" %*\r\n`,
        'utf8',
      );
    }

    const execWithStub = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { copilot: copilotStubBin },
    });
    const res = await execWithStub.executeTurn(
      makeTurnRequest(worktreeDir, { harness: 'copilot', prompt: longPrompt }),
      () => {},
      new AbortController().signal,
    );
    expect(res.status).toBe('completed');
    expect(res.finalText).toBe('Read from stdin');
    expect(await fs.readFile(stdinCapturePath, 'utf8')).toBe(longPrompt);
  });

  it('maps thinkingLevel to the expected CLI effort flags across all 4 adapters', async () => {
    const executor = new HarnessTurnExecutor({ stateRoot: stateDir });

    const build = (harness: 'claude' | 'codex' | 'copilot' | 'agy', thinkingLevel?: 'off' | 'high' | 'max' | null) =>
      executor.getAdapter(harness).buildInvocation({
        request: makeTurnRequest(worktreeDir, { harness, thinkingLevel }),
        prompt: 'hello',
        stagedAttachments: [],
        stateRoot: stateDir,
        baseEnv: {},
      });

    // Claude: --effort <low..max>, omits flag on 'off'
    expect((await build('claude', 'high')).args).toEqual(expect.arrayContaining(['--effort', 'high']));
    expect((await build('claude', 'max')).args).toEqual(expect.arrayContaining(['--effort', 'max']));
    expect((await build('claude', 'off')).args).not.toContain('--effort');
    expect((await build('claude', null)).args).not.toContain('--effort');

    // Codex: -c model_reasoning_effort=<none|low|medium|high|xhigh>, max -> xhigh
    expect((await build('codex', 'off')).args).toEqual(expect.arrayContaining(['-c', 'model_reasoning_effort=none']));
    expect((await build('codex', 'high')).args).toEqual(expect.arrayContaining(['-c', 'model_reasoning_effort=high']));
    expect((await build('codex', 'max')).args).toEqual(expect.arrayContaining(['-c', 'model_reasoning_effort=xhigh']));

    // Copilot: --reasoning-effort <none|low..max>
    expect((await build('copilot', 'off')).args).toEqual(expect.arrayContaining(['--reasoning-effort', 'none']));
    expect((await build('copilot', 'max')).args).toEqual(expect.arrayContaining(['--reasoning-effort', 'max']));

    // Agy: --effort <none|low..max>
    expect((await build('agy', 'off')).args).toEqual(expect.arrayContaining(['--effort', 'none']));
    expect((await build('agy', 'high')).args).toEqual(expect.arrayContaining(['--effort', 'high']));
    expect((await build('agy', 'max')).args).toEqual(expect.arrayContaining(['--effort', 'max']));
  });

  it('classifyHarnessError filters non-error JSON-RPC 2.0 stdout frames and extracts JSON-RPC error messages', () => {
    const onlyProtocolFrames = classifyHarnessError({
      exitCode: null,
      signal: 'SIGTERM',
      aborted: false,
      stderr: '',
      stdout: [
        JSON.stringify({ jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } }),
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '### Session' } } },
        }),
      ].join('\n'),
    });
    expect(onlyProtocolFrames.message).toBe('Process terminated by signal SIGTERM');
    expect(onlyProtocolFrames.message).not.toContain('jsonrpc');

    const withJsonRpcError = classifyHarnessError({
      exitCode: 1,
      signal: null,
      aborted: false,
      stderr: '',
      stdout: [
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'Backend overloaded' } }),
      ].join('\n'),
    });
    expect(withJsonRpcError.message).toBe('Backend overloaded');
  });

  it('uses resolveCompanionVaultKeys to inject XDG_CONFIG_HOME for companion preflight and wrapped commandPrefix', async () => {
    const { applyAuthVaultBundle, computeAuthBundleHash, getAuthVaultScopeDir } = await import(
      './auth-bundle.js'
    );
    const companionUuid = '55555555-6666-4777-8888-999999999999';
    const files = [
      {
        relativePath: '.config/aip/session.json',
        contentBase64: Buffer.from(
          JSON.stringify({
            access_token: 'uuid_turn_token',
            refresh_token: 'refresh_turn',
            expires_at: 4_102_444_800,
          }),
        ).toString('base64'),
      },
    ];
    await applyAuthVaultBundle(stateDir, {
      scopeType: 'companion',
      scopeKey: companionUuid,
      cliProfile: '',
      contentHash: computeAuthBundleHash(files),
      version: 1,
      files,
    });

    const expectedXdg = path.join(
      getAuthVaultScopeDir(stateDir, 'companion', companionUuid, ''),
      '.config',
    );
    let preflightEnv: NodeJS.ProcessEnv | undefined;
    const seenXdgFile = path.join(stateDir, 'seen-wrapper-xdg.txt');

    const wrapperStub = await writeStubCli(
      binDir,
      'aip',
      `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(seenXdgFile)}, process.env.XDG_CONFIG_HOME || 'missing');
process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
`,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      baseEnv: { PATH: process.env.PATH },
      enableBaseUrlPreflight: true,
      allowedWrapperBinaries: [wrapperStub, 'aip'],
      resolveCompanionVaultKeys: (binary) =>
        binary === 'aip' || binary === path.basename(wrapperStub)
          ? [companionUuid, 'SpenceAI', 'aip']
          : [binary],
      preflightExecImpl: async (_cmd, _args, opts) => {
        preflightEnv = opts?.env;
        return {
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          timedOut: false,
          aborted: false,
        };
      },
    });

    const events: RunnerTurnEvent[] = [];
    await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        harness: 'codex',
        commandPrefix: [wrapperStub, 'run', '--'],
        healthCheckCommand: ['aip', 'status'],
      }),
      (ev) => {
        events.push(ev);
      },
      new AbortController().signal,
    );

    const seenWrapperXdg = await fs.readFile(seenXdgFile, 'utf8');
    expect(preflightEnv?.XDG_CONFIG_HOME).toBe(expectedXdg);
    expect(seenWrapperXdg).toBe(expectedXdg);
    expect(events.some((e) => e.type === 'turn_completed')).toBe(true);
  });
});
