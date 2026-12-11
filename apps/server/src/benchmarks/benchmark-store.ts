import { randomUUID } from 'node:crypto';
import type {
  AgenticConfig,
  BenchmarkCellArtifact,
  BenchmarkCellDto,
  BenchmarkCellStatus,
  BenchmarkConfigSnapshot,
  BenchmarkDiffSummary,
  BenchmarkHumanReview,
  BenchmarkJudgeResult,
  BenchmarkMetrics,
  BenchmarkMode,
  BenchmarkRunDto,
  BenchmarkRunStatus,
  BenchmarkRunSummary,
  BenchmarkSuiteDto,
  BenchmarkTarget,
  BenchmarkVerifyOutput,
  CreateBenchmarkSuiteInput,
  InferenceConfig,
  UpdateBenchmarkSuiteInput,
} from '@agentmesh/shared';
import { and, asc, desc, eq } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import {
  benchmarkCells,
  benchmarkRuns,
  benchmarkSuites,
  type BenchmarkCellRow,
  type BenchmarkRunRow,
  type BenchmarkSuiteRow,
} from '../db/schema.js';
import { stripNullBytes } from '../sessions/session-store.js';

export interface CreateBenchmarkRunRecordInput {
  id?: string;
  suiteId?: string | null;
  name: string;
  mode: BenchmarkMode;
  status?: BenchmarkRunStatus;
  configSnapshot: BenchmarkConfigSnapshot;
}

export interface UpdateBenchmarkRunRecordInput {
  status?: BenchmarkRunStatus;
  summary?: BenchmarkRunSummary | null;
  winnerCellId?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export interface CreateBenchmarkCellRecordInput {
  id?: string;
  runId: string;
  targetId: string;
  targetLabel: string;
  providerId: string;
  modelId: string;
  strataRunnerId?: string | null;
  strataInstanceId?: string | null;
  strataPreset?: string | null;
  promptId: string;
  promptLabel: string;
  contextLength?: number;
  repeatIndex?: number;
  status?: BenchmarkCellStatus;
}

export interface UpdateBenchmarkCellRecordInput {
  status?: BenchmarkCellStatus;
  sessionId?: string | null;
  outputText?: string | null;
  diffSummary?: BenchmarkDiffSummary | null;
  verifyOutput?: BenchmarkVerifyOutput | null;
  metrics?: BenchmarkMetrics | null;
  artifact?: BenchmarkCellArtifact | null;
  judgeResult?: BenchmarkJudgeResult | null;
  humanReview?: BenchmarkHumanReview | null;
  error?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export interface ListBenchmarkRunsFilter {
  suiteId?: string;
  mode?: BenchmarkMode;
  status?: BenchmarkRunStatus;
}

export interface BenchmarkStore {
  listSuites(): Promise<BenchmarkSuiteDto[]>;
  getSuiteById(id: string): Promise<BenchmarkSuiteDto | null>;
  createSuite(input: CreateBenchmarkSuiteInput): Promise<BenchmarkSuiteDto>;
  updateSuite(id: string, input: UpdateBenchmarkSuiteInput): Promise<BenchmarkSuiteDto | null>;
  deleteSuite(id: string): Promise<boolean>;

  listRuns(filter?: ListBenchmarkRunsFilter): Promise<BenchmarkRunDto[]>;
  getRunById(id: string): Promise<BenchmarkRunDto | null>;
  createRun(input: CreateBenchmarkRunRecordInput): Promise<BenchmarkRunDto>;
  updateRun(id: string, input: UpdateBenchmarkRunRecordInput): Promise<BenchmarkRunDto | null>;
  deleteRun(id: string): Promise<boolean>;

  listCells(runId: string): Promise<BenchmarkCellDto[]>;
  getCellById(cellId: string): Promise<BenchmarkCellDto | null>;
  createCells(inputs: CreateBenchmarkCellRecordInput[]): Promise<BenchmarkCellDto[]>;
  updateCell(cellId: string, input: UpdateBenchmarkCellRecordInput): Promise<BenchmarkCellDto | null>;
  setRunWinnerCell(runId: string, cellId: string | null): Promise<BenchmarkRunDto | null>;
}

function suiteRowToDto(row: BenchmarkSuiteRow): BenchmarkSuiteDto {
  return {
    id: row.id,
    name: row.name,
    description: row.description ?? '',
    mode: row.mode,
    targets: row.targetsJson ?? [],
    config: row.configJson,
    judgeConfig: row.judgeConfigJson ?? null,
    tags: row.tags ?? [],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function runRowToDto(row: BenchmarkRunRow): BenchmarkRunDto {
  return {
    id: row.id,
    suiteId: row.suiteId ?? null,
    name: row.name,
    mode: row.mode,
    status: row.status,
    configSnapshot: row.configSnapshotJson,
    summary: row.summaryJson ?? null,
    winnerCellId: row.winnerCellId ?? null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function cellRowToDto(row: BenchmarkCellRow): BenchmarkCellDto {
  return {
    id: row.id,
    runId: row.runId,
    targetId: row.targetId,
    targetLabel: row.targetLabel,
    providerId: row.providerId,
    modelId: row.modelId,
    strataRunnerId: row.strataRunnerId ?? null,
    strataInstanceId: row.strataInstanceId ?? null,
    strataPreset: row.strataPreset ?? null,
    promptId: row.promptId,
    promptLabel: row.promptLabel,
    contextLength: row.contextLength,
    repeatIndex: row.repeatIndex,
    status: row.status,
    sessionId: row.sessionId ?? null,
    outputText: row.outputText ?? null,
    diffSummary: row.diffSummaryJson ?? null,
    verifyOutput: row.verifyOutputJson ?? null,
    metrics: row.metricsJson ?? null,
    artifact: row.artifactJson ?? null,
    judgeResult: row.judgeResultJson ?? null,
    humanReview: row.humanReviewJson ?? null,
    error: row.error ?? null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export class DrizzleBenchmarkStore implements BenchmarkStore {
  constructor(private readonly db: Database) {}

  async listSuites(): Promise<BenchmarkSuiteDto[]> {
    const rows = await this.db
      .select()
      .from(benchmarkSuites)
      .orderBy(desc(benchmarkSuites.updatedAt));
    return rows.map(suiteRowToDto);
  }

  async getSuiteById(id: string): Promise<BenchmarkSuiteDto | null> {
    const rows = await this.db
      .select()
      .from(benchmarkSuites)
      .where(eq(benchmarkSuites.id, id))
      .limit(1);
    return rows[0] ? suiteRowToDto(rows[0]) : null;
  }

  async createSuite(input: CreateBenchmarkSuiteInput): Promise<BenchmarkSuiteDto> {
    const now = new Date();
    const inserted = await this.db
      .insert(benchmarkSuites)
      .values({
        id: randomUUID(),
        name: stripNullBytes(input.name),
        description: stripNullBytes(input.description ?? ''),
        mode: input.mode,
        targetsJson: stripNullBytes(input.targets as BenchmarkTarget[]),
        configJson: stripNullBytes(input.config as InferenceConfig | AgenticConfig),
        judgeConfigJson: input.judgeConfig ? stripNullBytes(input.judgeConfig) : null,
        tags: stripNullBytes(input.tags ?? []),
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    const row = inserted[0];
    if (!row) throw new Error('Failed to create benchmark suite');
    return suiteRowToDto(row);
  }

  async updateSuite(
    id: string,
    input: UpdateBenchmarkSuiteInput,
  ): Promise<BenchmarkSuiteDto | null> {
    const patch: Partial<typeof benchmarkSuites.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (input.name !== undefined) patch.name = stripNullBytes(input.name);
    if (input.description !== undefined) patch.description = stripNullBytes(input.description);
    if (input.mode !== undefined) patch.mode = input.mode;
    if (input.targets !== undefined) patch.targetsJson = stripNullBytes(input.targets);
    if (input.config !== undefined) patch.configJson = stripNullBytes(input.config);
    if (input.judgeConfig !== undefined) {
      patch.judgeConfigJson = input.judgeConfig ? stripNullBytes(input.judgeConfig) : null;
    }
    if (input.tags !== undefined) patch.tags = stripNullBytes(input.tags);

    const updated = await this.db
      .update(benchmarkSuites)
      .set(patch)
      .where(eq(benchmarkSuites.id, id))
      .returning();
    return updated[0] ? suiteRowToDto(updated[0]) : null;
  }

  async deleteSuite(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(benchmarkSuites)
      .where(eq(benchmarkSuites.id, id))
      .returning({ id: benchmarkSuites.id });
    return deleted.length > 0;
  }

  async listRuns(filter: ListBenchmarkRunsFilter = {}): Promise<BenchmarkRunDto[]> {
    const conditions = [];
    if (filter.suiteId) conditions.push(eq(benchmarkRuns.suiteId, filter.suiteId));
    if (filter.mode) conditions.push(eq(benchmarkRuns.mode, filter.mode));
    if (filter.status) conditions.push(eq(benchmarkRuns.status, filter.status));

    const rows =
      conditions.length > 0
        ? await this.db
            .select()
            .from(benchmarkRuns)
            .where(and(...conditions))
            .orderBy(desc(benchmarkRuns.createdAt))
        : await this.db.select().from(benchmarkRuns).orderBy(desc(benchmarkRuns.createdAt));

    return rows.map(runRowToDto);
  }

  async getRunById(id: string): Promise<BenchmarkRunDto | null> {
    const rows = await this.db
      .select()
      .from(benchmarkRuns)
      .where(eq(benchmarkRuns.id, id))
      .limit(1);
    return rows[0] ? runRowToDto(rows[0]) : null;
  }

  async createRun(input: CreateBenchmarkRunRecordInput): Promise<BenchmarkRunDto> {
    const now = new Date();
    const inserted = await this.db
      .insert(benchmarkRuns)
      .values({
        id: input.id ?? randomUUID(),
        suiteId: input.suiteId ?? null,
        name: stripNullBytes(input.name),
        mode: input.mode,
        status: input.status ?? 'queued',
        configSnapshotJson: stripNullBytes(input.configSnapshot),
        summaryJson: null,
        winnerCellId: null,
        startedAt: null,
        finishedAt: null,
        createdAt: now,
      })
      .returning();
    const row = inserted[0];
    if (!row) throw new Error('Failed to create benchmark run');
    return runRowToDto(row);
  }

  async updateRun(
    id: string,
    input: UpdateBenchmarkRunRecordInput,
  ): Promise<BenchmarkRunDto | null> {
    const patch: Partial<typeof benchmarkRuns.$inferInsert> = {};
    if (input.status !== undefined) patch.status = input.status;
    if (input.summary !== undefined) {
      patch.summaryJson = input.summary ? stripNullBytes(input.summary) : null;
    }
    if (input.winnerCellId !== undefined) patch.winnerCellId = input.winnerCellId;
    if (input.startedAt !== undefined) {
      patch.startedAt = input.startedAt ? new Date(input.startedAt) : null;
    }
    if (input.finishedAt !== undefined) {
      patch.finishedAt = input.finishedAt ? new Date(input.finishedAt) : null;
    }
    if (Object.keys(patch).length === 0) {
      return this.getRunById(id);
    }

    const updated = await this.db
      .update(benchmarkRuns)
      .set(patch)
      .where(eq(benchmarkRuns.id, id))
      .returning();
    return updated[0] ? runRowToDto(updated[0]) : null;
  }

  async deleteRun(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(benchmarkRuns)
      .where(eq(benchmarkRuns.id, id))
      .returning({ id: benchmarkRuns.id });
    return deleted.length > 0;
  }

  async listCells(runId: string): Promise<BenchmarkCellDto[]> {
    const rows = await this.db
      .select()
      .from(benchmarkCells)
      .where(eq(benchmarkCells.runId, runId))
      .orderBy(asc(benchmarkCells.createdAt), asc(benchmarkCells.repeatIndex));
    return rows.map(cellRowToDto);
  }

  async getCellById(cellId: string): Promise<BenchmarkCellDto | null> {
    const rows = await this.db
      .select()
      .from(benchmarkCells)
      .where(eq(benchmarkCells.id, cellId))
      .limit(1);
    return rows[0] ? cellRowToDto(rows[0]) : null;
  }

  async createCells(inputs: CreateBenchmarkCellRecordInput[]): Promise<BenchmarkCellDto[]> {
    if (inputs.length === 0) return [];
    const baseTime = Date.now();
    const values = inputs.map((input, idx) => ({
      id: input.id ?? randomUUID(),
      runId: input.runId,
      targetId: input.targetId,
      targetLabel: stripNullBytes(input.targetLabel),
      providerId: input.providerId,
      modelId: stripNullBytes(input.modelId),
      strataRunnerId: input.strataRunnerId ?? null,
      strataInstanceId: input.strataInstanceId ?? null,
      strataPreset: input.strataPreset ?? null,
      promptId: input.promptId,
      promptLabel: stripNullBytes(input.promptLabel),
      contextLength: input.contextLength ?? 0,
      repeatIndex: input.repeatIndex ?? 0,
      status: input.status ?? ('queued' as BenchmarkCellStatus),
      sessionId: null,
      outputText: null,
      diffSummaryJson: null,
      verifyOutputJson: null,
      metricsJson: null,
      artifactJson: null,
      judgeResultJson: null,
      humanReviewJson: null,
      error: null,
      startedAt: null,
      finishedAt: null,
      createdAt: new Date(baseTime + idx),
    }));

    const inserted = await this.db.insert(benchmarkCells).values(values).returning();
    return inserted.map(cellRowToDto);
  }

  async updateCell(
    cellId: string,
    input: UpdateBenchmarkCellRecordInput,
  ): Promise<BenchmarkCellDto | null> {
    const patch: Partial<typeof benchmarkCells.$inferInsert> = {};
    if (input.status !== undefined) patch.status = input.status;
    if (input.sessionId !== undefined) patch.sessionId = input.sessionId;
    if (input.outputText !== undefined) {
      patch.outputText = input.outputText !== null ? stripNullBytes(input.outputText) : null;
    }
    if (input.diffSummary !== undefined) {
      patch.diffSummaryJson = input.diffSummary ? stripNullBytes(input.diffSummary) : null;
    }
    if (input.verifyOutput !== undefined) {
      patch.verifyOutputJson = input.verifyOutput ? stripNullBytes(input.verifyOutput) : null;
    }
    if (input.metrics !== undefined) {
      patch.metricsJson = input.metrics ? stripNullBytes(input.metrics) : null;
    }
    if (input.artifact !== undefined) {
      patch.artifactJson = input.artifact ? stripNullBytes(input.artifact) : null;
    }
    if (input.judgeResult !== undefined) {
      patch.judgeResultJson = input.judgeResult ? stripNullBytes(input.judgeResult) : null;
    }
    if (input.humanReview !== undefined) {
      patch.humanReviewJson = input.humanReview ? stripNullBytes(input.humanReview) : null;
    }
    if (input.error !== undefined) {
      patch.error = input.error !== null ? stripNullBytes(input.error) : null;
    }
    if (input.startedAt !== undefined) {
      patch.startedAt = input.startedAt ? new Date(input.startedAt) : null;
    }
    if (input.finishedAt !== undefined) {
      patch.finishedAt = input.finishedAt ? new Date(input.finishedAt) : null;
    }
    if (Object.keys(patch).length === 0) {
      return this.getCellById(cellId);
    }

    const updated = await this.db
      .update(benchmarkCells)
      .set(patch)
      .where(eq(benchmarkCells.id, cellId))
      .returning();
    return updated[0] ? cellRowToDto(updated[0]) : null;
  }

  async setRunWinnerCell(runId: string, cellId: string | null): Promise<BenchmarkRunDto | null> {
    const cells = await this.listCells(runId);
    for (const c of cells) {
      const shouldBeWinner = cellId !== null && c.id === cellId;
      const currentWinner = Boolean(c.humanReview?.winner);
      if (currentWinner !== shouldBeWinner) {
        const nextReview: BenchmarkHumanReview = {
          ...(c.humanReview ?? {}),
          winner: shouldBeWinner,
        };
        await this.updateCell(c.id, { humanReview: nextReview });
      }
    }
    return this.updateRun(runId, { winnerCellId: cellId });
  }
}

export class InMemoryBenchmarkStore implements BenchmarkStore {
  private readonly suites = new Map<string, BenchmarkSuiteDto>();
  private readonly runs = new Map<string, BenchmarkRunDto>();
  private readonly cells = new Map<string, BenchmarkCellDto>();

  async listSuites(): Promise<BenchmarkSuiteDto[]> {
    return Array.from(this.suites.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((s) => structuredClone(s));
  }

  async getSuiteById(id: string): Promise<BenchmarkSuiteDto | null> {
    const s = this.suites.get(id);
    return s ? structuredClone(s) : null;
  }

  async createSuite(input: CreateBenchmarkSuiteInput): Promise<BenchmarkSuiteDto> {
    const now = new Date().toISOString();
    const dto: BenchmarkSuiteDto = {
      id: randomUUID(),
      name: input.name,
      description: input.description ?? '',
      mode: input.mode,
      targets: structuredClone(input.targets),
      config: structuredClone(input.config),
      judgeConfig: input.judgeConfig ? structuredClone(input.judgeConfig) : null,
      tags: [...(input.tags ?? [])],
      createdAt: now,
      updatedAt: now,
    };
    this.suites.set(dto.id, dto);
    return structuredClone(dto);
  }

  async updateSuite(
    id: string,
    input: UpdateBenchmarkSuiteInput,
  ): Promise<BenchmarkSuiteDto | null> {
    const existing = this.suites.get(id);
    if (!existing) return null;
    const updated: BenchmarkSuiteDto = {
      ...existing,
      name: input.name ?? existing.name,
      description: input.description ?? existing.description,
      mode: input.mode ?? existing.mode,
      targets: input.targets ? structuredClone(input.targets) : existing.targets,
      config: input.config ? structuredClone(input.config) : existing.config,
      judgeConfig:
        input.judgeConfig !== undefined
          ? input.judgeConfig
            ? structuredClone(input.judgeConfig)
            : null
          : existing.judgeConfig,
      tags: input.tags ? [...input.tags] : existing.tags,
      updatedAt: new Date().toISOString(),
    };
    this.suites.set(id, updated);
    return structuredClone(updated);
  }

  async deleteSuite(id: string): Promise<boolean> {
    return this.suites.delete(id);
  }

  async listRuns(filter: ListBenchmarkRunsFilter = {}): Promise<BenchmarkRunDto[]> {
    return Array.from(this.runs.values())
      .filter((r) => {
        if (filter.suiteId && r.suiteId !== filter.suiteId) return false;
        if (filter.mode && r.mode !== filter.mode) return false;
        if (filter.status && r.status !== filter.status) return false;
        return true;
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => structuredClone(r));
  }

  async getRunById(id: string): Promise<BenchmarkRunDto | null> {
    const r = this.runs.get(id);
    return r ? structuredClone(r) : null;
  }

  async createRun(input: CreateBenchmarkRunRecordInput): Promise<BenchmarkRunDto> {
    const now = new Date().toISOString();
    const dto: BenchmarkRunDto = {
      id: input.id ?? randomUUID(),
      suiteId: input.suiteId ?? null,
      name: input.name,
      mode: input.mode,
      status: input.status ?? 'queued',
      configSnapshot: structuredClone(input.configSnapshot),
      summary: null,
      winnerCellId: null,
      startedAt: null,
      finishedAt: null,
      createdAt: now,
    };
    this.runs.set(dto.id, dto);
    return structuredClone(dto);
  }

  async updateRun(
    id: string,
    input: UpdateBenchmarkRunRecordInput,
  ): Promise<BenchmarkRunDto | null> {
    const existing = this.runs.get(id);
    if (!existing) return null;
    const updated: BenchmarkRunDto = {
      ...existing,
      status: input.status ?? existing.status,
      summary:
        input.summary !== undefined
          ? input.summary
            ? structuredClone(input.summary)
            : null
          : existing.summary,
      winnerCellId:
        input.winnerCellId !== undefined ? input.winnerCellId : existing.winnerCellId,
      startedAt: input.startedAt !== undefined ? input.startedAt : existing.startedAt,
      finishedAt: input.finishedAt !== undefined ? input.finishedAt : existing.finishedAt,
    };
    this.runs.set(id, updated);
    return structuredClone(updated);
  }

  async deleteRun(id: string): Promise<boolean> {
    const existed = this.runs.delete(id);
    if (existed) {
      for (const [cellId, cell] of this.cells) {
        if (cell.runId === id) {
          this.cells.delete(cellId);
        }
      }
    }
    return existed;
  }

  async listCells(runId: string): Promise<BenchmarkCellDto[]> {
    return Array.from(this.cells.values())
      .filter((c) => c.runId === runId)
      .sort((a, b) => {
        const cmp = a.createdAt.localeCompare(b.createdAt);
        return cmp !== 0 ? cmp : a.repeatIndex - b.repeatIndex;
      })
      .map((c) => structuredClone(c));
  }

  async getCellById(cellId: string): Promise<BenchmarkCellDto | null> {
    const c = this.cells.get(cellId);
    return c ? structuredClone(c) : null;
  }

  async createCells(inputs: CreateBenchmarkCellRecordInput[]): Promise<BenchmarkCellDto[]> {
    const baseMs = Date.now();
    const out: BenchmarkCellDto[] = [];
    inputs.forEach((input, idx) => {
      const dto: BenchmarkCellDto = {
        id: input.id ?? randomUUID(),
        runId: input.runId,
        targetId: input.targetId,
        targetLabel: input.targetLabel,
        providerId: input.providerId,
        modelId: input.modelId,
        strataRunnerId: input.strataRunnerId ?? null,
        strataInstanceId: input.strataInstanceId ?? null,
        strataPreset: input.strataPreset ?? null,
        promptId: input.promptId,
        promptLabel: input.promptLabel,
        contextLength: input.contextLength ?? 0,
        repeatIndex: input.repeatIndex ?? 0,
        status: input.status ?? 'queued',
        sessionId: null,
        outputText: null,
        diffSummary: null,
        verifyOutput: null,
        metrics: null,
        artifact: null,
        judgeResult: null,
        humanReview: null,
        error: null,
        startedAt: null,
        finishedAt: null,
        createdAt: new Date(baseMs + idx).toISOString(),
      };
      this.cells.set(dto.id, dto);
      out.push(structuredClone(dto));
    });
    return out;
  }

  async updateCell(
    cellId: string,
    input: UpdateBenchmarkCellRecordInput,
  ): Promise<BenchmarkCellDto | null> {
    const existing = this.cells.get(cellId);
    if (!existing) return null;
    const updated: BenchmarkCellDto = {
      ...existing,
      status: input.status ?? existing.status,
      sessionId: input.sessionId !== undefined ? input.sessionId : existing.sessionId,
      outputText: input.outputText !== undefined ? input.outputText : existing.outputText,
      diffSummary:
        input.diffSummary !== undefined
          ? input.diffSummary
            ? structuredClone(input.diffSummary)
            : null
          : existing.diffSummary,
      verifyOutput:
        input.verifyOutput !== undefined
          ? input.verifyOutput
            ? structuredClone(input.verifyOutput)
            : null
          : existing.verifyOutput,
      metrics:
        input.metrics !== undefined
          ? input.metrics
            ? structuredClone(input.metrics)
            : null
          : existing.metrics,
      artifact:
        input.artifact !== undefined
          ? input.artifact
            ? structuredClone(input.artifact)
            : null
          : existing.artifact,
      judgeResult:
        input.judgeResult !== undefined
          ? input.judgeResult
            ? structuredClone(input.judgeResult)
            : null
          : existing.judgeResult,
      humanReview:
        input.humanReview !== undefined
          ? input.humanReview
            ? structuredClone(input.humanReview)
            : null
          : existing.humanReview,
      error: input.error !== undefined ? input.error : existing.error,
      startedAt: input.startedAt !== undefined ? input.startedAt : existing.startedAt,
      finishedAt: input.finishedAt !== undefined ? input.finishedAt : existing.finishedAt,
    };
    this.cells.set(cellId, updated);
    return structuredClone(updated);
  }

  async setRunWinnerCell(runId: string, cellId: string | null): Promise<BenchmarkRunDto | null> {
    const cells = await this.listCells(runId);
    for (const c of cells) {
      const shouldBeWinner = cellId !== null && c.id === cellId;
      const currentWinner = Boolean(c.humanReview?.winner);
      if (currentWinner !== shouldBeWinner) {
        await this.updateCell(c.id, {
          humanReview: {
            ...(c.humanReview ?? {}),
            winner: shouldBeWinner,
          },
        });
      }
    }
    return this.updateRun(runId, { winnerCellId: cellId });
  }
}
