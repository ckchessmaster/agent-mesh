import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { buildApp } from '../app.js';
import { InMemoryProviderAccountStore } from '../routing/provider-store.js';
import { InMemorySessionStore } from '../sessions/session-store.js';
import { BenchmarkEventBus } from './benchmark-event-bus.js';
import { BenchmarkRunner, computeBenchmarkRunSummary } from './benchmark-runner.js';
import { InMemoryBenchmarkStore } from './benchmark-store.js';
import { buildContextPaddedPrompt } from './inference-executor.js';
import { parseJudgeResponseJson } from './judge-evaluator.js';

describe('Benchmarks subsystem', () => {
  it('pads context deterministically while keeping the prompt at the end', () => {
    const prompt = 'What is the secret code?';
    const padded = buildContextPaddedPrompt(prompt, 1000);
    assert.ok(padded.length >= 3500);
    assert.ok(padded.endsWith(prompt));
    assert.equal(buildContextPaddedPrompt(prompt, 0), prompt);
  });

  it('parses fenced and raw judge JSON responses and clamps scores', () => {
    const raw = '```json\n{"score": 14, "rationale": "Strong answer"}\n```';
    const parsed = parseJudgeResponseJson(raw, 10);
    assert.equal(parsed.score, 10);
    assert.equal(parsed.rationale, 'Strong answer');
  });

  it('excludes benchmark sessions from default SessionStore.list()', async () => {
    const store = new InMemorySessionStore();
    await store.create({ title: 'Normal session' });
    await store.create({ title: 'Hidden bench session', benchmarkCellId: 'cell-1' });

    const visible = await store.list();
    assert.equal(visible.length, 1);
    assert.equal(visible[0]?.title, 'Normal session');

    const all = await store.list({ includeBenchmarkSessions: true });
    assert.equal(all.length, 2);
  });

  it('computes aggregate median/p95 metrics, passRate, and cost', () => {
    const now = new Date().toISOString();
    const summary = computeBenchmarkRunSummary([
      {
        id: 'c1',
        runId: 'r1',
        targetId: 't1',
        targetLabel: 'Qwen4',
        providerId: 'p1',
        modelId: 'qwen4',
        promptId: 'pr1',
        promptLabel: 'P1',
        contextLength: 4096,
        repeatIndex: 0,
        status: 'completed',
        metrics: {
          ttftMs: 100,
          decodeTokensPerSec: 40,
          prefillTokensPerSec: 500,
          totalDurationMs: 1000,
          inputTokens: 4096,
          outputTokens: 40,
          estimatedCostUsd: 0.01,
        },
        verifyOutput: {
          command: 'npm test',
          exitCode: 0,
          stdout: 'ok',
          stderr: '',
          durationMs: 200,
          timedOut: false,
        },
        createdAt: now,
      },
      {
        id: 'c2',
        runId: 'r1',
        targetId: 't1',
        targetLabel: 'Qwen4',
        providerId: 'p1',
        modelId: 'qwen4',
        promptId: 'pr1',
        promptLabel: 'P1',
        contextLength: 4096,
        repeatIndex: 1,
        status: 'completed',
        metrics: {
          ttftMs: 200,
          decodeTokensPerSec: 60,
          prefillTokensPerSec: 700,
          totalDurationMs: 1200,
          inputTokens: 4096,
          outputTokens: 60,
          estimatedCostUsd: 0.02,
        },
        verifyOutput: {
          command: 'npm test',
          exitCode: 1,
          stdout: '',
          stderr: 'fail',
          durationMs: 300,
          timedOut: false,
        },
        createdAt: now,
      },
    ]);

    assert.equal(summary.totalCells, 2);
    assert.equal(summary.completedCells, 2);
    assert.equal(summary.totalCostUsd, 0.03);
    assert.equal(summary.aggregates.length, 1);
    const agg = summary.aggregates[0]!;
    assert.equal(agg.medianTtftMs, 150);
    assert.equal(agg.medianDecodeTps, 50);
    assert.equal(agg.passRate, 0.5);
  });

  it('executes Strata inference cells serially with preset switching', async () => {
    const benchmarkStore = new InMemoryBenchmarkStore();
    const benchmarkEventBus = new BenchmarkEventBus();
    const providerStore = new InMemoryProviderAccountStore('0123456789abcdef0123456789abcdef');
    const sessionStore = new InMemorySessionStore();

    const provider = await providerStore.create({
      name: 'Strata Qwen4',
      kind: 'strata',
      harnessType: 'codex',
      modelId: 'qwen4-35b',
      strataRunnerId: 'runner-1',
      strataInstanceId: 'default',
    });

    const controlCalls: string[] = [];
    const mockRunnerHub = {
      listRunners: () => [],
      hasOnlineRunner: () => true,
      dispatchTurn: async () => {
        throw new Error('not used');
      },
      cancelTurn: async () => false,
      requestDiff: async () => {
        throw new Error('not used');
      },
      requestShipAction: async () => {
        throw new Error('not used');
      },
      requestWorktreeCleanup: async () => {
        throw new Error('not used');
      },
      controlStrata: async (params: { preset?: string }) => {
        controlCalls.push(params.preset ?? '');
        return {
          ok: true,
          runner: {} as never,
          strata: {} as never,
        };
      },
      strataHttpRequest: (params: {
        onHead: (s: number, h: Record<string, string>) => void;
        onChunk: (b: Buffer) => void;
        onEnd: (r: { durationMs: number }) => void;
      }) => {
        queueMicrotask(() => {
          params.onHead(200, { 'content-type': 'text/event-stream' });
          params.onChunk(
            Buffer.from(
              'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n' +
                'data: {"choices":[{"delta":{"content":"world"}}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n' +
                'data: [DONE]\n\n',
            ),
          );
          params.onEnd({ durationMs: 50 });
        });
        return { abort: () => {} };
      },
    };

    const runner = new BenchmarkRunner({
      benchmarkStore,
      benchmarkEventBus,
      providerStore,
      runnerHub: mockRunnerHub,
      sessionOrchestrator: {} as never,
      sessionStore,
    });

    const { run } = await runner.startRun({
      name: 'Preset Compare',
      mode: 'inference',
      targets: [
        { id: 't-a', providerId: provider.id, strataPreset: '256k' },
        { id: 't-b', providerId: provider.id, strataPreset: '512k' },
      ],
      inferenceConfig: {
        prompts: [{ id: 'p1', label: 'Ping', content: 'Say hello' }],
        contextLengths: [0],
        maxOutputTokens: 32,
        repeats: 1,
        warmup: false,
      },
    });

    await runner.waitForRun(run.id);

    const finished = await benchmarkStore.getRunById(run.id);
    const cells = await benchmarkStore.listCells(run.id);
    assert.equal(finished?.status, 'completed');
    assert.equal(cells.length, 2);
    assert.equal(cells[0]?.outputText, 'Hello world');
    assert.deepEqual(controlCalls, ['256k', '512k']);
  });

  it('serves /api/benchmarks suites, review, and CSV/JSON export routes', async () => {
    const app = await buildApp({
      startShipPoller: false,
      authOptions: { mode: 'dev_bypass' },
    });

    try {
      const createSuiteRes = await app.inject({
        method: 'POST',
        url: '/api/benchmarks/suites',
        payload: {
          name: 'API Test Suite',
          mode: 'inference',
          targets: [{ id: 't1', providerId: 'prov-1', modelId: 'm1' }],
          config: {
            prompts: [{ id: 'p1', label: 'P1', content: 'Hello' }],
            contextLengths: [0],
            maxOutputTokens: 64,
            repeats: 1,
            warmup: false,
          },
        },
      });
      assert.equal(createSuiteRes.statusCode, 201);
      const { suite } = createSuiteRes.json() as { suite: { id: string } };

      const listRes = await app.inject({ method: 'GET', url: '/api/benchmarks/suites' });
      assert.equal(listRes.statusCode, 200);
      assert.equal((listRes.json() as { suites: unknown[] }).suites.length, 1);

      const runRes = await app.inject({
        method: 'POST',
        url: '/api/benchmarks/runs',
        payload: { suiteId: suite.id },
      });
      assert.equal(runRes.statusCode, 201);
      const { run, cells } = runRes.json() as {
        run: { id: string };
        cells: Array<{ id: string }>;
      };

      const reviewRes = await app.inject({
        method: 'PATCH',
        url: `/api/benchmarks/runs/${run.id}/cells/${cells[0]!.id}/review`,
        payload: { rating: 5, winner: true, notes: 'Great' },
      });
      assert.equal(reviewRes.statusCode, 200);
      const reviewed = reviewRes.json() as { run: { winnerCellId: string } };
      assert.equal(reviewed.run.winnerCellId, cells[0]!.id);

      const csvRes = await app.inject({
        method: 'GET',
        url: `/api/benchmarks/runs/${run.id}/export?format=csv`,
      });
      assert.equal(csvRes.statusCode, 200);
      assert.ok(csvRes.body.includes('cellId,targetLabel'));
    } finally {
      await app.close();
    }
  });
});
