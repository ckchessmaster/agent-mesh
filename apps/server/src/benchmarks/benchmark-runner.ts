import { randomUUID } from 'node:crypto';
import { parseFleetStrataProviderId } from '@agentmesh/shared';
import type {
  AgenticConfig,
  AgenticPrompt,
  BenchmarkCellDto,
  BenchmarkComparativeRanking,
  BenchmarkConfigSnapshot,
  BenchmarkMode,
  BenchmarkRunDto,
  BenchmarkRunSummary,
  BenchmarkTarget,
  BenchmarkTargetAggregate,
  CreateBenchmarkRunInput,
  InferenceConfig,
  InferencePrompt,
  JudgeConfig,
} from '@agentmesh/shared';
import type { CliCompanionStore } from '../routing/companion-store.js';
import type { ProviderConcurrencyLimiter } from '../routing/provider-concurrency.js';
import type { ProviderAccountDto, ProviderAccountStore } from '../routing/provider-store.js';
import type { UsageLedgerStore } from '../routing/usage-store.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import type { SessionOrchestrator } from '../sessions/session-orchestrator.js';
import type { SessionStore } from '../sessions/session-store.js';
import type { AttachmentStorage } from '../storage/s3.js';
import type { StrataTelemetryStore } from '../strata/strata-telemetry-store.js';
import { executeAgenticCell } from './agentic-executor.js';
import { captureAndStoreCellArtifact } from './artifact-capture.js';
import type { BenchmarkEventBus } from './benchmark-event-bus.js';
import type { BenchmarkStore, CreateBenchmarkCellRecordInput } from './benchmark-store.js';
import { executeInferenceCell } from './inference-executor.js';
import { evaluateCellWithJudge, evaluateComparativeRanking } from './judge-evaluator.js';

export interface BenchmarkLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

export interface BenchmarkRunnerDeps {
  benchmarkStore: BenchmarkStore;
  benchmarkEventBus: BenchmarkEventBus;
  providerStore: ProviderAccountStore;
  companionStore?: CliCompanionStore;
  runnerHub: RunnerDispatcher;
  sessionOrchestrator: SessionOrchestrator;
  sessionStore: SessionStore;
  usageStore?: UsageLedgerStore;
  attachmentStorage?: AttachmentStorage;
  strataTelemetryStore?: StrataTelemetryStore;
  concurrencyLimiter?: ProviderConcurrencyLimiter;
  maxParallelWorkers?: number;
  logger?: BenchmarkLogger;
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0]!;
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo]!;
  const weight = idx - lo;
  return Number((sorted[lo]! * (1 - weight) + sorted[hi]! * weight).toFixed(2));
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return percentile(sorted, 50);
}

function p95(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return percentile(sorted, 95);
}

export function computeBenchmarkRunSummary(
  cells: BenchmarkCellDto[],
  comparativeRankings: BenchmarkComparativeRanking[] = [],
): BenchmarkRunSummary {
  let completedCells = 0;
  let failedCells = 0;
  let cancelledCells = 0;
  let totalCostUsd = 0;

  const groups = new Map<string, BenchmarkCellDto[]>();
  for (const cell of cells) {
    if (cell.status === 'completed') completedCells += 1;
    else if (cell.status === 'failed') failedCells += 1;
    else if (cell.status === 'cancelled') cancelledCells += 1;
    totalCostUsd += cell.metrics?.estimatedCostUsd ?? 0;

    const key = `${cell.targetId}::${cell.contextLength}`;
    const list = groups.get(key) ?? [];
    list.push(cell);
    groups.set(key, list);
  }

  const aggregates: BenchmarkTargetAggregate[] = [];
  for (const groupCells of groups.values()) {
    const first = groupCells[0]!;
    const completed = groupCells.filter((c) => c.status === 'completed');
    const failed = groupCells.filter((c) => c.status === 'failed');

    const ttfts = completed
      .map((c) => c.metrics?.ttftMs)
      .filter((v): v is number => typeof v === 'number');
    const decodeTps = completed
      .map((c) => c.metrics?.decodeTokensPerSec)
      .filter((v): v is number => typeof v === 'number');
    const prefillTps = completed
      .map((c) => c.metrics?.prefillTokensPerSec)
      .filter((v): v is number => typeof v === 'number');
    const durations = completed
      .map((c) => c.metrics?.totalDurationMs)
      .filter((v): v is number => typeof v === 'number');

    const verified = completed.filter((c) => c.verifyOutput !== null && c.verifyOutput !== undefined);
    const passedVerify = verified.filter((c) => c.verifyOutput?.exitCode === 0);
    const passRate =
      verified.length > 0
        ? Number((passedVerify.length / verified.length).toFixed(3))
        : completed.length > 0
          ? Number((completed.length / (completed.length + failed.length)).toFixed(3))
          : null;

    const judgeScores = groupCells
      .map((c) => c.judgeResult)
      .filter((j): j is NonNullable<typeof j> => Boolean(j && !j.error))
      .map((j) => j.score);
    const avgJudgeScore =
      judgeScores.length > 0
        ? Number((judgeScores.reduce((a, b) => a + b, 0) / judgeScores.length).toFixed(2))
        : null;

    const humanRatings = groupCells
      .map((c) => c.humanReview?.rating)
      .filter((r): r is number => typeof r === 'number');
    const avgHumanRating =
      humanRatings.length > 0
        ? Number((humanRatings.reduce((a, b) => a + b, 0) / humanRatings.length).toFixed(2))
        : null;

    const groupCost = groupCells.reduce(
      (sum, c) => sum + (c.metrics?.estimatedCostUsd ?? 0),
      0,
    );

    aggregates.push({
      targetId: first.targetId,
      targetLabel: first.targetLabel,
      providerId: first.providerId,
      modelId: first.modelId,
      strataPreset: first.strataPreset ?? null,
      contextLength: first.contextLength,
      totalCells: groupCells.length,
      completedCells: completed.length,
      failedCells: failed.length,
      medianTtftMs: median(ttfts),
      p95TtftMs: p95(ttfts),
      medianDecodeTps: median(decodeTps),
      p95DecodeTps: p95(decodeTps),
      medianPrefillTps: median(prefillTps),
      medianDurationMs: median(durations),
      passRate,
      avgJudgeScore,
      avgHumanRating,
      totalCostUsd: Number(groupCost.toFixed(6)),
    });
  }

  return {
    totalCells: cells.length,
    completedCells,
    failedCells,
    cancelledCells,
    totalCostUsd: Number(totalCostUsd.toFixed(6)),
    aggregates,
    comparativeRankings,
  };
}

export class BenchmarkRunner {
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly activeRunPromises = new Map<string, Promise<void>>();
  private readonly maxParallelWorkers: number;

  constructor(private readonly deps: BenchmarkRunnerDeps) {
    this.maxParallelWorkers = deps.maxParallelWorkers ?? 6;
  }

  async startRun(input: CreateBenchmarkRunInput): Promise<{
    run: BenchmarkRunDto;
    cells: BenchmarkCellDto[];
  }> {
    let suiteId: string | null = null;
    let mode: BenchmarkMode;
    let targets: BenchmarkTarget[];
    let inferenceConfig: InferenceConfig | undefined;
    let agenticConfig: AgenticConfig | undefined;
    let judgeConfig: JudgeConfig | undefined;
    let defaultName: string;

    if (input.suiteId) {
      const suite = await this.deps.benchmarkStore.getSuiteById(input.suiteId);
      if (!suite) {
        throw new Error(`Benchmark suite "${input.suiteId}" not found`);
      }
      suiteId = suite.id;
      mode = input.mode ?? suite.mode;
      targets = input.targets ?? suite.targets;
      if (mode === 'inference') {
        inferenceConfig = input.inferenceConfig ?? (suite.config as InferenceConfig);
      } else {
        agenticConfig = input.agenticConfig ?? (suite.config as AgenticConfig);
      }
      judgeConfig = input.judgeConfig ?? suite.judgeConfig ?? undefined;
      defaultName = `${suite.name} (${new Date().toISOString().slice(0, 16).replace('T', ' ')})`;
    } else {
      if (!input.mode || !input.targets || input.targets.length === 0) {
        throw new Error('mode and at least one target are required');
      }
      mode = input.mode;
      targets = input.targets;
      inferenceConfig = input.inferenceConfig;
      agenticConfig = input.agenticConfig;
      judgeConfig = input.judgeConfig;
      defaultName = `Quick Compare (${new Date().toISOString().slice(0, 16).replace('T', ' ')})`;
    }

    if (mode === 'inference' && (!inferenceConfig || inferenceConfig.prompts.length === 0)) {
      throw new Error('Inference benchmark requires at least one prompt');
    }
    if (mode === 'agentic' && (!agenticConfig || agenticConfig.prompts.length === 0)) {
      throw new Error('Agentic benchmark requires at least one prompt');
    }

    const configSnapshot: BenchmarkConfigSnapshot = {
      targets,
      ...(inferenceConfig ? { inferenceConfig } : {}),
      ...(agenticConfig ? { agenticConfig } : {}),
      ...(judgeConfig ? { judgeConfig } : {}),
    };

    const runId = randomUUID();
    const run = await this.deps.benchmarkStore.createRun({
      id: runId,
      suiteId,
      name: input.name?.trim() || defaultName,
      mode,
      status: 'queued',
      configSnapshot,
    });

    const providers = await this.deps.providerStore.list();
    const providerMap = new Map(providers.map((p) => [p.id, p]));
    const runnerNameMap = new Map(
      (this.deps.runnerHub?.listRunners?.() ?? []).map((r) => [
        r.runnerId,
        r.hostname || r.runnerId,
      ]),
    );

    const resolveInferenceTargetProvider = (target: BenchmarkTarget): ProviderAccountDto | undefined => {
      const existing = providerMap.get(target.providerId);
      if (existing) return existing;
      const parsedFleet = parseFleetStrataProviderId(target.providerId);
      const strataRunnerId = target.strataRunnerId ?? parsedFleet?.runnerId;
      const strataInstanceId = target.strataInstanceId ?? parsedFleet?.instanceId ?? 'default';
      if (!strataRunnerId) return undefined;
      const nowIso = new Date().toISOString();
      const runnerLabel = runnerNameMap.get(strataRunnerId) ?? strataRunnerId;
      const synthetic: ProviderAccountDto = {
        id: target.providerId,
        name: `${runnerLabel} (${strataInstanceId})`,
        kind: 'strata',
        costTier: 'local',
        harnessType: 'codex',
        baseUrl: null,
        modelId: target.modelId || 'default',
        commandPrefix: [],
        maxAutopilotContinues: null,
        maxConcurrentTurns: 1,
        contextWindowTokens: null,
        httpTimeoutMs: null,
        thinkingLevel: null,
        fallbackProviderId: null,
        strataRunnerId,
        strataInstanceId,
        companionId: null,
        hasCredentials: false,
        envKeys: [],
        scheduleJson: [],
        quotaConfigJson: {},
        healthState: 'healthy',
        cooldownUntil: null,
        lastError: null,
        enabled: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      providerMap.set(target.providerId, synthetic);
      return synthetic;
    };

    const cellInputs: CreateBenchmarkCellRecordInput[] = [];
    if (mode === 'inference' && inferenceConfig) {
      const ctxLengths =
        inferenceConfig.contextLengths.length > 0 ? inferenceConfig.contextLengths : [0];
      const repeats = Math.max(1, inferenceConfig.repeats ?? 1);
      for (const target of targets) {
        const provider = resolveInferenceTargetProvider(target);
        const parsedFleet = parseFleetStrataProviderId(target.providerId);
        const modelId = target.modelId || provider?.modelId || 'unknown';
        const targetLabel =
          target.label?.trim() ||
          `${provider?.name ?? target.providerId} (${modelId})${target.strataPreset ? ` [${target.strataPreset}]` : ''}`;
        for (const prompt of inferenceConfig.prompts) {
          for (const contextLength of ctxLengths) {
            for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex += 1) {
              cellInputs.push({
                runId,
                targetId: target.id,
                targetLabel,
                providerId: target.providerId,
                modelId,
                strataRunnerId: provider?.strataRunnerId ?? target.strataRunnerId ?? parsedFleet?.runnerId ?? null,
                strataInstanceId: provider?.strataInstanceId ?? target.strataInstanceId ?? parsedFleet?.instanceId ?? null,
                strataPreset: target.strataPreset ?? null,
                promptId: prompt.id,
                promptLabel: prompt.label,
                contextLength,
                repeatIndex,
                status: 'queued',
              });
            }
          }
        }
      }
    } else if (mode === 'agentic' && agenticConfig) {
      const repeats = Math.max(1, agenticConfig.repeats ?? 1);
      for (const target of targets) {
        const provider = providerMap.get(target.providerId);
        const modelId = target.modelId || provider?.modelId || 'unknown';
        const targetLabel =
          target.label?.trim() ||
          `${provider?.name ?? target.providerId} (${modelId})${target.strataPreset ? ` [${target.strataPreset}]` : ''}`;
        for (const prompt of agenticConfig.prompts) {
          for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex += 1) {
            cellInputs.push({
              runId,
              targetId: target.id,
              targetLabel,
              providerId: target.providerId,
              modelId,
              strataRunnerId: provider?.strataRunnerId ?? null,
              strataInstanceId: provider?.strataInstanceId ?? null,
              strataPreset: target.strataPreset ?? null,
              promptId: prompt.id,
              promptLabel: prompt.label,
              contextLength: 0,
              repeatIndex,
              status: 'queued',
            });
          }
        }
      }
    }

    const cells = await this.deps.benchmarkStore.createCells(cellInputs);

    const abortController = new AbortController();
    this.activeAbortControllers.set(runId, abortController);
    this.deps.logger?.info(
      {
        event: 'benchmark_run_start',
        runId,
        mode,
        cellCount: cells.length,
        targetCount: targets.length,
      },
      'benchmark_run_start',
    );
    const runPromise = this.executeRun(run, cells, providerMap, abortController.signal)
      .catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.deps.logger?.error(
          { event: 'benchmark_run_failed', runId, mode, error: message },
          'benchmark_run_failed',
        );
        try {
          const finalCells = await this.deps.benchmarkStore.listCells(runId);
          const summary = computeBenchmarkRunSummary(finalCells);
          const failedRun = await this.deps.benchmarkStore.updateRun(runId, {
            status: 'failed',
            summary,
            finishedAt: new Date().toISOString(),
          });
          if (failedRun) {
            this.deps.benchmarkEventBus.publish(runId, {
              type: 'run_completed',
              run: failedRun,
            });
          }
        } catch {
          // Best-effort failure persistence
        }
      })
      .finally(() => {
        this.activeAbortControllers.delete(runId);
        this.activeRunPromises.delete(runId);
      });
    this.activeRunPromises.set(runId, runPromise);

    return { run, cells };
  }

  async cancelRun(runId: string): Promise<BenchmarkRunDto | null> {
    const controller = this.activeAbortControllers.get(runId);
    if (controller) {
      controller.abort();
    }

    const run = await this.deps.benchmarkStore.getRunById(runId);
    if (!run) return null;

    if (run.status === 'queued' || run.status === 'running') {
      const cells = await this.deps.benchmarkStore.listCells(runId);
      for (const cell of cells) {
        if (cell.status === 'queued' || cell.status === 'preparing') {
          const updated = await this.deps.benchmarkStore.updateCell(cell.id, {
            status: 'cancelled',
            finishedAt: new Date().toISOString(),
          });
          if (updated) {
            this.deps.benchmarkEventBus.publish(runId, {
              type: 'cell_updated',
              cell: updated,
            });
          }
        }
      }

      const refreshedCells = await this.deps.benchmarkStore.listCells(runId);
      const summary = computeBenchmarkRunSummary(
        refreshedCells,
        run.summary?.comparativeRankings ?? [],
      );
      const updatedRun = await this.deps.benchmarkStore.updateRun(runId, {
        status: 'cancelled',
        summary,
        finishedAt: new Date().toISOString(),
      });
      if (updatedRun) {
        this.deps.benchmarkEventBus.publish(runId, {
          type: 'run_completed',
          run: updatedRun,
        });
      }
      return updatedRun;
    }

    return run;
  }

  async captureRunArtifacts(
    runId: string,
    cellIds?: string[],
  ): Promise<{ run: BenchmarkRunDto; cells: BenchmarkCellDto[] }> {
    const run = await this.deps.benchmarkStore.getRunById(runId);
    if (!run) {
      throw new Error(`Benchmark run "${runId}" not found`);
    }
    const allCells = await this.deps.benchmarkStore.listCells(runId);
    const targetSet = cellIds ? new Set(cellIds) : null;
    const promptMap = new Map<string, InferencePrompt | AgenticPrompt>();
    for (const p of run.configSnapshot.inferenceConfig?.prompts ?? []) {
      promptMap.set(p.id, p);
    }
    for (const p of run.configSnapshot.agenticConfig?.prompts ?? []) {
      promptMap.set(p.id, p);
    }

    for (const cell of allCells) {
      if (cell.status !== 'completed') continue;
      if (targetSet && !targetSet.has(cell.id)) continue;

      const prompt = promptMap.get(cell.promptId);

      // Recovery path: agentic cells that finished without a stored HTML
      // artifact (e.g. captured before scratch-workspace path resolution was
      // fixed) can still be re-extracted from the session's workspace on disk.
      let worktreePath: string | null | undefined;
      let runnerId: string | undefined;
      if (run.mode === 'agentic' && cell.sessionId && !cell.artifact?.htmlContent) {
        const session = await this.deps.sessionStore.getById(cell.sessionId);
        worktreePath =
          session?.worktreePath ??
          (run.configSnapshot.agenticConfig?.repoId
            ? `/workspaces/sessions/${cell.sessionId}`
            : `/scratch/${cell.sessionId}`);
        runnerId = this.deps.runnerHub.getLastRunnerForSession?.(cell.sessionId);
      }

      const artifact = await captureAndStoreCellArtifact({
        runId,
        cellId: cell.id,
        outputText: cell.outputText ?? '',
        existingHtmlContent: cell.artifact?.htmlContent ?? null,
        existingKind: cell.artifact?.kind,
        existingFilePath: cell.artifact?.filePath ?? null,
        artifactKind: prompt?.artifactKind,
        captureProbe: prompt?.captureProbe,
        worktreePath,
        runnerId,
        runnerHub: this.deps.runnerHub,
        attachmentStorage: this.deps.attachmentStorage,
        onCapturing: async () => {
          const capturingCell = await this.deps.benchmarkStore.updateCell(cell.id, {
            status: 'capturing',
          });
          if (capturingCell) {
            this.deps.benchmarkEventBus.publish(runId, { type: 'cell_updated', cell: capturingCell });
          }
        },
      });

      const updatedCell = await this.deps.benchmarkStore.updateCell(cell.id, {
        status: 'completed',
        ...(artifact ? { artifact } : {}),
      });
      if (updatedCell) {
        this.deps.benchmarkEventBus.publish(runId, { type: 'cell_updated', cell: updatedCell });
      }
    }

    const refreshedCells = await this.deps.benchmarkStore.listCells(runId);
    const summary = computeBenchmarkRunSummary(
      refreshedCells,
      run.summary?.comparativeRankings ?? [],
    );
    const updatedRun = (await this.deps.benchmarkStore.updateRun(runId, { summary })) ?? run;
    this.deps.benchmarkEventBus.publish(runId, { type: 'run_updated', run: updatedRun });
    return { run: updatedRun, cells: refreshedCells };
  }

  async judgeRun(
    runId: string,
    options: { judgeConfig?: JudgeConfig; cellIds?: string[] } = {},
  ): Promise<{ run: BenchmarkRunDto; cells: BenchmarkCellDto[] }> {
    const run = await this.deps.benchmarkStore.getRunById(runId);
    if (!run) {
      throw new Error(`Benchmark run "${runId}" not found`);
    }
    const judgeConfig = options.judgeConfig ?? run.configSnapshot.judgeConfig;
    if (!judgeConfig || !judgeConfig.providerId) {
      throw new Error('Judge provider is not configured');
    }

    const judgeProvider = await this.deps.providerStore.getById(judgeConfig.providerId);
    if (!judgeProvider) {
      throw new Error(`Judge provider "${judgeConfig.providerId}" not found`);
    }

    const allCells = await this.deps.benchmarkStore.listCells(runId);
    const targetSet = options.cellIds ? new Set(options.cellIds) : null;
    const promptMap = new Map<string, InferencePrompt | AgenticPrompt>();
    for (const p of run.configSnapshot.inferenceConfig?.prompts ?? []) {
      promptMap.set(p.id, p);
    }
    for (const p of run.configSnapshot.agenticConfig?.prompts ?? []) {
      promptMap.set(p.id, p);
    }

    for (const cell of allCells) {
      if (cell.status !== 'completed') continue;
      if (targetSet && !targetSet.has(cell.id)) continue;

      const judgingCell = await this.deps.benchmarkStore.updateCell(cell.id, {
        status: 'judging',
      });
      if (judgingCell) {
        this.deps.benchmarkEventBus.publish(runId, { type: 'cell_updated', cell: judgingCell });
      }

      const prompt = promptMap.get(cell.promptId);
      const result = await evaluateCellWithJudge({
        cell,
        promptContent: prompt?.content ?? cell.promptLabel,
        criteria: prompt?.rubricCriteria,
        judgeConfig,
        judgeProvider,
        providerStore: this.deps.providerStore,
        companionStore: this.deps.companionStore,
        runnerHub: this.deps.runnerHub,
        attachmentStorage: this.deps.attachmentStorage,
      });

      const doneCell = await this.deps.benchmarkStore.updateCell(cell.id, {
        status: 'completed',
        judgeResult: result,
      });
      if (doneCell) {
        this.deps.benchmarkEventBus.publish(runId, { type: 'cell_updated', cell: doneCell });
      }
    }

    const refreshedCells = await this.deps.benchmarkStore.listCells(runId);
    const existingRankings = new Map(
      (run.summary?.comparativeRankings ?? []).map((r) => [r.promptId, r]),
    );

    if (judgeConfig.runComparativeRanking !== false) {
      const completedByPrompt = new Map<string, BenchmarkCellDto[]>();
      for (const c of refreshedCells) {
        if (c.status !== 'completed') continue;
        const list = completedByPrompt.get(c.promptId) ?? [];
        list.push(c);
        completedByPrompt.set(c.promptId, list);
      }

      for (const [promptId, groupCells] of completedByPrompt) {
        if (groupCells.length < 2) continue;
        const prompt = promptMap.get(promptId);
        const ranking = await evaluateComparativeRanking({
          promptId,
          promptLabel: groupCells[0]!.promptLabel,
          promptContent: prompt?.content ?? groupCells[0]!.promptLabel,
          cells: groupCells,
          judgeConfig,
          judgeProvider,
          providerStore: this.deps.providerStore,
          companionStore: this.deps.companionStore,
          runnerHub: this.deps.runnerHub,
          attachmentStorage: this.deps.attachmentStorage,
        });
        existingRankings.set(promptId, ranking);
      }
    }

    const summary = computeBenchmarkRunSummary(refreshedCells, Array.from(existingRankings.values()));
    const updatedRun = (await this.deps.benchmarkStore.updateRun(runId, { summary })) ?? run;
    this.deps.benchmarkEventBus.publish(runId, { type: 'run_updated', run: updatedRun });
    return { run: updatedRun, cells: refreshedCells };
  }

  async waitForRun(runId: string): Promise<void> {
    const p = this.activeRunPromises.get(runId);
    if (p) await p;
  }

  private async executeRun(
    initialRun: BenchmarkRunDto,
    cells: BenchmarkCellDto[],
    providerMap: Map<string, ProviderAccountDto>,
    signal: AbortSignal,
  ): Promise<void> {
    const runId = initialRun.id;
    const runningRun = await this.deps.benchmarkStore.updateRun(runId, {
      status: 'running',
      startedAt: new Date().toISOString(),
    });
    if (runningRun) {
      this.deps.benchmarkEventBus.publish(runId, { type: 'run_updated', run: runningRun });
    }

    // Separate cells into Strata serial lanes vs parallel non-Strata cells
    const strataLanes = new Map<string, BenchmarkCellDto[]>();
    const parallelCells: BenchmarkCellDto[] = [];

    for (const cell of cells) {
      const provider = providerMap.get(cell.providerId);
      if (provider?.kind === 'strata') {
        const runnerId =
          cell.strataRunnerId ??
          provider.strataRunnerId ??
          this.deps.runnerHub.findStrataRunnerForBaseUrl?.(provider.baseUrl)?.runnerId ??
          provider.id;
        const instanceId = cell.strataInstanceId ?? provider.strataInstanceId ?? 'default';
        const laneKey = `${runnerId}::${instanceId}`;
        const lane = strataLanes.get(laneKey) ?? [];
        lane.push(cell);
        strataLanes.set(laneKey, lane);
      } else {
        parallelCells.push(cell);
      }
    }

    const lanePromises: Promise<void>[] = [];

    // Execute each Strata lane serially, grouped by preset to minimize restarts
    for (const [, laneCells] of strataLanes) {
      lanePromises.push(this.executeStrataLane(initialRun, laneCells, providerMap, signal));
    }

    // Execute non-Strata cells in parallel using bounded worker pool
    if (parallelCells.length > 0) {
      lanePromises.push(this.executeParallelPool(initialRun, parallelCells, providerMap, signal));
    }

    await Promise.allSettled(lanePromises);

    // Optional automatic LLM-as-a-Judge pass if enabled
    const judgeConfig = initialRun.configSnapshot.judgeConfig;
    if (!signal.aborted && judgeConfig?.enabled && judgeConfig.providerId) {
      try {
        await this.judgeRun(runId, { judgeConfig });
      } catch {
        // Judge errors do not fail the run
      }
    }

    const latestRun = await this.deps.benchmarkStore.getRunById(runId);
    const finalCells = await this.deps.benchmarkStore.listCells(runId);
    const summary = computeBenchmarkRunSummary(
      finalCells,
      latestRun?.summary?.comparativeRankings ?? [],
    );
    const allFailedOrCancelled =
      finalCells.length > 0 && finalCells.every((c) => c.status === 'failed' || c.status === 'cancelled');
    const finalStatus = signal.aborted
      ? 'cancelled'
      : allFailedOrCancelled && summary.failedCells > 0
        ? 'failed'
        : 'completed';

    const finishedRun = await this.deps.benchmarkStore.updateRun(runId, {
      status: finalStatus,
      summary,
      finishedAt: new Date().toISOString(),
    });
    if (finishedRun) {
      this.deps.logger?.info(
        {
          event: 'benchmark_run_complete',
          runId,
          mode: initialRun.mode,
          status: finalStatus,
          completedCells: summary.completedCells,
          failedCells: summary.failedCells,
          cancelledCells: summary.cancelledCells,
        },
        'benchmark_run_complete',
      );
      this.deps.benchmarkEventBus.publish(runId, {
        type: 'run_completed',
        run: finishedRun,
      });
    }
  }

  private async executeStrataLane(
    run: BenchmarkRunDto,
    laneCells: BenchmarkCellDto[],
    providerMap: Map<string, ProviderAccountDto>,
    signal: AbortSignal,
  ): Promise<void> {
    // Group by strataPreset so we switch presets at most once per preset group
    const sorted = [...laneCells].sort((a, b) =>
      (a.strataPreset ?? '').localeCompare(b.strataPreset ?? ''),
    );
    let activePreset: string | null = null;
    const warmedKeys = new Set<string>();

    for (const cell of sorted) {
      if (signal.aborted) {
        await this.markCellCancelled(run.id, cell.id);
        continue;
      }

      const provider = providerMap.get(cell.providerId);
      if (
        provider?.kind === 'strata' &&
        cell.strataPreset &&
        cell.strataPreset !== activePreset &&
        this.deps.runnerHub.controlStrata
      ) {
        const runnerId =
          cell.strataRunnerId ??
          provider.strataRunnerId ??
          this.deps.runnerHub.findStrataRunnerForBaseUrl?.(provider.baseUrl)?.runnerId;
        const instanceId = cell.strataInstanceId ?? provider.strataInstanceId ?? 'default';

        if (runnerId) {
          const prepCell = await this.deps.benchmarkStore.updateCell(cell.id, {
            status: 'preparing',
            startedAt: new Date().toISOString(),
          });
          if (prepCell) {
            this.deps.benchmarkEventBus.publish(run.id, { type: 'cell_updated', cell: prepCell });
          }

          try {
            this.deps.logger?.info(
              {
                event: 'benchmark_strata_switch',
                runId: run.id,
                cellId: cell.id,
                runnerId,
                instanceId,
                preset: cell.strataPreset,
              },
              'benchmark_strata_switch',
            );
            await this.deps.runnerHub.controlStrata({
              runnerId,
              instanceId,
              action: 'restart',
              preset: cell.strataPreset,
              reason: 'manual',
            });
            activePreset = cell.strataPreset;
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            this.deps.logger?.error(
              {
                event: 'benchmark_cell_failed',
                runId: run.id,
                cellId: cell.id,
                providerId: cell.providerId,
                modelId: cell.modelId,
                error: errMsg,
              },
              'benchmark_cell_failed',
            );
            const failed = await this.deps.benchmarkStore.updateCell(cell.id, {
              status: 'failed',
              error: `Failed to switch Strata preset "${cell.strataPreset}": ${errMsg}`,
              finishedAt: new Date().toISOString(),
            });
            if (failed) {
              this.deps.benchmarkEventBus.publish(run.id, { type: 'cell_updated', cell: failed });
            }
            continue;
          }
        }
      }

      // Optional inference warmup
      const infCfg = run.configSnapshot.inferenceConfig;
      if (
        run.mode === 'inference' &&
        infCfg?.warmup &&
        provider &&
        !warmedKeys.has(`${cell.targetId}::${cell.contextLength}`)
      ) {
        warmedKeys.add(`${cell.targetId}::${cell.contextLength}`);
        const prompt = infCfg.prompts.find((p) => p.id === cell.promptId);
        if (prompt) {
          try {
            await executeInferenceCell({
              cell,
              provider,
              providerStore: this.deps.providerStore,
              runnerHub: this.deps.runnerHub,
              strataTelemetryStore: this.deps.strataTelemetryStore,
              prompt,
              config: { ...infCfg, maxOutputTokens: Math.min(32, infCfg.maxOutputTokens) },
              signal,
            });
          } catch {
            // Warmup failure does not abort the timed cell
          }
        }
      }

      await this.executeSingleCell(run, cell, providerMap, signal);
    }
  }

  private async executeParallelPool(
    run: BenchmarkRunDto,
    cells: BenchmarkCellDto[],
    providerMap: Map<string, ProviderAccountDto>,
    signal: AbortSignal,
  ): Promise<void> {
    let nextIdx = 0;
    const workerCount = Math.min(this.maxParallelWorkers, cells.length);

    const runWorker = async () => {
      while (true) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= cells.length) return;
        const cell = cells[idx]!;
        if (signal.aborted) {
          await this.markCellCancelled(run.id, cell.id);
          continue;
        }
        await this.executeSingleCell(run, cell, providerMap, signal);
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  private async markCellCancelled(runId: string, cellId: string): Promise<void> {
    const updated = await this.deps.benchmarkStore.updateCell(cellId, {
      status: 'cancelled',
      finishedAt: new Date().toISOString(),
    });
    if (updated) {
      this.deps.benchmarkEventBus.publish(runId, { type: 'cell_updated', cell: updated });
    }
  }

  private async executeSingleCell(
    run: BenchmarkRunDto,
    cell: BenchmarkCellDto,
    providerMap: Map<string, ProviderAccountDto>,
    signal: AbortSignal,
  ): Promise<void> {
    const target = run.configSnapshot.targets.find((t) => t.id === cell.targetId);
    let provider = providerMap.get(cell.providerId);
    if (!provider && run.mode === 'inference') {
      const parsedFleet = parseFleetStrataProviderId(cell.providerId);
      const strataRunnerId =
        cell.strataRunnerId ?? target?.strataRunnerId ?? parsedFleet?.runnerId ?? null;
      const strataInstanceId =
        cell.strataInstanceId ?? target?.strataInstanceId ?? parsedFleet?.instanceId ?? 'default';
      if (strataRunnerId) {
        const nowIso = new Date().toISOString();
        provider = {
          id: cell.providerId,
          name: cell.targetLabel || `${strataRunnerId} (${strataInstanceId})`,
          kind: 'strata',
          costTier: 'local',
          harnessType: 'codex',
          baseUrl: null,
          modelId: cell.modelId || target?.modelId || 'default',
          commandPrefix: [],
          maxAutopilotContinues: null,
          maxConcurrentTurns: 1,
          contextWindowTokens: null,
          httpTimeoutMs: null,
          thinkingLevel: null,
          fallbackProviderId: null,
          strataRunnerId,
          strataInstanceId,
          companionId: null,
          hasCredentials: false,
          envKeys: [],
          scheduleJson: [],
          quotaConfigJson: {},
          healthState: 'healthy',
          cooldownUntil: null,
          lastError: null,
          enabled: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        providerMap.set(cell.providerId, provider);
      }
    }
    if (!provider) {
      const failed = await this.deps.benchmarkStore.updateCell(cell.id, {
        status: 'failed',
        error: `Provider "${cell.providerId}" not found`,
        finishedAt: new Date().toISOString(),
      });
      if (failed) {
        this.deps.benchmarkEventBus.publish(run.id, { type: 'cell_updated', cell: failed });
      }
      return;
    }
    // Benchmark-level provider slots are only acquired for inference cells:
    // those execute directly against the runner hub (bypassing the session
    // orchestrator), so this grant is their only per-provider concurrency cap.
    // Agentic cells run their turns through SessionOrchestrator, which acquires
    // its own per-turn provider slot and queues FIFO when the provider is at
    // capacity. Taking a second, benchmark-level grant on the same provider
    // would double-count its capacity and deadlock the cell: the cell holds
    // the last free slots while its own pinned turn waits forever for one.
    let grant = null;
    if (this.deps.concurrencyLimiter && run.mode === 'inference') {
      grant =
        this.deps.concurrencyLimiter.tryAcquire(
          provider.id,
          provider.maxConcurrentTurns,
          cell.id,
        ) ??
        (await this.deps.concurrencyLimiter
          .waitForSlot([provider.id], {
            turnId: cell.id,
            sessionId: cell.id,
            getMax: () => provider.maxConcurrentTurns,
            abortSignal: signal,
          })
          .catch(() => null));
    }

    if (signal.aborted) {
      grant?.release();
      await this.markCellCancelled(run.id, cell.id);
      return;
    }

    const runningCell = await this.deps.benchmarkStore.updateCell(cell.id, {
      status: 'running',
      startedAt: cell.startedAt ?? new Date().toISOString(),
    });
    if (runningCell) {
      this.deps.logger?.info(
        {
          event: 'benchmark_cell_start',
          runId: run.id,
          cellId: cell.id,
          mode: run.mode,
          providerId: cell.providerId,
          modelId: cell.modelId,
          contextLength: cell.contextLength,
        },
        'benchmark_cell_start',
      );
      this.deps.benchmarkEventBus.publish(run.id, { type: 'cell_updated', cell: runningCell });
    }

    try {
      if (run.mode === 'inference') {
        const infCfg = run.configSnapshot.inferenceConfig!;
        const prompt = infCfg.prompts.find((p) => p.id === cell.promptId);
        if (!prompt) {
          throw new Error(`Prompt "${cell.promptId}" not found in run snapshot`);
        }
        const res = await executeInferenceCell({
          cell,
          provider,
          providerStore: this.deps.providerStore,
          runnerHub: this.deps.runnerHub,
          strataTelemetryStore: this.deps.strataTelemetryStore,
          prompt,
          config: infCfg,
          systemPromptOverride: target?.systemPromptOverride,
          signal,
          onProgress: (update) => {
            this.deps.benchmarkEventBus.publish(run.id, {
              type: 'cell_progress',
              runId: run.id,
              cellId: cell.id,
              phase: 'streaming',
              ...(update.delta !== undefined ? { delta: update.delta } : {}),
              ...(update.tokensSoFar !== undefined ? { tokensSoFar: update.tokensSoFar } : {}),
            });
          },
        });

        const artifact = await captureAndStoreCellArtifact({
          runId: run.id,
          cellId: cell.id,
          outputText: res.outputText,
          artifactKind: prompt.artifactKind,
          captureProbe: prompt.captureProbe,
          runnerHub: this.deps.runnerHub,
          attachmentStorage: this.deps.attachmentStorage,
          onCapturing: async () => {
            const capturing = await this.deps.benchmarkStore.updateCell(cell.id, {
              status: 'capturing',
            });
            if (capturing) {
              this.deps.benchmarkEventBus.publish(run.id, {
                type: 'cell_updated',
                cell: capturing,
              });
            }
          },
        });

        const done = await this.deps.benchmarkStore.updateCell(cell.id, {
          status: 'completed',
          outputText: res.outputText,
          metrics: res.metrics,
          ...(artifact ? { artifact } : {}),
          finishedAt: new Date().toISOString(),
        });
        if (done) {
          this.deps.logger?.info(
            {
              event: 'benchmark_cell_complete',
              runId: run.id,
              cellId: cell.id,
              mode: run.mode,
              providerId: cell.providerId,
              modelId: cell.modelId,
              durationMs: res.metrics.totalDurationMs,
            },
            'benchmark_cell_complete',
          );
          this.deps.benchmarkEventBus.publish(run.id, { type: 'cell_updated', cell: done });
        }
      } else {
        const agCfg = run.configSnapshot.agenticConfig!;
        const prompt = agCfg.prompts.find((p) => p.id === cell.promptId);
        if (!prompt) {
          throw new Error(`Prompt "${cell.promptId}" not found in run snapshot`);
        }
        const res = await executeAgenticCell({
          cell,
          provider,
          prompt,
          config: agCfg,
          sessionOrchestrator: this.deps.sessionOrchestrator,
          sessionStore: this.deps.sessionStore,
          usageStore: this.deps.usageStore,
          runnerHub: this.deps.runnerHub,
          attachmentStorage: this.deps.attachmentStorage,
          signal,
          onSessionCreated: async (sessionId) => {
            const updated = await this.deps.benchmarkStore.updateCell(cell.id, { sessionId });
            if (updated) {
              this.deps.benchmarkEventBus.publish(run.id, { type: 'cell_updated', cell: updated });
            }
          },
          onVerifying: async () => {
            const verifying = await this.deps.benchmarkStore.updateCell(cell.id, {
              status: 'verifying',
            });
            if (verifying) {
              this.deps.benchmarkEventBus.publish(run.id, {
                type: 'cell_updated',
                cell: verifying,
              });
            }
          },
          onCapturing: async () => {
            const capturing = await this.deps.benchmarkStore.updateCell(cell.id, {
              status: 'capturing',
            });
            if (capturing) {
              this.deps.benchmarkEventBus.publish(run.id, {
                type: 'cell_updated',
                cell: capturing,
              });
            }
          },
        });

        const done = await this.deps.benchmarkStore.updateCell(cell.id, {
          status: 'completed',
          sessionId: res.sessionId,
          outputText: res.outputText,
          diffSummary: res.diffSummary,
          verifyOutput: res.verifyOutput,
          ...(res.artifact ? { artifact: res.artifact } : {}),
          metrics: res.metrics,
          finishedAt: new Date().toISOString(),
        });
        if (done) {
          this.deps.logger?.info(
            {
              event: 'benchmark_cell_complete',
              runId: run.id,
              cellId: cell.id,
              mode: run.mode,
              providerId: cell.providerId,
              modelId: cell.modelId,
              sessionId: res.sessionId,
              durationMs: res.metrics.totalDurationMs,
            },
            'benchmark_cell_complete',
          );
          this.deps.benchmarkEventBus.publish(run.id, { type: 'cell_updated', cell: done });
        }
      }
    } catch (err) {
      const isCancelled = signal.aborted;
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!isCancelled) {
        this.deps.logger?.error(
          {
            event: 'benchmark_cell_failed',
            runId: run.id,
            cellId: cell.id,
            mode: run.mode,
            providerId: cell.providerId,
            modelId: cell.modelId,
            error: errMsg,
          },
          'benchmark_cell_failed',
        );
      }
      const failed = await this.deps.benchmarkStore.updateCell(cell.id, {
        status: isCancelled ? 'cancelled' : 'failed',
        error: isCancelled ? null : errMsg,
        finishedAt: new Date().toISOString(),
      });
      if (failed) {
        this.deps.benchmarkEventBus.publish(run.id, { type: 'cell_updated', cell: failed });
      }
    } finally {
      grant?.release();
    }
  }
}
