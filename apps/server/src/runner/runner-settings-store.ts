import { eq } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { runnerSettings, type RunnerSettingsRow } from '../db/schema.js';

export interface RunnerSettings {
  runnerId: string;
  maxConcurrentTurns: number | null;
  updatedAt: string;
}

export interface RunnerSettingsStore {
  get(runnerId: string): Promise<RunnerSettings | null>;
  list(): Promise<RunnerSettings[]>;
  setMaxConcurrentTurns(
    runnerId: string,
    maxConcurrentTurns: number | null,
  ): Promise<RunnerSettings>;
}

function normalizeMaxConcurrentTurns(value: number | null): number | null {
  if (value === null) return null;
  if (!Number.isFinite(value)) {
    throw new Error('maxConcurrentTurns must be a finite integer or null');
  }
  const int = Math.trunc(value);
  if (int < 1 || int > 64) {
    throw new Error('maxConcurrentTurns must be between 1 and 64');
  }
  return int;
}

function toDto(row: RunnerSettingsRow): RunnerSettings {
  return {
    runnerId: row.runnerId,
    maxConcurrentTurns:
      typeof row.maxConcurrentTurns === 'number' ? row.maxConcurrentTurns : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class DrizzleRunnerSettingsStore implements RunnerSettingsStore {
  constructor(private readonly db: Database) {}

  async get(runnerId: string): Promise<RunnerSettings | null> {
    const [row] = await this.db
      .select()
      .from(runnerSettings)
      .where(eq(runnerSettings.runnerId, runnerId));
    return row ? toDto(row) : null;
  }

  async list(): Promise<RunnerSettings[]> {
    const rows = await this.db.select().from(runnerSettings);
    return rows.map(toDto);
  }

  async setMaxConcurrentTurns(
    runnerId: string,
    maxConcurrentTurns: number | null,
  ): Promise<RunnerSettings> {
    const normalized = normalizeMaxConcurrentTurns(maxConcurrentTurns);
    const now = new Date();
    const [row] = await this.db
      .insert(runnerSettings)
      .values({
        runnerId,
        maxConcurrentTurns: normalized,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: runnerSettings.runnerId,
        set: {
          maxConcurrentTurns: normalized,
          updatedAt: now,
        },
      })
      .returning();

    if (!row) {
      return {
        runnerId,
        maxConcurrentTurns: normalized,
        updatedAt: now.toISOString(),
      };
    }
    return toDto(row);
  }
}

export class InMemoryRunnerSettingsStore implements RunnerSettingsStore {
  private readonly items = new Map<string, RunnerSettings>();

  async get(runnerId: string): Promise<RunnerSettings | null> {
    const found = this.items.get(runnerId);
    return found ? { ...found } : null;
  }

  async list(): Promise<RunnerSettings[]> {
    return Array.from(this.items.values()).map((item) => ({ ...item }));
  }

  async setMaxConcurrentTurns(
    runnerId: string,
    maxConcurrentTurns: number | null,
  ): Promise<RunnerSettings> {
    const normalized = normalizeMaxConcurrentTurns(maxConcurrentTurns);
    const record: RunnerSettings = {
      runnerId,
      maxConcurrentTurns: normalized,
      updatedAt: new Date().toISOString(),
    };
    this.items.set(runnerId, record);
    return { ...record };
  }
}
