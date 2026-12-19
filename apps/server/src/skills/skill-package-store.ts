import { randomUUID } from 'node:crypto';
import type { CustomSkillTriggerMode, SkillPackage } from '@agentmesh/shared';
import { asc, eq, isNull, or } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { skillPackages, type SkillPackageRow } from '../db/schema.js';

export interface ListSkillPackagesOptions {
  projectId?: string | null;
  includeGlobal?: boolean;
}

export interface CreateSkillPackageInput {
  name: string;
  command: string;
  projectId?: string | null;
  defaultTriggerMode?: CustomSkillTriggerMode;
  lastInstalledAt?: Date | string;
}

export interface UpdateSkillPackageInput {
  name?: string;
  command?: string;
  projectId?: string | null;
  defaultTriggerMode?: CustomSkillTriggerMode;
  lastInstalledAt?: Date | string;
}

export interface SkillPackageStore {
  list(options?: ListSkillPackagesOptions): Promise<SkillPackage[]>;
  getById(id: string): Promise<SkillPackage | null>;
  create(input: CreateSkillPackageInput): Promise<SkillPackage>;
  update(id: string, input: UpdateSkillPackageInput): Promise<SkillPackage | null>;
  delete(id: string): Promise<boolean>;
}

function rowToDto(row: SkillPackageRow): SkillPackage {
  return {
    id: row.id,
    name: row.name,
    command: row.command,
    projectId: row.projectId ?? null,
    defaultTriggerMode: row.defaultTriggerMode ?? 'auto',
    lastInstalledAt: row.lastInstalledAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class InMemorySkillPackageStore implements SkillPackageStore {
  private readonly items = new Map<string, SkillPackage>();

  async list(options: ListSkillPackagesOptions = {}): Promise<SkillPackage[]> {
    const includeGlobal = options.includeGlobal !== false;
    let list = Array.from(this.items.values());

    if (options.projectId !== undefined) {
      if (options.projectId === null) {
        list = list.filter((p) => p.projectId === null);
      } else {
        list = list.filter(
          (p) => p.projectId === options.projectId || (includeGlobal && p.projectId === null),
        );
      }
    }

    return list.sort((a, b) => a.name.localeCompare(b.name));
  }

  async getById(id: string): Promise<SkillPackage | null> {
    return this.items.get(id) ?? null;
  }

  async create(input: CreateSkillPackageInput): Promise<SkillPackage> {
    const now = new Date().toISOString();
    const lastInstalledAt = input.lastInstalledAt
      ? input.lastInstalledAt instanceof Date
        ? input.lastInstalledAt.toISOString()
        : input.lastInstalledAt
      : now;
    const record: SkillPackage = {
      id: randomUUID(),
      name: input.name.trim(),
      command: input.command.trim(),
      projectId: input.projectId ?? null,
      defaultTriggerMode: input.defaultTriggerMode ?? 'auto',
      lastInstalledAt,
      createdAt: now,
      updatedAt: now,
    };
    this.items.set(record.id, record);
    return record;
  }

  async update(id: string, input: UpdateSkillPackageInput): Promise<SkillPackage | null> {
    const existing = this.items.get(id);
    if (!existing) return null;

    const lastInstalledAt =
      input.lastInstalledAt !== undefined
        ? input.lastInstalledAt instanceof Date
          ? input.lastInstalledAt.toISOString()
          : input.lastInstalledAt
        : existing.lastInstalledAt;

    const next: SkillPackage = {
      ...existing,
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.command !== undefined ? { command: input.command.trim() } : {}),
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.defaultTriggerMode !== undefined
        ? { defaultTriggerMode: input.defaultTriggerMode }
        : {}),
      lastInstalledAt,
      updatedAt: new Date().toISOString(),
    };
    this.items.set(id, next);
    return next;
  }

  async delete(id: string): Promise<boolean> {
    return this.items.delete(id);
  }
}

export class DrizzleSkillPackageStore implements SkillPackageStore {
  constructor(private readonly db: Database) {}

  async list(options: ListSkillPackagesOptions = {}): Promise<SkillPackage[]> {
    const includeGlobal = options.includeGlobal !== false;
    let query;

    if (options.projectId === undefined) {
      query = this.db.select().from(skillPackages);
    } else if (options.projectId === null) {
      query = this.db.select().from(skillPackages).where(isNull(skillPackages.projectId));
    } else if (includeGlobal) {
      query = this.db
        .select()
        .from(skillPackages)
        .where(or(eq(skillPackages.projectId, options.projectId), isNull(skillPackages.projectId))!);
    } else {
      query = this.db
        .select()
        .from(skillPackages)
        .where(eq(skillPackages.projectId, options.projectId));
    }

    const rows = await query.orderBy(asc(skillPackages.name));
    return rows.map(rowToDto);
  }

  async getById(id: string): Promise<SkillPackage | null> {
    const [row] = await this.db
      .select()
      .from(skillPackages)
      .where(eq(skillPackages.id, id))
      .limit(1);
    return row ? rowToDto(row) : null;
  }

  async create(input: CreateSkillPackageInput): Promise<SkillPackage> {
    const now = new Date();
    const lastInstalledAt = input.lastInstalledAt
      ? input.lastInstalledAt instanceof Date
        ? input.lastInstalledAt
        : new Date(input.lastInstalledAt)
      : now;

    const [inserted] = await this.db
      .insert(skillPackages)
      .values({
        id: randomUUID(),
        name: input.name.trim(),
        command: input.command.trim(),
        projectId: input.projectId ?? null,
        defaultTriggerMode: input.defaultTriggerMode ?? 'auto',
        lastInstalledAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (!inserted) {
      throw new Error('Failed to insert skill package');
    }
    return rowToDto(inserted);
  }

  async update(id: string, input: UpdateSkillPackageInput): Promise<SkillPackage | null> {
    const existing = await this.getById(id);
    if (!existing) return null;

    const lastInstalledAt =
      input.lastInstalledAt !== undefined
        ? input.lastInstalledAt instanceof Date
          ? input.lastInstalledAt
          : new Date(input.lastInstalledAt)
        : new Date(existing.lastInstalledAt);

    const [updated] = await this.db
      .update(skillPackages)
      .set({
        name: input.name !== undefined ? input.name.trim() : existing.name,
        command: input.command !== undefined ? input.command.trim() : existing.command,
        projectId: input.projectId !== undefined ? input.projectId : existing.projectId,
        defaultTriggerMode:
          input.defaultTriggerMode !== undefined
            ? input.defaultTriggerMode
            : existing.defaultTriggerMode,
        lastInstalledAt,
        updatedAt: new Date(),
      })
      .where(eq(skillPackages.id, id))
      .returning();

    return updated ? rowToDto(updated) : null;
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(skillPackages)
      .where(eq(skillPackages.id, id))
      .returning({ id: skillPackages.id });
    return deleted.length > 0;
  }
}
