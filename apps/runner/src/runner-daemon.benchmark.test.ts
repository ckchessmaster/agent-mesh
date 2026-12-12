import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerToRunnerMessage } from '@agentmesh/shared';
import { loadRunnerConfig } from './config.js';
import { RunnerDaemon } from './runner-daemon.js';

type CaptureResult = Extract<
  ServerToRunnerMessage,
  { type: 'benchmark_capture_result' }
>;
type VerifyResult = Extract<
  ServerToRunnerMessage,
  { type: 'benchmark_verify_result' }
>;

interface BenchmarkTestDaemon {
  daemon: RunnerDaemon;
  sent: Array<CaptureResult | VerifyResult>;
}

async function makeBenchmarkDaemon(tmpRoot: string): Promise<BenchmarkTestDaemon> {
  const config = loadRunnerConfig({
    WORKSPACES_ROOT: tmpRoot,
    RUNNER_ID: 'bench-path-runner',
    SERVER_WS_URL: 'ws://127.0.0.1:1/ws/runner',
  });
  const daemon = new RunnerDaemon({ config });
  const sent: Array<CaptureResult | VerifyResult> = [];
  // The daemon never calls wsClient.start() in tests; shadow `send` to capture
  // RPC results instead of opening a socket.
  (daemon.wsClient as unknown as { send: (message: unknown) => void }).send = (message) => {
    sent.push(message as CaptureResult | VerifyResult);
  };
  return { daemon, sent };
}

async function callBenchmarkCapture(
  daemon: RunnerDaemon,
  message: Record<string, unknown>,
): Promise<void> {
  await (
    daemon as unknown as {
      handleBenchmarkCapture(message: unknown): Promise<void>;
    }
  ).handleBenchmarkCapture(message);
}

async function callBenchmarkVerify(
  daemon: RunnerDaemon,
  message: Record<string, unknown>,
): Promise<void> {
  await (
    daemon as unknown as {
      handleBenchmarkVerify(message: unknown): Promise<void>;
    }
  ).handleBenchmarkVerify(message);
}

describe('RunnerDaemon benchmark workspace path resolution', () => {
  const tmpRoots: string[] = [];
  const prevDisableVisualCapture = process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE;

  afterEach(async () => {
    if (prevDisableVisualCapture === undefined) {
      delete process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE;
    } else {
      process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE = prevDisableVisualCapture;
    }
    while (tmpRoots.length > 0) {
      const root = tmpRoots.pop();
      if (root) await fs.rm(root, { recursive: true, force: true });
    }
  });

  async function makeTmpRoot(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tmpRoots.push(dir);
    return dir;
  }

  it('resolves the virtual /scratch/<sessionId> path to workspacesRoot/scratch/<sessionId> in handleBenchmarkCapture', async () => {
    const tmpRoot = await makeTmpRoot('agentmesh-bench-scratch-');
    const sessionId = 'bench-sess-1';
    const scratchDir = path.join(tmpRoot, 'scratch', sessionId);
    await fs.mkdir(scratchDir, { recursive: true });
    await fs.writeFile(
      path.join(scratchDir, 'index.html'),
      '<!DOCTYPE html><html><body>scratch-artifact</body></html>',
    );

    const { daemon, sent } = await makeBenchmarkDaemon(tmpRoot);
    // Extraction happens before the Playwright check, so disabling visual
    // capture still proves the resolved scratch directory was scanned.
    process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE = '1';
    await callBenchmarkCapture(daemon, {
      type: 'benchmark_capture',
      requestId: 'cap-scratch',
      worktreePath: `/scratch/${sessionId}`,
      timeoutMs: 5_000,
    });

    expect(sent).toHaveLength(1);
    const result = sent[0] as CaptureResult;
    expect(result.type).toBe('benchmark_capture_result');
    expect(result.requestId).toBe('cap-scratch');
    // Before the fix, `/scratch/<id>` did not exist on disk and capture
    // reported "No renderable HTML or SVG artifact found".
    expect(result.ok).toBe(false);
    expect(result.extractedHtml).toContain('scratch-artifact');
    expect(result.extractedFilePath).toBe('index.html');
    expect(result.error).toContain('not available');
  });

  it('passes existing absolute worktree paths through unchanged', async () => {
    const tmpRoot = await makeTmpRoot('agentmesh-bench-absolute-');
    const workDir = path.join(tmpRoot, 'custom-worktree');
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(path.join(workDir, 'index.html'), '<html><body>abs-artifact</body></html>');

    const { daemon, sent } = await makeBenchmarkDaemon(tmpRoot);
    process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE = '1';
    await callBenchmarkCapture(daemon, {
      type: 'benchmark_capture',
      requestId: 'cap-abs',
      worktreePath: workDir,
      timeoutMs: 5_000,
    });

    expect(sent).toHaveLength(1);
    const result = sent[0] as CaptureResult;
    expect(result.extractedHtml).toContain('abs-artifact');
    expect(result.extractedFilePath).toBe('index.html');
  });

  it('reports a clean not-found error for scratch paths missing on disk', async () => {
    const tmpRoot = await makeTmpRoot('agentmesh-bench-missing-');
    const { daemon, sent } = await makeBenchmarkDaemon(tmpRoot);
    process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE = '1';
    await callBenchmarkCapture(daemon, {
      type: 'benchmark_capture',
      requestId: 'cap-missing',
      worktreePath: '/scratch/does-not-exist',
      timeoutMs: 5_000,
    });

    expect(sent).toHaveLength(1);
    const result = sent[0] as CaptureResult;
    expect(result.ok).toBe(false);
    expect(result.extractedHtml).toBeUndefined();
    expect(result.error).toContain('No renderable HTML or SVG artifact found');
  });

  it('maps /workspaces/sessions/<sessionId> to the runner session worktree in handleBenchmarkVerify', async () => {
    const tmpRoot = await makeTmpRoot('agentmesh-bench-verify-');
    const sessionId = 'bench-sess-2';
    const sessionDir = path.join(tmpRoot, 'sessions', sessionId);
    await fs.mkdir(sessionDir, { recursive: true });

    const { daemon, sent } = await makeBenchmarkDaemon(tmpRoot);
    // `pwd` prints the cwd on /bin/sh; cmd.exe's bare `cd` prints it on Windows.
    const pwdCommand = process.platform === 'win32' ? 'cd' : 'pwd';
    await callBenchmarkVerify(daemon, {
      type: 'benchmark_verify',
      requestId: 'verify-sessions',
      sessionId,
      worktreePath: `/workspaces/sessions/${sessionId}`,
      command: pwdCommand,
      timeoutMs: 10_000,
    });

    expect(sent).toHaveLength(1);
    const result = sent[0] as VerifyResult;
    expect(result.type).toBe('benchmark_verify_result');
    expect(result.requestId).toBe('verify-sessions');
    expect(result.exitCode).toBe(0);
    const normalize = (value: string) => value.trim().replace(/\\/g, '/');
    expect(normalize(result.stdout)).toBe(normalize(sessionDir));
  });
});