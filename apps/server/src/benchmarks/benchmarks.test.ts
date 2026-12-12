import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { BUILTIN_BENCHMARK_PRESETS } from '@agentmesh/shared';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { ProviderConcurrencyLimiter } from '../routing/provider-concurrency.js';
import { InMemoryProviderAccountStore } from '../routing/provider-store.js';
import { InMemorySessionStore } from '../sessions/session-store.js';
import { InMemoryAttachmentStorage } from '../storage/s3.js';
import { executeAgenticCell } from './agentic-executor.js';
import { BenchmarkEventBus } from './benchmark-event-bus.js';
import { BenchmarkRunner, computeBenchmarkRunSummary } from './benchmark-runner.js';
import { InMemoryBenchmarkStore } from './benchmark-store.js';
import { buildContextPaddedPrompt } from './inference-executor.js';
import {
  evaluateCellWithJudge,
  evaluateComparativeRanking,
  parseJudgeResponseJson,
} from './judge-evaluator.js';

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

    const slotCalls: string[] = [];
    const recordingLimiter = {
      tryAcquire: (providerId: string) => {
        slotCalls.push(`tryAcquire:${providerId}`);
        return { release: () => {} };
      },
      waitForSlot: async (providerIds: string[]) => {
        slotCalls.push(`waitForSlot:${providerIds.join(',')}`);
        return { providerId: providerIds[0]!, release: () => {} };
      },
    };

    const runner = new BenchmarkRunner({
      benchmarkStore,
      benchmarkEventBus,
      providerStore,
      runnerHub: mockRunnerHub,
      sessionOrchestrator: {} as never,
      sessionStore,
      concurrencyLimiter: recordingLimiter as never,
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
    // Inference cells execute directly against the runner hub (bypassing the
    // session orchestrator), so benchmark-level provider slot grants must
    // still be acquired for them — one per cell.
    assert.equal(slotCalls.filter((c) => c.startsWith('tryAcquire:')).length, 2);
  });

  it('agentic cells defer provider concurrency to the orchestrator (no benchmark-level slot)', async () => {
    const benchmarkStore = new InMemoryBenchmarkStore();
    const benchmarkEventBus = new BenchmarkEventBus();
    const providerStore = new InMemoryProviderAccountStore('0123456789abcdef0123456789abcdef');
    const sessionStore = new InMemorySessionStore();
    const limiter = new ProviderConcurrencyLimiter();

    const provider = await providerStore.create({
      name: 'Capped Agent Provider',
      kind: 'custom',
      harnessType: 'claude',
      modelId: 'agent-model',
      maxConcurrentTurns: 1,
    });
    // The real orchestrator syncs provider caps into the limiter on every
    // runTurn iteration; without this, queued waiters would resolve against
    // an (uncapped) empty limits map and the deadlock would not reproduce.
    limiter.syncLimits([provider]);

    // Mimics SessionOrchestrator.runTurn's per-turn slot acquisition on the
    // pinned provider: tryAcquire immediately, else queue FIFO via waitForSlot
    // (which has no timeout in production). The watchdog converts a
    // double-acquisition deadlock into a fast, explicit cell failure instead
    // of hanging the test.
    let turnSeq = 0;
    const sessionOrchestrator = {
      createSession: async (input: { title: string; benchmarkCellId?: string | null }) => ({
        session: await sessionStore.create({
          title: input.title,
          benchmarkCellId: input.benchmarkCellId ?? null,
        }),
      }),
      sendMessage: async (sessionId: string) => {
        const turnId = `bench-turn-${(turnSeq += 1)}`;
        const watchdog = new AbortController();
        const timer = setTimeout(() => watchdog.abort(), 800);
        try {
          const lease = limiter.tryAcquire(provider.id, provider.maxConcurrentTurns, turnId);
          if (lease) {
            await new Promise((resolve) => setTimeout(resolve, 20));
            lease.release();
            return;
          }
          const grant = await limiter.waitForSlot([provider.id], {
            turnId,
            sessionId,
            abortSignal: watchdog.signal,
          });
          await new Promise((resolve) => setTimeout(resolve, 20));
          grant.release();
        } catch {
          throw new Error('benchmark turn deadlocked waiting for a provider slot');
        } finally {
          clearTimeout(timer);
        }
      },
      waitForSessionIdle: async () => {},
      cancelActiveTurn: async () => {},
    };

    const runner = new BenchmarkRunner({
      benchmarkStore,
      benchmarkEventBus,
      providerStore,
      runnerHub: { listRunners: () => [], hasOnlineRunner: () => true } as never,
      sessionOrchestrator: sessionOrchestrator as never,
      sessionStore,
      concurrencyLimiter: limiter,
    });

    const { run } = await runner.startRun({
      name: 'Agentic concurrency regression',
      mode: 'agentic',
      targets: [{ id: 't1', providerId: provider.id }],
      agenticConfig: {
        prompts: [{ id: 'p1', label: 'Ping', content: 'Say hello' }],
        verifyTimeoutMs: 120_000,
        cleanupWorktree: true,
        mode: 'autopilot',
        requiredLabels: [],
        repeats: 2,
      },
    });

    await runner.waitForRun(run.id);

    const cells = await benchmarkStore.listCells(run.id);
    assert.equal(cells.length, 2);
    for (const cell of cells) {
      // Before the fix, the benchmark-level grant held the provider's only
      // slot while the cell's own pinned turn queued forever for one.
      assert.equal(cell.status, 'completed', cell.error ?? 'cell did not complete');
    }
  });

  it('serves /api/benchmarks suites, review, and CSV/JSON export routes', async () => {
    const app = await buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        MASTER_ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      }),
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

      const presetsRes = await app.inject({
        method: 'GET',
        url: '/api/benchmarks/presets',
      });
      assert.equal(presetsRes.statusCode, 200);
      const presetsPayload = presetsRes.json() as { presets: Array<{ id: string }> };
      assert.equal(presetsPayload.presets.length, BUILTIN_BENCHMARK_PRESETS.length);
      assert.ok(presetsPayload.presets.some((p) => p.id === 'rubiks-cube-3d'));

      const captureRes = await app.inject({
        method: 'POST',
        url: `/api/benchmarks/runs/${run.id}/capture`,
        payload: {},
      });
      assert.equal(captureRes.statusCode, 200);
    } finally {
      await app.close();
    }
  });

  it('extracts visual artifacts, uploads PNGs to AttachmentStorage, and runs VLM judge + comparative ranking with 400 fallback', async () => {
    const benchmarkStore = new InMemoryBenchmarkStore();
    const benchmarkEventBus = new BenchmarkEventBus();
    const providerStore = new InMemoryProviderAccountStore('0123456789abcdef0123456789abcdef');
    const sessionStore = new InMemorySessionStore();
    const attachmentStorage = new InMemoryAttachmentStorage();

    const targetProvider = await providerStore.create({
      name: 'Strata Target',
      kind: 'strata',
      harnessType: 'codex',
      modelId: 'qwen4-35b',
      strataRunnerId: 'runner-1',
      strataInstanceId: 'default',
    });

    const judgeProvider = await providerStore.create({
      name: 'Strata Judge',
      kind: 'strata',
      harnessType: 'codex',
      modelId: 'judge-model',
      strataRunnerId: 'runner-1',
      strataInstanceId: 'default',
    });

    const png1x1 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    let judgeHttpCalls = 0;
    let sawImagePart = false;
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
      requestBenchmarkCapture: async (input: { htmlContent?: string }) => ({
        type: 'benchmark_capture_result' as const,
        requestId: 'cap-1',
        ok: true,
        extractedHtml: input.htmlContent,
        screenshots: [
          { label: 'initial', pngBase64: png1x1, width: 1280, height: 800 },
          { label: 'after', pngBase64: png1x1, width: 1280, height: 800, diffFromPrevPct: 14.2 },
        ],
        consoleLogs: [],
        runtimeErrorCount: 0,
        nonEmptyRender: true,
        animationDeltaPct: 14.2,
        durationMs: 320,
      }),
      strataHttpRequest: (params: {
        path: string;
        bodyBase64?: string;
        onHead: (s: number, h: Record<string, string>) => void;
        onChunk: (b: Buffer) => void;
        onEnd: (r: { durationMs: number }) => void;
      }) => {
        const body = JSON.parse(Buffer.from(params.bodyBase64 ?? '', 'base64').toString('utf8')) as {
          stream?: boolean;
          messages?: Array<{ content?: unknown }>;
        };
        queueMicrotask(() => {
          if (body.stream) {
            params.onHead(200, { 'content-type': 'text/event-stream' });
            params.onChunk(
              Buffer.from(
                'data: {"choices":[{"delta":{"content":"```html\\n<!DOCTYPE html><html><body><canvas id=\\"c\\"></canvas></body></html>\\n```"}}],"usage":{"prompt_tokens":20,"completion_tokens":30}}\n\n' +
                  'data: [DONE]\n\n',
              ),
            );
            params.onEnd({ durationMs: 40 });
            return;
          }

          judgeHttpCalls += 1;
          const content = body.messages?.[0]?.content;
          if (Array.isArray(content)) {
            sawImagePart = true;
            // Simulate non-vision judge rejecting multimodal array with HTTP 400
            params.onHead(400, { 'content-type': 'application/json' });
            params.onChunk(Buffer.from('{"error":"image_url not supported"}'));
            params.onEnd({ durationMs: 10 });
            return;
          }

          const promptStr = String(content ?? '');
          const isComparative = promptStr.includes('Candidate A');
          const responseJson = isComparative
            ? JSON.stringify({
                verdict: 'Candidate A rendered cleanly with zero errors.',
                rankings: [
                  { candidateLabel: 'Candidate A', rank: 1, summary: 'Best motion' },
                  { candidateLabel: 'Candidate B', rank: 2, summary: 'Close second' },
                ],
              })
            : JSON.stringify({
                score: 8.5,
                visualSummary: 'Cube rendered clearly.',
                rationale: 'Clean implementation.',
                criteriaScores: [
                  { criterionId: 'visual-clarity', name: '3D Visual Clarity', score: 22, maxScore: 25, notes: 'Crisp' },
                ],
              });
          params.onHead(200, { 'content-type': 'application/json' });
          params.onChunk(
            Buffer.from(JSON.stringify({ choices: [{ message: { content: responseJson } }] })),
          );
          params.onEnd({ durationMs: 25 });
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
      attachmentStorage,
    });

    const preset = BUILTIN_BENCHMARK_PRESETS[0]!;
    const { run } = await runner.startRun({
      name: 'Visual Cube Compare',
      mode: 'inference',
      targets: [
        { id: 't1', label: 'Model One', providerId: targetProvider.id },
        { id: 't2', label: 'Model Two', providerId: targetProvider.id },
      ],
      inferenceConfig: {
        prompts: [
          {
            id: preset.id,
            label: preset.name,
            content: preset.prompt,
            presetId: preset.id,
            artifactKind: preset.artifactKind,
            captureProbe: preset.captureProbe,
            rubricCriteria: preset.rubricCriteria,
          },
        ],
        contextLengths: [0],
        maxOutputTokens: 16384,
        repeats: 1,
        warmup: false,
      },
      judgeConfig: {
        enabled: true,
        providerId: judgeProvider.id,
        rubric: 'Evaluate visual fidelity.',
        scaleMax: 10,
        includeScreenshots: true,
        runComparativeRanking: true,
      },
    });

    await runner.waitForRun(run.id);

    const finished = await benchmarkStore.getRunById(run.id);
    const cells = await benchmarkStore.listCells(run.id);
    assert.equal(finished?.status, 'completed');
    assert.equal(cells.length, 2);
    assert.equal(cells[0]?.artifact?.kind, 'html');
    assert.equal(cells[0]?.artifact?.captureStatus, 'captured');
    assert.equal(cells[0]?.artifact?.screenshots.length, 2);
    assert.equal(cells[0]?.artifact?.animationDeltaPct, 14.2);

    // Screenshot should be stored in AttachmentStorage
    const stream = await attachmentStorage.getAttachmentStream(
      cells[0]!.artifact!.screenshots[0]!.storageKey,
    );
    assert.ok(stream !== null);

    // Judge attempted vision, fell back to text on 400, and populated structured criteriaScores + comparativeRankings
    assert.equal(sawImagePart, true);
    assert.ok(judgeHttpCalls >= 4);
    assert.equal(cells[0]?.judgeResult?.usedVision, false);
    assert.equal(cells[0]?.judgeResult?.score, 8.5);
    assert.equal(cells[0]?.judgeResult?.criteriaScores?.[0]?.criterionId, 'visual-clarity');

    assert.equal(finished?.summary?.comparativeRankings.length, 1);
    const ranking = finished!.summary!.comparativeRankings[0]!;
    assert.equal(ranking.rankings.length, 2);
    assert.ok(ranking.rankings.some((r) => r.cellId === cells[0]!.id));
    assert.ok(ranking.rankings.some((r) => r.cellId === cells[1]!.id));

    // Preserving comparativeRankings when computeBenchmarkRunSummary is called with existing rankings
    const preservedSummary = computeBenchmarkRunSummary(cells, finished!.summary!.comparativeRankings);
    assert.equal(preservedSummary.comparativeRankings.length, 1);
  });

  it('keeps comparativeRankings and evaluates direct multimodal judge calls cleanly', async () => {
    const providerStore = new InMemoryProviderAccountStore('0123456789abcdef0123456789abcdef');
    const attachmentStorage = new InMemoryAttachmentStorage();
    const judgeProvider = await providerStore.create({
      name: 'Vision Judge',
      kind: 'strata',
      harnessType: 'codex',
      modelId: 'vlm-judge',
      strataRunnerId: 'r1',
      strataInstanceId: 'default',
    });

    const stored = await attachmentStorage.uploadAttachment({
      sessionId: 'bench-r1',
      filename: 'frame.png',
      contentType: 'image/png',
      body: Buffer.from('fake-png-bytes'),
    });

    const mockHub = {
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
      strataHttpRequest: (params: {
        bodyBase64?: string;
        onHead: (s: number, h: Record<string, string>) => void;
        onChunk: (b: Buffer) => void;
        onEnd: (r: { durationMs: number }) => void;
      }) => {
        const body = JSON.parse(Buffer.from(params.bodyBase64 ?? '', 'base64').toString('utf8')) as {
          messages?: Array<{ content?: unknown }>;
        };
        const hasImage = Array.isArray(body.messages?.[0]?.content);
        queueMicrotask(() => {
          params.onHead(200, { 'content-type': 'application/json' });
          params.onChunk(
            Buffer.from(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        score: hasImage ? 9 : 4,
                        visualSummary: 'Saw screenshot cleanly',
                        rationale: 'Great visuals',
                        verdict: 'Candidate A wins',
                        rankings: [{ candidateLabel: 'Candidate A', rank: 1, summary: 'Sharp' }],
                      }),
                    },
                  },
                ],
              }),
            ),
          );
          params.onEnd({ durationMs: 10 });
        });
        return { abort: () => {} };
      },
    };

    const cell = {
      id: 'cell-v1',
      runId: 'r1',
      targetId: 't1',
      targetLabel: 'Model Alpha',
      providerId: 'p1',
      modelId: 'm1',
      promptId: 'pr1',
      promptLabel: 'Cube',
      contextLength: 0,
      repeatIndex: 0,
      status: 'completed' as const,
      artifact: {
        kind: 'html' as const,
        source: 'output_text' as const,
        htmlContent: '<html></html>',
        truncatedOutputWarning: false,
        captureStatus: 'captured' as const,
        screenshots: [
          {
            label: 'initial',
            storageKey: stored.storageKey,
            url: '/api/attachments/' + stored.storageKey,
            width: 1280,
            height: 800,
            capturedAt: new Date().toISOString(),
          },
        ],
        consoleLogs: [],
        runtimeErrorCount: 0,
      },
      createdAt: new Date().toISOString(),
    };

    const res = await evaluateCellWithJudge({
      cell,
      promptContent: 'Build a cube',
      judgeConfig: {
        enabled: true,
        providerId: judgeProvider.id,
        rubric: 'Score visuals',
        scaleMax: 10,
        includeScreenshots: true,
        runComparativeRanking: true,
      },
      judgeProvider,
      providerStore,
      runnerHub: mockHub,
      attachmentStorage,
    });

    assert.equal(res.usedVision, true);
    assert.equal(res.score, 9);
    assert.equal(res.visualSummary, 'Saw screenshot cleanly');

    const comp = await evaluateComparativeRanking({
      promptId: 'pr1',
      promptLabel: 'Cube',
      promptContent: 'Build a cube',
      cells: [cell],
      judgeConfig: {
        enabled: true,
        providerId: judgeProvider.id,
        rubric: 'Score visuals',
        scaleMax: 10,
        includeScreenshots: true,
        runComparativeRanking: true,
      },
      judgeProvider,
      providerStore,
      runnerHub: mockHub,
      attachmentStorage,
    });
    assert.equal(comp.usedVision, true);
    assert.equal(comp.rankings[0]?.cellId, 'cell-v1');
  });

  it('captures worktree HTML artifact in Agentic mode before cleaning up the worktree', async () => {
    const sessionStore = new InMemorySessionStore();
    const attachmentStorage = new InMemoryAttachmentStorage();
    const eventsOrder: string[] = [];

    const createdSession = await sessionStore.create({
      title: 'Agentic Bench',
      repoId: 'repo-1',
      branchName: 'bench/r1/c1',
      benchmarkCellId: 'cell-ag-1',
    });
    const sessionWithWorktree = { ...createdSession, worktreePath: '/tmp/wt-bench-1' };
    await sessionStore.appendMessage({
      sessionId: createdSession.id,
      role: 'assistant',
      content: 'Implemented index.html',
      turnDurationMs: 500,
    });

    const mockOrchestrator = {
      createSession: async () => ({ session: sessionWithWorktree }),
      sendMessage: async () => {},
      waitForSessionIdle: async () => {},
      cancelActiveTurn: async () => {},
      getDiff: async () => ({
        branchName: 'bench/r1/c1',
        baseBranch: 'main',
        files: [],
        patch: '',
        truncated: false,
      }),
    };

    const mockHub = {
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
      requestBenchmarkCapture: async (input: { worktreePath?: string }) => {
        eventsOrder.push(`capture:${input.worktreePath ?? ''}`);
        return {
          type: 'benchmark_capture_result' as const,
          requestId: 'cap-ag',
          ok: true,
          extractedHtml: '<!DOCTYPE html><html><body><canvas></canvas></body></html>',
          extractedFilePath: 'index.html',
          screenshots: [],
          consoleLogs: [],
          runtimeErrorCount: 0,
          nonEmptyRender: true,
          animationDeltaPct: 5,
          durationMs: 200,
        };
      },
      requestWorktreeCleanup: async (input: { repoLocalPath: string }) => {
        eventsOrder.push(`cleanup:${input.repoLocalPath}`);
        return {
          type: 'worktree_gc_result' as const,
          requestId: 'gc-1',
          removedPaths: [input.repoLocalPath],
          keptPaths: [],
          errors: [],
        };
      },
    };

    const res = await executeAgenticCell({
      cell: {
        id: 'cell-ag-1',
        runId: 'run-ag-1',
        targetId: 't1',
        targetLabel: 'Claude',
        providerId: 'p1',
        modelId: 'claude',
        promptId: 'rubiks-cube-3d',
        promptLabel: 'Cube',
        contextLength: 0,
        repeatIndex: 0,
        status: 'running',
        createdAt: new Date().toISOString(),
      },
      provider: {
        id: 'p1',
        name: 'Claude',
        kind: 'cli',
        harnessType: 'claude',
        baseUrl: null,
        modelId: 'claude',
        commandPrefix: [],
        hasCredentials: false,
        scheduleJson: [],
        quotaConfigJson: {},
        healthState: 'healthy',
        cooldownUntil: null,
        lastError: null,
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      prompt: {
        id: 'rubiks-cube-3d',
        label: 'Cube',
        content: 'Build cube',
        artifactKind: 'html',
      },
      config: {
        prompts: [{ id: 'rubiks-cube-3d', label: 'Cube', content: 'Build cube', artifactKind: 'html' }],
        repoId: 'repo-1',
        cleanupWorktree: true,
        verifyTimeoutMs: 60000,
        mode: 'autopilot',
        requiredLabels: [],
        repeats: 1,
      },
      sessionOrchestrator: mockOrchestrator as never,
      sessionStore,
      runnerHub: mockHub,
      attachmentStorage,
      signal: new AbortController().signal,
    });

    assert.deepEqual(eventsOrder, [
      'capture:/tmp/wt-bench-1',
      'cleanup:/tmp/wt-bench-1',
    ]);
    assert.equal(res.artifact?.source, 'worktree_file');
    assert.equal(res.artifact?.filePath, 'index.html');
    assert.equal(res.artifact?.captureStatus, 'captured');
  });

  it('passes the session runner affinity to capture and performs a 2-hop render when the workspace runner lacks Playwright', async () => {
    const sessionStore = new InMemorySessionStore();
    const attachmentStorage = new InMemoryAttachmentStorage();
    const png1x1 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    const createdSession = await sessionStore.create({ title: 'Agentic Bench 2-hop' });
    const sessionWithWorktree = { ...createdSession, worktreePath: `/scratch/${createdSession.id}` };

    const captureCalls: Array<{
      runnerId?: string;
      worktreePath?: string;
      htmlContent?: string;
    }> = [];

    const mockOrchestrator = {
      createSession: async () => ({ session: sessionWithWorktree }),
      sendMessage: async () => {},
      waitForSessionIdle: async () => {},
      cancelActiveTurn: async () => {},
    };

    const mockHub = {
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
      getLastRunnerForSession: (sessionId: string) =>
        sessionId === createdSession.id ? 'runner-workspace-1' : undefined,
      requestBenchmarkCapture: async (input: {
        runnerId?: string;
        worktreePath?: string;
        htmlContent?: string;
      }) => {
        captureCalls.push({
          runnerId: input.runnerId,
          worktreePath: input.worktreePath,
          htmlContent: input.htmlContent,
        });
        if (input.worktreePath) {
          // Hop 1: the workspace runner extracted index.html but has no
          // Playwright/Chromium, so it reports ok:false with the HTML only.
          return {
            type: 'benchmark_capture_result' as const,
            requestId: 'hop-workspace',
            ok: false,
            extractedHtml: '<!DOCTYPE html><html><body>inlined-artifact</body></html>',
            extractedFilePath: 'index.html',
            screenshots: [],
            consoleLogs: [],
            runtimeErrorCount: 0,
            nonEmptyRender: null,
            animationDeltaPct: null,
            durationMs: 40,
            error: 'Playwright/Chromium visual capture is not available on this runner',
          };
        }
        // Hop 2: rendering re-dispatched to a Playwright-capable runner.
        return {
          type: 'benchmark_capture_result' as const,
          requestId: 'hop-render',
          ok: true,
          extractedHtml: input.htmlContent,
          screenshots: [{ label: 'initial', pngBase64: png1x1, width: 1280, height: 800 }],
          consoleLogs: [],
          runtimeErrorCount: 0,
          nonEmptyRender: true,
          animationDeltaPct: null,
          durationMs: 300,
        };
      },
    };

    const res = await executeAgenticCell({
      cell: {
        id: 'cell-ag-2hop',
        runId: 'run-ag-2hop',
        targetId: 't1',
        targetLabel: 'Claude',
        providerId: 'p1',
        modelId: 'claude',
        promptId: 'pr-2hop',
        promptLabel: 'Pelican',
        contextLength: 0,
        repeatIndex: 0,
        status: 'running',
        createdAt: new Date().toISOString(),
      },
      provider: {
        id: 'p1',
        name: 'Claude',
        kind: 'cli',
        harnessType: 'claude',
        baseUrl: null,
        modelId: 'claude',
        commandPrefix: [],
        hasCredentials: false,
        scheduleJson: [],
        quotaConfigJson: {},
        healthState: 'healthy',
        cooldownUntil: null,
        lastError: null,
        enabled: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      prompt: {
        id: 'pr-2hop',
        label: 'Pelican',
        content: 'Draw a pelican',
        artifactKind: 'html',
      },
      config: {
        prompts: [
          { id: 'pr-2hop', label: 'Pelican', content: 'Draw a pelican', artifactKind: 'html' },
        ],
        verifyTimeoutMs: 60_000,
        cleanupWorktree: false,
        mode: 'autopilot',
        requiredLabels: [],
        repeats: 1,
      },
      sessionOrchestrator: mockOrchestrator as never,
      sessionStore,
      runnerHub: mockHub as never,
      attachmentStorage,
      signal: new AbortController().signal,
    });

    // Capture is pinned to the runner that executed the session's turn
    assert.equal(captureCalls.length, 2);
    assert.equal(captureCalls[0]?.runnerId, 'runner-workspace-1');
    assert.equal(captureCalls[0]?.worktreePath, `/scratch/${createdSession.id}`);
    // The render hop drops the pin so RunnerHub can pick any Playwright runner
    assert.equal(captureCalls[1]?.runnerId, undefined);
    assert.ok(captureCalls[1]?.htmlContent?.includes('inlined-artifact'));

    assert.equal(res.artifact?.source, 'worktree_file');
    assert.equal(res.artifact?.filePath, 'index.html');
    assert.equal(res.artifact?.captureStatus, 'captured');
    assert.equal(res.artifact?.captureError, null);
    assert.equal(res.artifact?.screenshots.length, 1);
    assert.equal(res.artifact?.nonEmptyRender, true);
  });

  it('recovers worktree artifacts for completed repo-less agentic cells via Capture Visuals', async () => {
    const benchmarkStore = new InMemoryBenchmarkStore();
    const benchmarkEventBus = new BenchmarkEventBus();
    const providerStore = new InMemoryProviderAccountStore('0123456789abcdef0123456789abcdef');
    const sessionStore = new InMemorySessionStore();

    // Simulates a scratch-session cell that finished with "Artifact Kind: none"
    // because the capture ran against the unresolved virtual /scratch path.
    const session = await sessionStore.create({
      title: '[Bench] Recovery',
      worktreePath: null,
    });
    const run = await benchmarkStore.createRun({
      name: 'Recovery run',
      mode: 'agentic',
      status: 'completed',
      configSnapshot: {
        targets: [{ id: 't1', providerId: 'p1', label: 'Model X' }],
        agenticConfig: {
          prompts: [
            { id: 'pr-rec', label: 'Pelican', content: 'Draw a pelican', artifactKind: 'html' },
          ],
          verifyTimeoutMs: 60_000,
          cleanupWorktree: true,
          mode: 'autopilot',
          requiredLabels: [],
          repeats: 1,
        },
      },
    });
    const [createdCell] = await benchmarkStore.createCells([
      {
        runId: run.id,
        targetId: 't1',
        targetLabel: 'Model X',
        providerId: 'p1',
        modelId: 'm1',
        promptId: 'pr-rec',
        promptLabel: 'Pelican',
        status: 'completed',
      },
    ]);
    assert.ok(createdCell);
    // createCells only seeds identity fields; the finished-run state is applied
    // via updateCell, mirroring what executeSingleCell persists on completion.
    const cell = await benchmarkStore.updateCell(createdCell.id, {
      status: 'completed',
      sessionId: session.id,
      outputText: 'I wrote index.html into the workspace and summarized it.',
      artifact: {
        kind: 'none',
        source: 'output_text',
        filePath: null,
        htmlContent: null,
        truncatedOutputWarning: false,
        captureStatus: 'skipped',
        captureError: 'No renderable HTML or SVG artifact found in output',
        screenshots: [],
        consoleLogs: [],
        runtimeErrorCount: 0,
        nonEmptyRender: null,
        animationDeltaPct: null,
        capturedAt: null,
      },
    });
    assert.equal(cell?.status, 'completed');

    // The session row has no worktreePath: recovery must derive the scratch
    // fallback `/scratch/<sessionId>` and pin to the remembered runner.
    const captureCalls: Array<{ runnerId?: string; worktreePath?: string }> = [];
    const runnerHub = {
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
      getLastRunnerForSession: (sessionId: string) =>
        sessionId === session.id ? 'runner-affinity-1' : undefined,
      requestBenchmarkCapture: async (input: { runnerId?: string; worktreePath?: string }) => {
        captureCalls.push({ runnerId: input.runnerId, worktreePath: input.worktreePath });
        return {
          type: 'benchmark_capture_result' as const,
          requestId: 'cap-recover',
          ok: true,
          extractedHtml: '<!DOCTYPE html><html><body>recovered-pelican</body></html>',
          extractedFilePath: 'index.html',
          screenshots: [],
          consoleLogs: [],
          runtimeErrorCount: 0,
          nonEmptyRender: true,
          animationDeltaPct: null,
          durationMs: 120,
        };
      },
    };

    const runner = new BenchmarkRunner({
      benchmarkStore,
      benchmarkEventBus,
      providerStore,
      runnerHub: runnerHub as never,
      sessionOrchestrator: {} as never,
      sessionStore,
    });

    const { cells } = await runner.captureRunArtifacts(run.id);

    assert.equal(captureCalls.length, 1);
    assert.equal(captureCalls[0]?.worktreePath, `/scratch/${session.id}`);
    assert.equal(captureCalls[0]?.runnerId, 'runner-affinity-1');
    assert.equal(cells[0]?.artifact?.kind, 'html');
    assert.equal(cells[0]?.artifact?.source, 'worktree_file');
    assert.equal(cells[0]?.artifact?.filePath, 'index.html');
    assert.equal(cells[0]?.artifact?.captureStatus, 'captured');
    assert.equal(cells[0]?.artifact?.htmlContent, '<!DOCTYPE html><html><body>recovered-pelican</body></html>');
  });

  it('supports CLI harness providers (agy/claude/codex/copilot) for LLM-as-a-Judge with attachment fallback', async () => {
    const providerStore = new InMemoryProviderAccountStore('0123456789abcdef0123456789abcdef');
    const attachmentStorage = new InMemoryAttachmentStorage();

    const cliJudge = await providerStore.create({
      name: 'Gemini Antigravity',
      kind: 'cli',
      harnessType: 'agy',
      modelId: 'gemini-pro-orchestrator-neon',
    });

    const stored = await attachmentStorage.uploadAttachment({
      sessionId: 'bench-cli-judge',
      filename: 'shot.png',
      contentType: 'image/png',
      body: Buffer.from('fake-png-bytes'),
    });

    const dispatchCalls: Array<{
      harness: string;
      model: string;
      attachmentCount: number;
    }> = [];

    const mockHub = {
      listRunners: () => [],
      hasOnlineRunner: () => true,
      dispatchTurn: async (input: {
        sessionId: string;
        turnId: string;
        harness: string;
        model: string;
        attachments?: Array<{ filename: string }>;
      }) => {
        const attachmentCount = input.attachments?.length ?? 0;
        dispatchCalls.push({ harness: input.harness, model: input.model, attachmentCount });
        if (attachmentCount > 0) {
          throw new Error('Image attachments unsupported for this model');
        }
        return {
          type: 'turn_result' as const,
          requestId: 'req-cli-judge',
          sessionId: input.sessionId,
          turnId: input.turnId,
          status: 'completed' as const,
          finalText: JSON.stringify({
            score: 8.5,
            rationale: 'Clean implementation',
            verdict: 'Candidate A leads',
            rankings: [{ candidateLabel: 'Candidate A', rank: 1, summary: 'Best output' }],
          }),
          durationMs: 120,
        };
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
    };

    const cell = {
      id: 'cell-cli-j1',
      runId: 'run-cli-j1',
      targetId: 't1',
      targetLabel: 'Target A',
      providerId: 'p1',
      modelId: 'm1',
      promptId: 'pr1',
      promptLabel: 'Cube',
      contextLength: 0,
      repeatIndex: 0,
      status: 'completed' as const,
      outputText: '<html><body>ok</body></html>',
      artifact: {
        kind: 'html' as const,
        source: 'output_text' as const,
        htmlContent: '<html><body>ok</body></html>',
        truncatedOutputWarning: false,
        captureStatus: 'captured' as const,
        screenshots: [
          {
            label: 'initial',
            storageKey: stored.storageKey,
            url: '/api/attachments/' + stored.storageKey,
            width: 1280,
            height: 800,
            capturedAt: new Date().toISOString(),
          },
        ],
        consoleLogs: [],
        runtimeErrorCount: 0,
      },
      createdAt: new Date().toISOString(),
    };

    const res = await evaluateCellWithJudge({
      cell,
      promptContent: 'Build a cube',
      judgeConfig: {
        enabled: true,
        providerId: cliJudge.id,
        modelId: 'gemini-3-pro-high',
        rubric: 'Score visuals and code',
        scaleMax: 10,
        includeScreenshots: true,
        runComparativeRanking: true,
      },
      judgeProvider: cliJudge,
      providerStore,
      runnerHub: mockHub,
      attachmentStorage,
    });

    assert.equal(res.score, 8.5);
    assert.equal(res.usedVision, false);
    assert.equal(res.modelId, 'gemini-3-pro-high');
    assert.deepEqual(dispatchCalls, [
      { harness: 'agy', model: 'gemini-3-pro-high', attachmentCount: 1 },
      { harness: 'agy', model: 'gemini-3-pro-high', attachmentCount: 0 },
    ]);

    const comp = await evaluateComparativeRanking({
      promptId: 'pr1',
      promptLabel: 'Cube',
      promptContent: 'Build a cube',
      cells: [cell],
      judgeConfig: {
        enabled: true,
        providerId: cliJudge.id,
        rubric: 'Score visuals',
        scaleMax: 10,
        includeScreenshots: false,
        runComparativeRanking: true,
      },
      judgeProvider: cliJudge,
      providerStore,
      runnerHub: mockHub,
      attachmentStorage,
    });

    assert.equal(comp.verdict, 'Candidate A leads');
    assert.equal(comp.rankings[0]?.cellId, 'cell-cli-j1');
    assert.equal(comp.modelId, 'gemini-pro-orchestrator-neon');
  });
});
