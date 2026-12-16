import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RunnerTurnEventSchema, type RunnerTurnEvent } from '@agentmesh/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractToolError, selectPermissionOutcome } from './agy-acp-client.js';
import { HarnessTurnExecutor } from './index.js';
import type { HarnessTurnRequest } from './types.js';

async function writeCrossPlatformNodeStub(
  dir: string,
  name: string,
  jsBody: string,
): Promise<string> {
  if (process.platform === 'win32') {
    const scriptPath = path.join(dir, `${name}.cjs`);
    const cmdPath = path.join(dir, `${name}.cmd`);
    await fs.writeFile(scriptPath, jsBody, 'utf8');
    await fs.writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.cjs" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const binPath = path.join(dir, name);
  await fs.writeFile(binPath, `#!${process.execPath}\n${jsBody}`, {
    encoding: 'utf8',
    mode: 0o755,
  });
  await fs.chmod(binPath, 0o755);
  return binPath;
}

function makeTurnRequest(
  worktreePath: string,
  overrides: Partial<HarnessTurnRequest> = {},
): HarnessTurnRequest {
  return {
    sessionId: 'sess-acp-1',
    turnId: 'turn-acp-1',
    runnerId: 'runner-1',
    harness: 'agy',
    accountId: 'acct-agy-1',
    model: 'gemini-4-neon-high',
    tier: 'high',
    phase: 'implement',
    mode: 'autopilot',
    prompt: 'Fix the bug',
    worktreePath,
    ...overrides,
  };
}

describe('AgyHarnessAdapter ACP execution', () => {
  let rootDir: string;
  let stateDir: string;
  let worktreeDir: string;
  let binDir: string;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-agy-acp-test-'));
    stateDir = path.join(rootDir, 'state');
    worktreeDir = path.join(rootDir, 'worktree');
    binDir = path.join(rootDir, 'bin');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.mkdir(worktreeDir, { recursive: true });
    await fs.mkdir(binDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('executes full agy acp lifecycle, maps updates, refreshes /usage without leaking markdown, and populates exact contextTokens', async () => {
    const capturePath = path.join(rootDir, 'acp-capture.json');
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-acp',
      `
      const fs = require('node:fs');
      const readline = require('node:readline');

      const capturePath = ${JSON.stringify(capturePath)};
      const recorded = { argv: process.argv.slice(2), requests: [], notifications: [] };
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.id !== undefined) {
          recorded.requests.push(msg);
        } else {
          recorded.notifications.push(msg);
        }

        if (msg.method === 'initialize') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { _meta: { antigravity: { turnUsage: true } } },
            },
          });
          return;
        }

        if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'agy-acp-sess-100',
              models: {
                currentModelId: 'gemini-4-carbon-medium',
                availableModels: [
                  { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
                ],
              },
              configOptions: [
                {
                  id: 'model',
                  currentValue: 'gemini-4-carbon',
                  options: [{ value: 'gemini-4-carbon' }, { value: 'gemini-4-neon' }],
                },
                {
                  id: 'thought_level',
                  currentValue: 'medium',
                  options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
                },
              ],
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'agy-acp-sess-100',
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [{ name: 'usage', description: 'Show usage' }],
              },
            },
          });
          return;
        }

        if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
          return;
        }

        if (msg.method === 'session/prompt') {
          const text = msg.params?.prompt?.[0]?.text ?? '';
          if (text === '/usage') {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'agy-acp-sess-100',
                update: { sessionUpdate: 'usage_update', used: 42500, size: 1048576 },
              },
            });
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'agy-acp-sess-100',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Context: 42,500 / 1,048,576 tokens' },
                },
              },
            });
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            return;
          }

          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'agy-acp-sess-100',
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text: 'Inspecting files...' },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'agy-acp-sess-100',
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'tc-1',
                title: 'read_file',
                rawInput: { path: 'README.md' },
                status: 'in_progress',
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'agy-acp-sess-100',
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc-1',
                status: 'completed',
                rawOutput: 'ok',
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'agy-acp-sess-100',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'All fixed!' },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              stopReason: 'end_turn',
              usage: { input_tokens: 1200, output_tokens: 80, cache_read_tokens: 500 },
            },
          });
          return;
        }

        if (msg.method === 'session/close') {
          fs.writeFileSync(capturePath, JSON.stringify(recorded), 'utf8');
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
          process.exit(0);
        }
      });
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
    });

    const events: RunnerTurnEvent[] = [];
    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir),
      (ev) => {
        RunnerTurnEventSchema.parse(ev);
        events.push(ev);
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    expect(result.externalSessionId).toBe('agy-acp-sess-100');
    expect(result.finalText).toBe('All fixed!');
    expect(result.finalText).not.toContain('42,500');
    expect(result.usage).toMatchObject({
      inputTokens: 1200,
      outputTokens: 80,
      cacheReadTokens: 500,
      contextTokens: 42500,
      contextWindowTokens: 1048576,
    });
    expect(result.usage?.contextBreakdown?.source).toBe('estimated');
    expect(result.usage?.contextBreakdown?.items.length).toBeGreaterThan(0);

    const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as {
      argv: string[];
      requests: Array<{ method: string; params: Record<string, unknown> }>;
    };
    expect(captured.argv).toEqual(['acp']);
    expect(captured.requests.map((r) => r.method)).toEqual([
      'initialize',
      'session/new',
      'session/set_mode',
      'session/set_config_option',
      'session/set_config_option',
      'session/prompt',
      'session/prompt',
      'session/close',
    ]);
    expect(captured.requests[2]?.params).toEqual({
      sessionId: 'agy-acp-sess-100',
      modeId: 'auto',
    });
    expect(captured.requests[3]?.params).toEqual({
      sessionId: 'agy-acp-sess-100',
      configId: 'model',
      value: 'gemini-4-neon',
    });
    expect(captured.requests[4]?.params).toEqual({
      sessionId: 'agy-acp-sess-100',
      configId: 'thought_level',
      value: 'high',
    });

    const usageEvent = events.find((e) => e.type === 'usage_recorded');
    expect(usageEvent).toMatchObject({
      type: 'usage_recorded',
      contextTokens: 42500,
      contextWindowTokens: 1048576,
    });
  });

  it('maps ACP session/resume "Failed to read session" error to session_not_found', async () => {
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-acp-missing',
      `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/resume') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Failed to read session missing-sess-1' },
          });
          setTimeout(() => process.exit(1), 20);
        }
      });
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
    });

    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir, { externalSessionId: 'missing-sess-1' }),
      () => {},
      new AbortController().signal,
    );

    expect(result.status).toBe('failed');
    expect(result.errorCode).toBe('session_not_found');
  });

  it('enforces plan mode and denies permission requests, and handles AbortSignal via session/cancel', async () => {
    const capturePath = path.join(rootDir, 'acp-plan-cancel.json');
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-acp-plan',
      `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const capturePath = ${JSON.stringify(capturePath)};
      const recorded = { permissionResponse: null, cancelled: false, modeId: null };
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-plan-1' } });
        } else if (msg.method === 'session/set_mode') {
          recorded.modeId = msg.params?.modeId;
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          send({
            jsonrpc: '2.0',
            id: 9001,
            method: 'session/request_permission',
            params: {
              sessionId: 'agy-plan-1',
              options: [
                { optionId: 'allow-once', kind: 'allow_once', name: 'Allow' },
                { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
              ],
            },
          });
        } else if (msg.id === 9001) {
          recorded.permissionResponse = msg.result;
          fs.writeFileSync(capturePath, JSON.stringify(recorded), 'utf8');
        } else if (msg.method === 'session/cancel') {
          recorded.cancelled = true;
          fs.writeFileSync(capturePath, JSON.stringify(recorded), 'utf8');
          process.exit(0);
        }
      });
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
    });

    const controller = new AbortController();
    const turnPromise = executor.executeTurn(
      makeTurnRequest(worktreeDir, { mode: 'plan', model: '' }),
      () => {},
      controller.signal,
    );

    // Wait until permission response has been recorded before cancelling
    for (let i = 0; i < 40; i += 1) {
      const exists = await fs
        .access(capturePath)
        .then(() => true)
        .catch(() => false);
      if (exists) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    controller.abort('User cancelled plan turn');
    const result = await turnPromise;

    expect(result.status).toBe('cancelled');
    const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as {
      modeId: string;
      permissionResponse: { outcome: { outcome: string; optionId: string } };
      cancelled: boolean;
    };
    expect(captured.modeId).toBe('plan');
    expect(captured.permissionResponse).toEqual({
      outcome: { outcome: 'selected', optionId: 'reject-once' },
    });
    expect(captured.cancelled).toBe(true);
  });

  it('falls back to legacy stream-json when agy acp fails during initialize', async () => {
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-legacy',
      `
      const args = process.argv.slice(2);
      if (args[0] === 'acp') {
        process.stderr.write('Unknown command: acp\\n');
        process.exit(2);
      }
      process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'legacy-conv-1' }) + '\\n');
      process.stdout.write(JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'legacy-conv-1',
          status: 'SUCCESS',
          response: 'Legacy stream-json response',
          usage: { input_tokens: 50, output_tokens: 10 },
        },
      }) + '\\n');
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
    });

    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir),
      () => {},
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    expect(result.externalSessionId).toBe('legacy-conv-1');
    expect(result.finalText).toBe('Legacy stream-json response');
    expect(result.usage?.inputTokens).toBe(50);
  });
});

describe('agy-acp-client Plan Mode permissions and tool error extraction', () => {
  const options = [
    { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'allow-always', kind: 'allow_always', name: 'Allow always' },
    { optionId: 'reject-once', kind: 'reject_once', name: 'Reject once' },
  ];

  it('allows read-only ACP tool kinds in Plan Mode and rejects mutating/execute/unknown kinds', () => {
    for (const kind of ['read', 'search', 'think', 'fetch']) {
      expect(selectPermissionOutcome({ toolCall: { kind }, options }, false)).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      });
    }

    for (const kind of ['edit', 'delete', 'move', 'execute', 'other', undefined]) {
      const toolCall = kind ? { kind } : {};
      expect(selectPermissionOutcome({ toolCall, options }, false)).toEqual({
        outcome: { outcome: 'selected', optionId: 'reject-once' },
      });
    }

    // Autopilot mode continues to allow mutating kinds
    expect(selectPermissionOutcome({ toolCall: { kind: 'execute' }, options }, true)).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-always' },
    });
  });

  it('extracts tool errors from update.content, rawOutput string/stderr/message, and update.message', () => {
    expect(extractToolError({ error: 'Direct error' })).toBe('Direct error');
    expect(extractToolError({ rawOutput: 'Permission denied reading /tmp/img.png' })).toBe(
      'Permission denied reading /tmp/img.png',
    );
    expect(
      extractToolError({ rawOutput: { stderr: 'line 1\n  line 2\nline 3' } }),
    ).toBe('line 1 line 2 line 3');
    expect(extractToolError({ rawOutput: { message: 'File not found' } })).toBe('File not found');
    expect(extractToolError({ message: 'Tool timed out' })).toBe('Tool timed out');
    expect(
      extractToolError({
        content: [{ type: 'text', text: 'Failed to inspect attachment: ENOENT' }],
      }),
    ).toBe('Failed to inspect attachment: ENOENT');
    expect(extractToolError({})).toBeUndefined();
  });
});
