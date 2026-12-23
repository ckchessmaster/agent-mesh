import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RunnerTurnEventSchema, type RunnerTurnEvent } from '@agentmesh/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  extractAcpPermissionTargetPath,
  extractToolError,
  isAllowedAgyPlanArtifactWrite,
  isAllowedPlanModeMcpTool,
  isPathInsideDir,
  resolveAcpModeId,
  resolveAgyBrainArtifactDir,
  selectPermissionOutcome,
  verifyNoSymlinkEscape,
} from './agy-acp-client.js';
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
    expect(captured.argv).toEqual(['acp', '--dangerously-skip-permissions']);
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
      modeId: 'accept-edits',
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
      const recorded = { argv: process.argv.slice(2), permissionResponse: null, cancelled: false, modeId: null };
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
      argv: string[];
      modeId: string;
      permissionResponse: { outcome: { outcome: string; optionId: string } };
      cancelled: boolean;
    };
    expect(captured.argv).toEqual(['acp']);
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
  it('retries session/set_mode with accept-edits when auto mode is rejected as unavailable', async () => {
    const capturePath = path.join(rootDir, 'acp-auto-fallback.json');
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-acp-auto-fallback',
      `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const capturePath = ${JSON.stringify(capturePath)};
      const modeIds = [];
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'agy-auto-fallback-1',
              modes: {
                availableModes: [
                  { id: 'default' },
                  { id: 'auto' },
                  { id: 'accept-edits' },
                  { id: 'plan' },
                ],
              },
            },
          });
        } else if (msg.method === 'session/set_mode') {
          modeIds.push(msg.params?.modeId);
          if (msg.params?.modeId === 'auto') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32602,
                message: 'Auto mode is not available: it needs the OS terminal sandbox and may not be rolled out to you yet',
              },
            });
          } else {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        } else if (msg.method === 'session/prompt') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'agy-auto-fallback-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered via accept-edits' } },
            },
          });
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') {
          fs.writeFileSync(capturePath, JSON.stringify({ modeIds }), 'utf8');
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

    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir, { model: '' }),
      () => {},
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('Recovered via accept-edits');
    const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as { modeIds: string[] };
    expect(captured.modeIds).toEqual(['auto', 'accept-edits']);
  });

  it('completes cleanly when agy acp ignores session/close and must be killed during post-prompt teardown, and parses cachedReadTokens + /usage markdown context fallback', async () => {
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-acp-lingering',
      `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      // Keep process alive even after stdin closes so killProcessTree must terminate it
      const keepAlive = setInterval(() => {}, 10000);
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-linger-1' } });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'agy-linger-1',
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [{ name: 'usage', description: 'Show usage' }],
              },
            },
          });
        } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params?.prompt?.[0]?.text ?? '';
          if (text === '/usage') {
            // Emit only markdown agent_message_chunk (no usage_update)
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'agy-linger-1',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: {
                    type: 'text',
                    text: '### Session\\n- Context: 112004 / 1048576 tokens (11%)\\n### Quota\\n- 95% remaining',
                  },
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
              sessionId: 'agy-linger-1',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Done!' },
              },
            },
          });
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              stopReason: 'end_turn',
              usage: {
                inputTokens: 1500,
                outputTokens: 90,
                cachedReadTokens: 1100,
                cachedWriteTokens: 200,
              },
            },
          });
        } else if (msg.method === 'session/close') {
          // Intentionally ignore session/close and stay alive
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      });
      rl.on('close', () => {
        // Intentionally stay alive after stdin EOF to exercise killProcessTree teardown
      });
      `,
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
    });

    const events: RunnerTurnEvent[] = [];
    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir, { model: '' }),
      (ev) => {
        RunnerTurnEventSchema.parse(ev);
        events.push(ev);
      },
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    expect(result.finalText).toBe('Done!');
    expect(result.finalText).not.toContain('112004');
    expect(result.usage).toMatchObject({
      inputTokens: 1500,
      outputTokens: 90,
      cacheReadTokens: 1100,
      cacheWriteTokens: 200,
      contextTokens: 112004,
      contextWindowTokens: 1048576,
    });
    const usageEvent = events.find((e) => e.type === 'usage_recorded');
    expect(usageEvent).toMatchObject({
      type: 'usage_recorded',
      cacheReadTokens: 1100,
      cacheWriteTokens: 200,
      contextTokens: 112004,
      contextWindowTokens: 1048576,
    });
  });

  function makeMinimalAcpStub(
    capturePath: string,
    opts: {
      mcpCapabilities?: Record<string, unknown> | null;
      rejectMcpServers?: boolean;
    } = {},
  ): string {
    const capsJson =
      opts.mcpCapabilities === null || opts.mcpCapabilities === undefined
        ? ''
        : `, agentCapabilities: { mcpCapabilities: ${JSON.stringify(opts.mcpCapabilities)} }`;
    const rejectCheck = opts.rejectMcpServers
      ? `if ((msg.params?.mcpServers ?? []).length > 0) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'invalid mcpServers entry' } });
            return;
          }`
      : '';
    return `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const capturePath = ${JSON.stringify(capturePath)};
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1${capsJson} } });
        } else if (msg.method === 'session/new') {
          ${rejectCheck}
          fs.writeFileSync(capturePath, JSON.stringify({
            mcpServers: msg.params?.mcpServers ?? [],
            agentsDirExists: fs.existsSync('.agents'),
          }));
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-mcp-1' } });
        } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') {
          process.exit(0);
        }
      });
    `;
  }

  it('mounts staged stdio MCP servers on session/new params.mcpServers and leaves the worktree clean', async () => {
    const capturePath = path.join(rootDir, 'acp-mcp-stdio.json');
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-acp-mcp-stdio',
      makeMinimalAcpStub(capturePath, { mcpCapabilities: { http: true } }),
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
      platform: 'linux',
    });

    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir, { model: '', computerUse: true }),
      () => {},
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as {
      mcpServers: Array<Record<string, unknown>>;
      agentsDirExists: boolean;
    };
    expect(captured.agentsDirExists).toBe(false);
    expect(captured.mcpServers).toHaveLength(1);
    expect(captured.mcpServers[0]).toMatchObject({
      name: 'playwright',
      command: 'npx',
      env: [],
    });
    expect((captured.mcpServers[0]!.args as string[])).toContain('@playwright/mcp@latest');
    // Normal agy acp turns never stage .agents/ in the repo worktree.
    await expect(fs.stat(path.join(worktreeDir, '.agents'))).rejects.toThrow();
  });

  it('mounts staged MCP servers on session/resume params.mcpServers when resuming an external session', async () => {
    const capturePath = path.join(rootDir, 'acp-mcp-resume.json');
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-acp-mcp-resume',
      `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const capturePath = ${JSON.stringify(capturePath)};
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
        } else if (msg.method === 'session/resume') {
          fs.writeFileSync(capturePath, JSON.stringify({
            sessionId: msg.params?.sessionId ?? null,
            mcpServers: msg.params?.mcpServers ?? [],
          }));
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params?.sessionId ?? 'agy-mcp-resume-1' } });
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unexpected session/new during resume' } });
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

    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        model: '',
        computerUse: true,
        externalSessionId: 'agy-mcp-resume-1',
      }),
      () => {},
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as {
      sessionId: string | null;
      mcpServers: Array<Record<string, unknown>>;
    };
    expect(captured.sessionId).toBe('agy-mcp-resume-1');
    expect(captured.mcpServers).toHaveLength(1);
    expect(captured.mcpServers[0]).toMatchObject({
      name: 'playwright',
      command: 'npx',
    });
  });

  it('sends native HTTP MCP entries with headers over the ACP pipe and writes no header file', async () => {
    const capturePath = path.join(rootDir, 'acp-mcp-http.json');
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-acp-mcp-http',
      makeMinimalAcpStub(capturePath, { mcpCapabilities: { http: true } }),
    );

    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
      platform: 'linux',
    });

    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        model: '',
        mcpServers: [
          {
            name: 'homelab-manager',
            transport: 'http',
            url: 'https://mcp.example.com/mcp',
            headers: { 'X-ControlPlane-Key': 'secret-pat' },
            allowInPlanMode: false,
          },
        ],
      }),
      () => {},
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as {
      mcpServers: Array<Record<string, unknown>>;
    };
    expect(captured.mcpServers).toEqual([
      {
        type: 'http',
        name: 'homelab-manager',
        url: 'https://mcp.example.com/mcp',
        headers: [{ name: 'X-ControlPlane-Key', value: 'secret-pat' }],
      },
    ]);
    // Headers ride the stdin pipe: no 0600 header file is ever staged.
    const mcpStateDir = path.join(stateDir, 'mcp');
    const stagedEntries = await fs
      .readdir(mcpStateDir)
      .catch(() => [] as string[]);
    expect(stagedEntries.filter((entry) => entry.includes('-headers-'))).toEqual([]);
  });

  it('falls back to the mcp-remote --header-file bridge with a warning when agy acp lacks HTTP capability', async () => {
    const capturePath = path.join(rootDir, 'acp-mcp-bridge.json');
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-acp-mcp-bridge',
      `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const capturePath = ${JSON.stringify(capturePath)};
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          // Old agy: advertises MCP but NOT streamable-HTTP capability.
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: false } } } });
        } else if (msg.method === 'session/new') {
          const servers = msg.params?.mcpServers ?? [];
          const headerEntry = servers.find((s) => s.name === 'homelab-manager');
          const args = headerEntry?.args ?? [];
          const headerFilePath = args[args.indexOf('--header-file') + 1];
          let headerFileContent = null;
          let headerFileMode = null;
          if (headerFilePath) {
            headerFileContent = fs.readFileSync(headerFilePath, 'utf8');
            headerFileMode = fs.statSync(headerFilePath).mode & 0o777;
          }
          fs.writeFileSync(capturePath, JSON.stringify({ servers, headerFileContent, headerFileMode }));
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-mcp-bridge-1' } });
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

    const warnings: string[] = [];
    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
      platform: 'linux',
      logger: {
        info() {},
        warn(message) {
          warnings.push(message);
        },
        error() {},
      },
    });

    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir, {
        model: '',
        mcpServers: [
          {
            name: 'homelab-manager',
            transport: 'http',
            url: 'https://mcp.example.com/mcp',
            headers: { 'X-ControlPlane-Key': 'secret-pat' },
            allowInPlanMode: false,
          },
        ],
      }),
      () => {},
      new AbortController().signal,
    );

    expect(result.status).toBe('completed');
    expect(
      warnings.some((w) => w.includes('did not advertise MCP streamable-HTTP capability')),
    ).toBe(true);

    const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as {
      servers: Array<{ name: string; command?: string; args?: string[] }>;
      headerFileContent: string | null;
      headerFileMode: number | null;
    };
    const bridge = captured.servers.find((s) => s.name === 'homelab-manager');
    expect(bridge?.args).toContain('mcp-remote@latest');
    expect(bridge?.args).toContain('https://mcp.example.com/mcp');
    expect(bridge?.args).toContain('--header-file');
    expect(bridge?.args).not.toContain('secret-pat');
    expect(captured.headerFileContent).toBe('X-ControlPlane-Key: secret-pat\n');
    expect(captured.headerFileMode).toBe(0o600);

    // Turn-end cleanup removes the staged secret header file.
    const headerFilePath = bridge!.args![bridge!.args!.indexOf('--header-file') + 1]!;
    await expect(fs.stat(headerFilePath)).rejects.toThrow();
  });

  it('warns with the failing server names and surfaces the error when session/new rejects mcpServers', async () => {
    const capturePath = path.join(rootDir, 'acp-mcp-reject.json');
    const stubBin = await writeCrossPlatformNodeStub(
      binDir,
      'fake-agy-acp-mcp-reject',
      makeMinimalAcpStub(capturePath, {
        mcpCapabilities: { http: true },
        rejectMcpServers: true,
      }),
    );

    const warnings: string[] = [];
    const executor = new HarnessTurnExecutor({
      stateRoot: stateDir,
      binaryOverrides: { agy: stubBin },
      platform: 'linux',
      logger: {
        info() {},
        warn(message) {
          warnings.push(message);
        },
        error() {},
      },
    });

    const result = await executor.executeTurn(
      makeTurnRequest(worktreeDir, { model: '', computerUse: true }),
      () => {},
      new AbortController().signal,
    );

    expect(result.status).toBe('failed');
    expect(result.error).toContain('invalid mcpServers entry');
    expect(
      warnings.some((w) => w.includes('rejected session/new') && w.includes('playwright')),
    ).toBe(true);
  });
});

describe('agy-acp-client Plan Mode permissions, mode resolution, and tool error extraction', () => {
  const options = [
    { optionId: 'allow-once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'allow-always', kind: 'allow_always', name: 'Allow always' },
    { optionId: 'reject-once', kind: 'reject_once', name: 'Reject once' },
  ];

  it('allows read-only and execute ACP tool kinds in Plan Mode and rejects mutating/unknown kinds', () => {
    for (const kind of ['read', 'search', 'think', 'fetch', 'execute']) {
      expect(selectPermissionOutcome({ toolCall: { kind }, options }, false)).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      });
    }

    for (const kind of ['edit', 'delete', 'move', 'other', undefined]) {
      const toolCall = kind ? { kind } : {};
      expect(selectPermissionOutcome({ toolCall, options }, false)).toEqual({
        outcome: { outcome: 'selected', optionId: 'reject-once' },
      });
    }

    // Autopilot mode continues to allow mutating kinds
    expect(selectPermissionOutcome({ toolCall: { kind: 'edit' }, options }, true)).toEqual({
      outcome: { outcome: 'selected', optionId: 'allow-always' },
    });
  });

  it('auto-approves allowlisted MCP server tools in Plan Mode across namespaced naming patterns and denies the rest', () => {
    const allowed = ['agentmesh-memory', 'agentmesh-skills', 'plan-safe'];

    // isAllowedPlanModeMcpTool matches toolName / name against every
    // namespaced agy naming pattern for an allowlisted server.
    expect(
      isAllowedPlanModeMcpTool({ toolName: 'mcp_agentmesh-memory_memory_search' }, allowed),
    ).toBe(true);
    expect(
      isAllowedPlanModeMcpTool({ toolName: 'mcp_am_agentmesh-memory_memory_save' }, allowed),
    ).toBe(true);
    expect(
      isAllowedPlanModeMcpTool({ name: 'mcp__agentmesh-memory__memory_get' }, allowed),
    ).toBe(true);
    expect(
      isAllowedPlanModeMcpTool({ toolName: 'agentmesh-skills/skill_get' }, allowed),
    ).toBe(true);
    // Un-namespaced forms are rejected: a bare server name or `<server>_*`
    // prefix could collide with built-in tool names (e.g. server slug `write`
    // matching `write_file`).
    expect(isAllowedPlanModeMcpTool({ toolName: 'agentmesh-memory' }, allowed)).toBe(false);
    expect(
      isAllowedPlanModeMcpTool({ toolName: 'agentmesh-memory_memory_search' }, allowed),
    ).toBe(false);
    // Titles are free-form display text and are never used for matching.
    expect(
      isAllowedPlanModeMcpTool({ toolName: 'read_file', title: 'agentmesh-memory' }, allowed),
    ).toBe(false);
    expect(
      isAllowedPlanModeMcpTool({ title: 'agentmesh-skills/skill_get' }, allowed),
    ).toBe(false);
    // Non-allowlisted servers and prefix-lookalikes stay denied.
    expect(
      isAllowedPlanModeMcpTool({ toolName: 'mcp_playwright_browser_click' }, allowed),
    ).toBe(false);
    expect(
      isAllowedPlanModeMcpTool({ toolName: 'playwright_navigate' }, allowed),
    ).toBe(false);
    expect(
      isAllowedPlanModeMcpTool({ toolName: 'agentmesh-desktop_screenshot' }, allowed),
    ).toBe(false);
    expect(
      isAllowedPlanModeMcpTool({ toolName: 'mcp__exec-only__run' }, ['plan-safe']),
    ).toBe(false);
    expect(isAllowedPlanModeMcpTool({ toolName: 'mcp_agentmesh-memory_x' }, [])).toBe(false);
    expect(isAllowedPlanModeMcpTool(null, allowed)).toBe(false);
    expect(isAllowedPlanModeMcpTool({}, allowed)).toBe(false);

    // Wired into selectPermissionOutcome: MCP tools of allowlisted servers are
    // approved in Plan Mode even when their tool kind is not read-only.
    for (const toolName of [
      'mcp_agentmesh-memory_memory_search',
      'mcp_am_agentmesh-memory_memory_save',
      'mcp__agentmesh-memory__memory_get',
      'agentmesh-skills/skill_get',
      'plan-safe/query',
    ]) {
      expect(
        selectPermissionOutcome(
          { toolCall: { kind: 'other', toolName }, options },
          false,
          { allowedMcpServers: allowed },
        ),
      ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
    }
    for (const toolName of [
      'playwright_navigate',
      'mcp_playwright_browser_click',
      'mcp__playwright__navigate',
      'agentmesh-desktop_screenshot',
      'exec-only_run',
      'agentmesh-memory',
      'agentmesh-memory_memory_search',
    ]) {
      expect(
        selectPermissionOutcome(
          { toolCall: { kind: 'other', toolName }, options },
          false,
          { allowedMcpServers: allowed },
        ),
      ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
    }

    // Without an allowlist the name-based shortcut does not apply at all.
    expect(
      selectPermissionOutcome(
        { toolCall: { kind: 'other', toolName: 'mcp_agentmesh-memory_memory_search' }, options },
        false,
      ),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
  });

  it('never auto-approves built-in mutating tools when allowlisted server slugs collide with their names', () => {
    // Regression for the Plan Mode bypass: a custom MCP server whose slug is a
    // valid name like `write`, `edit`, or `delete` must not be able to
    // auto-approve built-in mutating tools (write_file / edit_file /
    // delete_file), including via colliding display titles.
    const allowed = ['write', 'edit', 'delete', 'agentmesh-memory'];

    for (const [kind, toolName, title] of [
      ['edit', 'write_file', 'write'],
      ['edit', 'edit_file', 'edit'],
      ['delete', 'delete_file', 'delete'],
      ['move', 'move_file', 'move'],
    ] as const) {
      expect(isAllowedPlanModeMcpTool({ kind, toolName, title }, allowed)).toBe(false);
      expect(
        selectPermissionOutcome(
          { toolCall: { kind, toolName, title }, options },
          false,
          { allowedMcpServers: allowed },
        ),
      ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
    }

    // Even without a mutating kind, un-namespaced collisions stay denied.
    expect(isAllowedPlanModeMcpTool({ toolName: 'write_file' }, allowed)).toBe(false);
    expect(isAllowedPlanModeMcpTool({ toolName: 'edit_file' }, allowed)).toBe(false);
    expect(isAllowedPlanModeMcpTool({ name: 'delete_file' }, allowed)).toBe(false);
    expect(isAllowedPlanModeMcpTool({ toolName: 'write' }, allowed)).toBe(false);

    // Allowlisted MCP tools reported with mutating kinds are denied too:
    // Plan Mode stays read-only even for known-safe servers.
    expect(
      isAllowedPlanModeMcpTool({ kind: 'edit', toolName: 'mcp_agentmesh-memory_memory_save' }, allowed),
    ).toBe(false);
    expect(
      isAllowedPlanModeMcpTool({ kind: 'delete', toolName: 'mcp_write_fetch' }, ['write']),
    ).toBe(false);
    expect(
      selectPermissionOutcome(
        { toolCall: { kind: 'edit', toolName: 'mcp_agentmesh-memory_memory_save' }, options },
        false,
        { allowedMcpServers: allowed },
      ),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });

    // Non-mutating tools from slug-named allowlisted servers still mount fine.
    expect(isAllowedPlanModeMcpTool({ kind: 'read', toolName: 'mcp_write_fetch' }, allowed)).toBe(
      true,
    );
    expect(
      isAllowedPlanModeMcpTool({ kind: 'other', toolName: 'mcp_delete_list' }, allowed),
    ).toBe(true);
    expect(
      selectPermissionOutcome(
        { toolCall: { kind: 'other', toolName: 'mcp_write_fetch' }, options },
        false,
        { allowedMcpServers: allowed },
      ),
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
  });

  it('resolveAcpModeId picks advertised modes appropriately for autopilot and plan modes', () => {
    const withoutAuto = {
      modes: {
        availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'plan' }],
      },
    };
    expect(resolveAcpModeId(withoutAuto, true)).toBe('accept-edits');
    expect(resolveAcpModeId(withoutAuto, false)).toBe('plan');

    const withAuto = {
      modes: {
        availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'accept-edits' }, { id: 'plan' }],
      },
    };
    expect(resolveAcpModeId(withAuto, true)).toBe('auto');
    expect(resolveAcpModeId(withAuto, false)).toBe('plan');

    const defaultOnly = {
      modes: { availableModes: [{ id: 'default' }] },
    };
    expect(resolveAcpModeId(defaultOnly, true)).toBe('default');
    expect(resolveAcpModeId(defaultOnly, false)).toBe('default');

    const viaConfigOptions = {
      configOptions: [
        {
          id: 'mode',
          options: [{ value: 'default' }, { value: 'accept-edits' }, { value: 'plan' }],
        },
      ],
    };
    expect(resolveAcpModeId(viaConfigOptions, true)).toBe('accept-edits');
    expect(resolveAcpModeId(viaConfigOptions, false)).toBe('plan');

    expect(resolveAcpModeId(null, true)).toBe('accept-edits');
    expect(resolveAcpModeId(null, false)).toBe('plan');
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

  it('narrowly allows edit tool permission for .md files inside agy brain artifact dir and blocks everything else', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-agy-perm-'));
    try {
      const brainDir = path.join(tmpRoot, 'home', '.gemini', 'antigravity-cli', 'brain', 'sess-1');
      const otherBrainDir = path.join(tmpRoot, 'home', '.gemini', 'antigravity-cli', 'brain', 'sess-2');
      const worktreeDir = path.join(tmpRoot, 'worktree');
      const outsideDir = path.join(tmpRoot, 'outside');
      await fs.mkdir(brainDir, { recursive: true });
      await fs.mkdir(otherBrainDir, { recursive: true });
      await fs.mkdir(worktreeDir, { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });

      expect(
        resolveAgyBrainArtifactDir({ HOME: path.join(tmpRoot, 'home') }, 'sess-1'),
      ).toBe(brainDir);
      expect(resolveAgyBrainArtifactDir({ HOME: path.join(tmpRoot, 'home') }, '../evil')).toBeNull();
      expect(resolveAgyBrainArtifactDir({ HOME: path.join(tmpRoot, 'home') }, 'a/b')).toBeNull();

      expect(
        extractAcpPermissionTargetPath({
          toolCall: { rawInput: { Path: path.join(brainDir, 'plan.md') } },
        }),
      ).toBe(path.join(brainDir, 'plan.md'));
      expect(
        extractAcpPermissionTargetPath({
          toolCall: { locations: [{ path: path.join(brainDir, 'spec.md') }] },
        }),
      ).toBe(path.join(brainDir, 'spec.md'));

      expect(isPathInsideDir(path.join(brainDir, 'plan.md'), brainDir)).toBe(true);
      expect(isPathInsideDir(path.join(brainDir, '..', 'sess-2', 'plan.md'), brainDir)).toBe(false);
      expect(isPathInsideDir('relative/plan.md', brainDir)).toBe(false);

      expect(isAllowedAgyPlanArtifactWrite(path.join(brainDir, 'plan.md'), brainDir)).toBe(true);
      expect(
        isAllowedAgyPlanArtifactWrite(path.join(brainDir, 'implementation_plan.md'), brainDir),
      ).toBe(true);
      expect(isAllowedAgyPlanArtifactWrite(path.join(brainDir, 'script.sh'), brainDir)).toBe(false);
      expect(isAllowedAgyPlanArtifactWrite(path.join(otherBrainDir, 'plan.md'), brainDir)).toBe(
        false,
      );

      // selectPermissionOutcome allows edit to brain .md file only when planArtifactDir is set
      const planMdInBrain = path.join(brainDir, 'implementation_plan.md');
      expect(
        selectPermissionOutcome(
          {
            toolCall: { kind: 'edit', rawInput: { Path: planMdInBrain } },
            options,
          },
          false,
          { planArtifactDir: brainDir },
        ),
      ).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      });

      // Rejected when planArtifactDir is omitted
      expect(
        selectPermissionOutcome(
          {
            toolCall: { kind: 'edit', rawInput: { Path: planMdInBrain } },
            options,
          },
          false,
        ),
      ).toEqual({
        outcome: { outcome: 'selected', optionId: 'reject-once' },
      });

      // Rejected for worktree .system_generated/logs/plan.md, traversal, non-.md, delete/move
      for (const badCall of [
        {
          kind: 'edit',
          rawInput: { Path: path.join(worktreeDir, '.system_generated', 'logs', 'plan.md') },
        },
        { kind: 'edit', rawInput: { Path: path.join(brainDir, '..', 'sess-2', 'plan.md') } },
        { kind: 'edit', rawInput: { Path: path.join(brainDir, 'notes.ts') } },
        { kind: 'edit', rawInput: {} },
        { kind: 'delete', rawInput: { Path: planMdInBrain } },
        { kind: 'move', rawInput: { Path: planMdInBrain } },
      ]) {
        expect(
          selectPermissionOutcome({ toolCall: badCall, options }, false, {
            planArtifactDir: brainDir,
          }),
        ).toEqual({
          outcome: { outcome: 'selected', optionId: 'reject-once' },
        });
      }

      // Symlink escape detection
      const outsideFile = path.join(outsideDir, 'target.md');
      await fs.writeFile(outsideFile, '# Outside', 'utf8');
      const symlinkFile = path.join(brainDir, 'escape.md');
      await fs.symlink(outsideFile, symlinkFile);
      expect(await verifyNoSymlinkEscape(symlinkFile, brainDir)).toBe(false);

      const symlinkDir = path.join(brainDir, 'linked');
      await fs.symlink(outsideDir, symlinkDir);
      expect(await verifyNoSymlinkEscape(path.join(symlinkDir, 'plan.md'), brainDir)).toBe(false);
      expect(await verifyNoSymlinkEscape(planMdInBrain, brainDir)).toBe(true);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('approves Plan-mode write_file to agy brain dir and syncs implementation_plan.md to artifact_updated', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-agy-brain-sync-'));
    try {
      const homeDir = path.join(tmpRoot, 'home');
      const worktreeDir = path.join(tmpRoot, 'worktree');
      const stateDir = path.join(tmpRoot, 'state');
      const binDir = path.join(tmpRoot, 'bin');
      await Promise.all([
        fs.mkdir(homeDir, { recursive: true }),
        fs.mkdir(worktreeDir, { recursive: true }),
        fs.mkdir(stateDir, { recursive: true }),
        fs.mkdir(binDir, { recursive: true }),
      ]);

      const stubBin = await writeCrossPlatformNodeStub(
        binDir,
        'fake-agy-acp-brain-write',
        `
        const fs = require('node:fs');
        const path = require('node:path');
        const readline = require('node:readline');
        const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
        const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
        const brainFile = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', 'agy-brain-1', 'implementation_plan.md');
        let lastPromptId = null;
        rl.on('line', (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === 'session/new') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-brain-1' } });
          } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt') {
            lastPromptId = msg.id;
            send({
              jsonrpc: '2.0',
              id: 7001,
              method: 'session/request_permission',
              params: {
                sessionId: 'agy-brain-1',
                toolCall: { kind: 'edit', title: 'write_file', rawInput: { Path: brainFile } },
                options: [
                  { optionId: 'allow-once', kind: 'allow_once', name: 'Allow' },
                  { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
                ],
              },
            });
          } else if (msg.id === 7001) {
            if (msg.result?.outcome?.optionId === 'allow-once') {
              fs.mkdirSync(path.dirname(brainFile), { recursive: true });
              fs.writeFileSync(brainFile, '# Brain Plan\\nSaved cleanly.', 'utf8');
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'agy-brain-1',
                  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Plan saved to artifact dir.' } },
                },
              });
            }
            send({ jsonrpc: '2.0', id: lastPromptId, result: { stopReason: 'end_turn' } });
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
            process.exit(0);
          }
        });
        `,
      );

      const executor = new HarnessTurnExecutor({
        stateRoot: stateDir,
        binaryOverrides: { agy: stubBin },
        baseEnv: { ...process.env, HOME: homeDir, AGENTMESH_AUTH_SYNC: 'false' },
      });

      const events: RunnerTurnEvent[] = [];
      const result = await executor.executeTurn(
        makeTurnRequest(worktreeDir, { mode: 'plan', model: '', env: { HOME: homeDir } }),
        (ev) => events.push(ev),
        new AbortController().signal,
      );

      expect(result.status).toBe('completed');
      expect(result.finalText).toBe('Plan saved to artifact dir.');
      const artifactEv = events.find((e) => e.type === 'artifact_updated');
      expect(artifactEv).toMatchObject({
        type: 'artifact_updated',
        kind: 'plan',
        title: 'plan.md',
        content: '# Brain Plan\nSaved cleanly.',
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('recovers via a single ACP nudge when agy ends silently after a denied Plan-mode write and merges usage', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-agy-nudge-ok-'));
    try {
      const worktreeDir = path.join(tmpRoot, 'worktree');
      const stateDir = path.join(tmpRoot, 'state');
      const binDir = path.join(tmpRoot, 'bin');
      const capturePath = path.join(tmpRoot, 'capture.json');
      await Promise.all([
        fs.mkdir(worktreeDir, { recursive: true }),
        fs.mkdir(stateDir, { recursive: true }),
        fs.mkdir(binDir, { recursive: true }),
      ]);

      const stubBin = await writeCrossPlatformNodeStub(
        binDir,
        'fake-agy-acp-nudge-ok',
        `
        const fs = require('node:fs');
        const path = require('node:path');
        const readline = require('node:readline');
        const capturePath = ${JSON.stringify(capturePath)};
        const worktreeDir = ${JSON.stringify(worktreeDir)};
        const prompts = [];
        const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
        const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
        let lastPromptId = null;
        rl.on('line', (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === 'session/new') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-nudge-1' } });
          } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt') {
            lastPromptId = msg.id;
            const text = msg.params?.prompt?.[0]?.text ?? '';
            prompts.push(text);
            if (prompts.length === 1) {
              send({
                jsonrpc: '2.0',
                id: 8001,
                method: 'session/request_permission',
                params: {
                  sessionId: 'agy-nudge-1',
                  toolCall: {
                    kind: 'edit',
                    title: 'write_file',
                    rawInput: { Path: path.join(worktreeDir, '.system_generated', 'logs', 'plan.md') },
                  },
                  options: [
                    { optionId: 'allow-once', kind: 'allow_once', name: 'Allow' },
                    { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
                  ],
                },
              });
            } else {
              send({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'agy-nudge-1',
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Recovered.\\n\\n<agentmesh_artifact name="plan.md">\\n# Inline Plan\\nStep 1\\n</agentmesh_artifact>' },
                  },
                },
              });
              send({
                jsonrpc: '2.0',
                id: lastPromptId,
                result: { stopReason: 'end_turn', usage: { input_tokens: 40, output_tokens: 20 } },
              });
            }
          } else if (msg.id === 8001) {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'agy-nudge-1',
                update: {
                  sessionUpdate: 'tool_call',
                  toolCallId: 'tc-deny-1',
                  title: 'write_file',
                  status: 'failed',
                  error: 'user denied permission',
                },
              },
            });
            // End first prompt with empty text
            send({
              jsonrpc: '2.0',
              id: lastPromptId,
              result: { stopReason: 'end_turn', usage: { input_tokens: 100, output_tokens: 5 } },
            });
          } else if (msg.method === 'session/close') {
            fs.writeFileSync(capturePath, JSON.stringify({ prompts }), 'utf8');
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
            process.exit(0);
          }
        });
        `,
      );

      const executor = new HarnessTurnExecutor({
        stateRoot: stateDir,
        binaryOverrides: { agy: stubBin },
        baseEnv: { ...process.env, AGENTMESH_AUTH_SYNC: 'false' },
      });

      const events: RunnerTurnEvent[] = [];
      const result = await executor.executeTurn(
        makeTurnRequest(worktreeDir, { mode: 'plan', model: '' }),
        (ev) => events.push(ev),
        new AbortController().signal,
      );

      expect(result.status).toBe('completed');
      expect(result.finalText).toBe('Recovered.');
      expect(result.usage).toMatchObject({ inputTokens: 140, outputTokens: 25 });

      const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as { prompts: string[] };
      expect(captured.prompts).toHaveLength(2);
      expect(captured.prompts[1]).toContain('read-only Plan mode');
      expect(captured.prompts[1]).toContain('<agentmesh_artifact name="plan.md">');

      const artifactEv = events.find((e) => e.type === 'artifact_updated');
      expect(artifactEv).toMatchObject({
        type: 'artifact_updated',
        kind: 'plan',
        title: 'plan.md',
        content: '# Inline Plan\nStep 1',
      });
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('fails with a clear Plan-mode error when both initial prompt and single nudge stay empty after denial', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-agy-nudge-fail-'));
    try {
      const worktreeDir = path.join(tmpRoot, 'worktree');
      const stateDir = path.join(tmpRoot, 'state');
      const binDir = path.join(tmpRoot, 'bin');
      const capturePath = path.join(tmpRoot, 'capture.json');
      await Promise.all([
        fs.mkdir(worktreeDir, { recursive: true }),
        fs.mkdir(stateDir, { recursive: true }),
        fs.mkdir(binDir, { recursive: true }),
      ]);

      const stubBin = await writeCrossPlatformNodeStub(
        binDir,
        'fake-agy-acp-nudge-fail',
        `
        const fs = require('node:fs');
        const path = require('node:path');
        const readline = require('node:readline');
        const capturePath = ${JSON.stringify(capturePath)};
        const worktreeDir = ${JSON.stringify(worktreeDir)};
        const prompts = [];
        const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
        const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
        let lastPromptId = null;
        rl.on('line', (line) => {
          if (!line.trim()) return;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === 'session/new') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-nudge-2' } });
          } else if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/prompt') {
            lastPromptId = msg.id;
            prompts.push(msg.params?.prompt?.[0]?.text ?? '');
            if (prompts.length === 1) {
              send({
                jsonrpc: '2.0',
                id: 8002,
                method: 'session/request_permission',
                params: {
                  sessionId: 'agy-nudge-2',
                  toolCall: {
                    kind: 'edit',
                    title: 'write_file',
                    rawInput: { Path: path.join(worktreeDir, '.system_generated', 'logs', 'plan.md') },
                  },
                  options: [
                    { optionId: 'allow-once', kind: 'allow_once', name: 'Allow' },
                    { optionId: 'reject-once', kind: 'reject_once', name: 'Reject' },
                  ],
                },
              });
            } else {
              send({ jsonrpc: '2.0', id: lastPromptId, result: { stopReason: 'end_turn' } });
            }
          } else if (msg.id === 8002) {
            send({ jsonrpc: '2.0', id: lastPromptId, result: { stopReason: 'end_turn' } });
          } else if (msg.method === 'session/close') {
            fs.writeFileSync(capturePath, JSON.stringify({ prompts }), 'utf8');
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
            process.exit(0);
          }
        });
        `,
      );

      const executor = new HarnessTurnExecutor({
        stateRoot: stateDir,
        binaryOverrides: { agy: stubBin },
        baseEnv: { ...process.env, AGENTMESH_AUTH_SYNC: 'false' },
      });

      const result = await executor.executeTurn(
        makeTurnRequest(worktreeDir, { mode: 'plan', model: '' }),
        () => {},
        new AbortController().signal,
      );

      expect(result.status).toBe('failed');
      expect(result.error).toContain('Plan mode blocked');
      expect(result.error).toContain('write_file');
      expect(result.error).not.toContain('Turn ended without a response after tool failure');

      const captured = JSON.parse(await fs.readFile(capturePath, 'utf8')) as { prompts: string[] };
      expect(captured.prompts).toHaveLength(2);
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
