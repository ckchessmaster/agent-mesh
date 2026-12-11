import {
  BUILTIN_BENCHMARK_PRESETS,
  BenchmarkModeSchema,
  BenchmarkRunStatusSchema,
  CreateBenchmarkRunInputSchema,
  CreateBenchmarkSuiteInputSchema,
  TriggerBenchmarkCaptureInputSchema,
  TriggerBenchmarkJudgeInputSchema,
  UpdateBenchmarkReviewInputSchema,
  UpdateBenchmarkSuiteInputSchema,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { BenchmarkEventBus } from '../benchmarks/benchmark-event-bus.js';
import { computeBenchmarkRunSummary, type BenchmarkRunner } from '../benchmarks/benchmark-runner.js';
import type { BenchmarkStore } from '../benchmarks/benchmark-store.js';

export interface BenchmarkRoutesDeps {
  benchmarkStore: BenchmarkStore;
  benchmarkEventBus: BenchmarkEventBus;
  benchmarkRunner: BenchmarkRunner;
}

const IdParamsSchema = z.object({ id: z.string().min(1) });
const ReviewParamsSchema = z.object({
  runId: z.string().min(1),
  cellId: z.string().min(1),
});
const JudgeParamsSchema = z.object({
  runId: z.string().min(1),
});
const ListRunsQuerySchema = z.object({
  suiteId: z.string().min(1).optional(),
  mode: BenchmarkModeSchema.optional(),
  status: BenchmarkRunStatusSchema.optional(),
});
const ExportQuerySchema = z.object({
  format: z.enum(['json', 'csv']).default('json'),
});

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (str.includes(',') || str.includes('"') || str.includes('\n') || str.includes('\r')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function registerBenchmarkRoutes(
  app: FastifyInstance,
  deps: BenchmarkRoutesDeps,
): void {
  // -------------------------------------------------------------------------
  // Built-in Visual Benchmark Presets
  // -------------------------------------------------------------------------

  app.get('/api/benchmarks/presets', async () => {
    return { presets: BUILTIN_BENCHMARK_PRESETS };
  });

  // -------------------------------------------------------------------------
  // Suites
  // -------------------------------------------------------------------------

  app.get('/api/benchmarks/suites', async () => {
    const suites = await deps.benchmarkStore.listSuites();
    return { suites };
  });

  app.post('/api/benchmarks/suites', async (request, reply) => {
    const input = CreateBenchmarkSuiteInputSchema.parse(request.body);
    const suite = await deps.benchmarkStore.createSuite(input);
    return reply.code(201).send({ suite });
  });

  app.get('/api/benchmarks/suites/:id', async (request, reply) => {
    const { id } = IdParamsSchema.parse(request.params);
    const suite = await deps.benchmarkStore.getSuiteById(id);
    if (!suite) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark suite not found' });
    }
    return { suite };
  });

  app.patch('/api/benchmarks/suites/:id', async (request, reply) => {
    const { id } = IdParamsSchema.parse(request.params);
    const input = UpdateBenchmarkSuiteInputSchema.parse(request.body);
    const suite = await deps.benchmarkStore.updateSuite(id, input);
    if (!suite) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark suite not found' });
    }
    return { suite };
  });

  app.delete('/api/benchmarks/suites/:id', async (request, reply) => {
    const { id } = IdParamsSchema.parse(request.params);
    const deleted = await deps.benchmarkStore.deleteSuite(id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark suite not found' });
    }
    return { deleted: true };
  });

  // -------------------------------------------------------------------------
  // Runs
  // -------------------------------------------------------------------------

  app.get('/api/benchmarks/runs', async (request) => {
    const query = ListRunsQuerySchema.parse(request.query ?? {});
    const runs = await deps.benchmarkStore.listRuns(query);
    return { runs };
  });

  app.post('/api/benchmarks/runs', async (request, reply) => {
    const input = CreateBenchmarkRunInputSchema.parse(request.body);
    const result = await deps.benchmarkRunner.startRun(input);
    return reply.code(201).send(result);
  });

  app.get('/api/benchmarks/runs/:id', async (request, reply) => {
    const { id } = IdParamsSchema.parse(request.params);
    const run = await deps.benchmarkStore.getRunById(id);
    if (!run) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark run not found' });
    }
    const cells = await deps.benchmarkStore.listCells(id);
    return { run, cells };
  });

  app.post('/api/benchmarks/runs/:id/cancel', async (request, reply) => {
    const { id } = IdParamsSchema.parse(request.params);
    const run = await deps.benchmarkRunner.cancelRun(id);
    if (!run) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark run not found' });
    }
    return { run };
  });

  app.delete('/api/benchmarks/runs/:id', async (request, reply) => {
    const { id } = IdParamsSchema.parse(request.params);
    await deps.benchmarkRunner.cancelRun(id);
    const deleted = await deps.benchmarkStore.deleteRun(id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark run not found' });
    }
    return { deleted: true };
  });

  // -------------------------------------------------------------------------
  // SSE Stream
  // -------------------------------------------------------------------------

  app.get('/api/benchmarks/runs/:id/stream', async (request, reply) => {
    const { id } = IdParamsSchema.parse(request.params);
    const run = await deps.benchmarkStore.getRunById(id);
    if (!run) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark run not found' });
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    const writeEvent = (eventId: string, payload: unknown) => {
      if (reply.raw.writableEnded) return;
      reply.raw.write(`id: ${eventId}\nevent: benchmark_event\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    const unsubscribe = deps.benchmarkEventBus.subscribe(id, (envelope) => {
      writeEvent(envelope.id, envelope.event);
    });

    // Send initial snapshot
    writeEvent('snapshot', { type: 'run_updated', run });

    const heartbeat = setInterval(() => {
      if (!reply.raw.writableEnded) {
        reply.raw.write(': keepalive\n\n');
      }
    }, 15_000);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    });
  });

  // -------------------------------------------------------------------------
  // Export (JSON / CSV)
  // -------------------------------------------------------------------------

  app.get('/api/benchmarks/runs/:id/export', async (request, reply) => {
    const { id } = IdParamsSchema.parse(request.params);
    const { format } = ExportQuerySchema.parse(request.query ?? {});
    const run = await deps.benchmarkStore.getRunById(id);
    if (!run) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark run not found' });
    }
    const cells = await deps.benchmarkStore.listCells(id);

    if (format === 'csv') {
      const headers = [
        'cellId',
        'targetLabel',
        'providerId',
        'modelId',
        'strataPreset',
        'promptLabel',
        'contextLength',
        'repeatIndex',
        'status',
        'ttftMs',
        'prefillTokensPerSec',
        'decodeTokensPerSec',
        'totalDurationMs',
        'inputTokens',
        'outputTokens',
        'cachedPromptTokens',
        'estimatedCostUsd',
        'peakVramMb',
        'peakRamMb',
        'verifyExitCode',
        'judgeScore',
        'humanRating',
        'winner',
        'error',
      ];
      const lines = [headers.join(',')];
      for (const c of cells) {
        lines.push(
          [
            c.id,
            c.targetLabel,
            c.providerId,
            c.modelId,
            c.strataPreset ?? '',
            c.promptLabel,
            c.contextLength,
            c.repeatIndex,
            c.status,
            c.metrics?.ttftMs ?? '',
            c.metrics?.prefillTokensPerSec ?? '',
            c.metrics?.decodeTokensPerSec ?? '',
            c.metrics?.totalDurationMs ?? '',
            c.metrics?.inputTokens ?? '',
            c.metrics?.outputTokens ?? '',
            c.metrics?.cachedPromptTokens ?? '',
            c.metrics?.estimatedCostUsd ?? '',
            c.metrics?.peakVramMb ?? '',
            c.metrics?.peakRamMb ?? '',
            c.verifyOutput?.exitCode ?? '',
            c.judgeResult?.score ?? '',
            c.humanReview?.rating ?? '',
            c.humanReview?.winner ? 'true' : 'false',
            c.error ?? '',
          ]
            .map(csvEscape)
            .join(','),
        );
      }

      return reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="benchmark-${run.id.slice(0, 8)}.csv"`)
        .send(lines.join('\n'));
    }

    return reply
      .header('content-type', 'application/json; charset=utf-8')
      .header('content-disposition', `attachment; filename="benchmark-${run.id.slice(0, 8)}.json"`)
      .send(JSON.stringify({ run, cells }, null, 2));
  });

  // -------------------------------------------------------------------------
  // Human Review & LLM-as-a-Judge
  // -------------------------------------------------------------------------

  app.patch('/api/benchmarks/runs/:runId/cells/:cellId/review', async (request, reply) => {
    const { runId, cellId } = ReviewParamsSchema.parse(request.params);
    const input = UpdateBenchmarkReviewInputSchema.parse(request.body);

    const cell = await deps.benchmarkStore.getCellById(cellId);
    if (!cell || cell.runId !== runId) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark cell not found' });
    }

    const nextReview = {
      ...(cell.humanReview ?? {}),
      ...(input.rating !== undefined ? { rating: input.rating } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.winner !== undefined ? { winner: input.winner } : {}),
    };

    const updatedCell = await deps.benchmarkStore.updateCell(cellId, {
      humanReview: nextReview,
    });

    if (input.winner === true) {
      await deps.benchmarkStore.setRunWinnerCell(runId, cellId);
    } else if (input.winner === false) {
      const run = await deps.benchmarkStore.getRunById(runId);
      if (run?.winnerCellId === cellId) {
        await deps.benchmarkStore.setRunWinnerCell(runId, null);
      }
    }

    const existingRun = await deps.benchmarkStore.getRunById(runId);
    const cells = await deps.benchmarkStore.listCells(runId);
    const summary = computeBenchmarkRunSummary(
      cells,
      existingRun?.summary?.comparativeRankings ?? [],
    );
    const updatedRun = await deps.benchmarkStore.updateRun(runId, { summary });

    if (updatedCell) {
      deps.benchmarkEventBus.publish(runId, { type: 'cell_updated', cell: updatedCell });
    }
    if (updatedRun) {
      deps.benchmarkEventBus.publish(runId, { type: 'run_updated', run: updatedRun });
    }

    return { cell: updatedCell, run: updatedRun };
  });

  app.post('/api/benchmarks/runs/:runId/capture', async (request, reply) => {
    const { runId } = JudgeParamsSchema.parse(request.params);
    const input = TriggerBenchmarkCaptureInputSchema.parse(request.body ?? {});
    const run = await deps.benchmarkStore.getRunById(runId);
    if (!run) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark run not found' });
    }

    const result = await deps.benchmarkRunner.captureRunArtifacts(runId, input.cellIds);
    return result;
  });

  app.post('/api/benchmarks/runs/:runId/judge', async (request, reply) => {
    const { runId } = JudgeParamsSchema.parse(request.params);
    const input = TriggerBenchmarkJudgeInputSchema.parse(request.body ?? {});
    const run = await deps.benchmarkStore.getRunById(runId);
    if (!run) {
      return reply.code(404).send({ error: 'not_found', message: 'Benchmark run not found' });
    }

    const result = await deps.benchmarkRunner.judgeRun(runId, {
      judgeConfig: input.judgeConfig,
      cellIds: input.cellIds,
    });
    return result;
  });
}
