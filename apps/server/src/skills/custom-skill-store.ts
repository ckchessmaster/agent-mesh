import { randomUUID } from 'node:crypto';
import {
  CreateCustomSkillSchema,
  UpdateCustomSkillSchema,
  type CreateCustomSkillInput,
  type CustomSkill,
  type SkillInfo,
  type UpdateCustomSkillInput,
} from '@agentmesh/shared';
import { and, asc, eq, isNull, or } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { customSkills, type CustomSkillRow } from '../db/schema.js';

export interface ListCustomSkillsOptions {
  projectId?: string | null;
  includeGlobal?: boolean;
  enabledOnly?: boolean;
}

export interface CustomSkillStore {
  list(options?: ListCustomSkillsOptions): Promise<CustomSkill[]>;
  getById(id: string): Promise<CustomSkill | null>;
  findBySlashCommand(slashCommand: string, projectId?: string | null): Promise<CustomSkill | null>;
  create(input: CreateCustomSkillInput): Promise<CustomSkill>;
  update(id: string, input: UpdateCustomSkillInput): Promise<CustomSkill | null>;
  delete(id: string): Promise<boolean>;
}

export class CustomSkillConflictError extends Error {
  readonly code = 'CUSTOM_SKILL_CONFLICT';
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'CustomSkillConflictError';
  }
}

export function customSkillToSkillInfo(skill: CustomSkill): SkillInfo {
  const triggerMode = skill.triggerMode;
  return {
    id: `custom:${skill.id}`,
    name: skill.name,
    description: skill.description,
    source: 'agentmesh',
    sourceLabel: 'AgentMesh (Custom)',
    scope: 'custom',
    filePath: null,
    slashCommand: skill.slashCommand,
    content: skill.content,
    editable: true,
    customSkillId: skill.id,
    projectId: skill.projectId,
    modeHint: skill.modeHint,
    triggerMode,
    autoInject: triggerMode === 'always',
    enabled: skill.enabled,
    updatedAt: skill.updatedAt,
  };
}

function rowToDto(row: CustomSkillRow): CustomSkill {
  const triggerMode = row.triggerMode ?? (row.autoInject ? 'always' : 'manual');
  return {
    id: row.id,
    projectId: row.projectId ?? null,
    name: row.name,
    description: row.description,
    slashCommand: row.slashCommand ?? null,
    modeHint: row.modeHint,
    triggerMode,
    autoInject: triggerMode === 'always',
    enabled: row.enabled,
    content: row.content,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function normalizeCommandForLookup(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { code?: unknown; cause?: unknown };
  if (record.code === '23505') return true;
  if (record.cause && typeof record.cause === 'object') {
    return (record.cause as { code?: unknown }).code === '23505';
  }
  return false;
}

function assertNoScopeConflict(
  existingInScope: CustomSkill[],
  candidate: {
    id?: string;
    projectId: string | null;
    name: string;
    slashCommand: string | null;
  },
): void {
  const nameLower = candidate.name.trim().toLowerCase();
  const slashLower = candidate.slashCommand?.trim().toLowerCase() ?? null;

  for (const item of existingInScope) {
    if (candidate.id && item.id === candidate.id) continue;
    if ((item.projectId ?? null) !== (candidate.projectId ?? null)) continue;

    if (item.name.trim().toLowerCase() === nameLower) {
      const scopeLabel = candidate.projectId ? 'this project' : 'global scope';
      throw new CustomSkillConflictError(
        `A custom skill named "${candidate.name}" already exists in ${scopeLabel}.`,
      );
    }
    if (slashLower && item.slashCommand?.trim().toLowerCase() === slashLower) {
      const scopeLabel = candidate.projectId ? 'this project' : 'global scope';
      throw new CustomSkillConflictError(
        `Slash command "${candidate.slashCommand}" is already used in ${scopeLabel}.`,
      );
    }
  }
}

export class InMemoryCustomSkillStore implements CustomSkillStore {
  private readonly items = new Map<string, CustomSkill>();

  async list(options: ListCustomSkillsOptions = {}): Promise<CustomSkill[]> {
    const includeGlobal = options.includeGlobal !== false;
    let list = Array.from(this.items.values());

    if (options.projectId !== undefined) {
      if (options.projectId === null) {
        list = list.filter((s) => s.projectId === null);
      } else {
        list = list.filter(
          (s) => s.projectId === options.projectId || (includeGlobal && s.projectId === null),
        );
      }
    }

    if (options.enabledOnly) {
      list = list.filter((s) => s.enabled);
    }

    return list.sort((a, b) => a.name.localeCompare(b.name));
  }

  async getById(id: string): Promise<CustomSkill | null> {
    return this.items.get(id) ?? null;
  }

  async findBySlashCommand(
    slashCommand: string,
    projectId?: string | null,
  ): Promise<CustomSkill | null> {
    const target = normalizeCommandForLookup(slashCommand);
    const enabledMatches = Array.from(this.items.values()).filter(
      (s) => s.enabled && s.slashCommand?.toLowerCase() === target,
    );

    if (projectId) {
      const projectMatch = enabledMatches.find((s) => s.projectId === projectId);
      if (projectMatch) return projectMatch;
    }

    return enabledMatches.find((s) => s.projectId === null) ?? null;
  }

  async create(input: CreateCustomSkillInput): Promise<CustomSkill> {
    const parsed = CreateCustomSkillSchema.parse(input);
    const now = new Date().toISOString();
    const record: CustomSkill = {
      id: randomUUID(),
      projectId: parsed.projectId,
      name: parsed.name,
      description: parsed.description,
      slashCommand: parsed.slashCommand,
      modeHint: parsed.modeHint,
      triggerMode: parsed.triggerMode,
      autoInject: parsed.triggerMode === 'always',
      enabled: parsed.enabled,
      content: parsed.content,
      createdAt: now,
      updatedAt: now,
    };

    assertNoScopeConflict(Array.from(this.items.values()), record);
    this.items.set(record.id, record);
    return record;
  }

  async update(id: string, input: UpdateCustomSkillInput): Promise<CustomSkill | null> {
    const existing = this.items.get(id);
    if (!existing) return null;

    const parsed = UpdateCustomSkillSchema.parse(input);
    const nextTriggerMode =
      parsed.triggerMode !== undefined ? parsed.triggerMode : existing.triggerMode;
    const next: CustomSkill = {
      ...existing,
      ...(parsed.name !== undefined ? { name: parsed.name } : {}),
      ...(parsed.description !== undefined ? { description: parsed.description } : {}),
      ...(parsed.slashCommand !== undefined ? { slashCommand: parsed.slashCommand } : {}),
      ...(parsed.projectId !== undefined ? { projectId: parsed.projectId } : {}),
      ...(parsed.modeHint !== undefined ? { modeHint: parsed.modeHint } : {}),
      triggerMode: nextTriggerMode,
      autoInject: nextTriggerMode === 'always',
      ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
      ...(parsed.content !== undefined ? { content: parsed.content } : {}),
      updatedAt: new Date().toISOString(),
    };

    assertNoScopeConflict(Array.from(this.items.values()), next);
    this.items.set(id, next);
    return next;
  }

  async delete(id: string): Promise<boolean> {
    return this.items.delete(id);
  }
}

export class DrizzleCustomSkillStore implements CustomSkillStore {
  constructor(private readonly db: Database) {}

  async list(options: ListCustomSkillsOptions = {}): Promise<CustomSkill[]> {
    const includeGlobal = options.includeGlobal !== false;
    const conditions = [];

    if (options.projectId !== undefined) {
      if (options.projectId === null) {
        conditions.push(isNull(customSkills.projectId));
      } else if (includeGlobal) {
        conditions.push(
          or(eq(customSkills.projectId, options.projectId), isNull(customSkills.projectId))!,
        );
      } else {
        conditions.push(eq(customSkills.projectId, options.projectId));
      }
    }

    if (options.enabledOnly) {
      conditions.push(eq(customSkills.enabled, true));
    }

    const query =
      conditions.length === 0
        ? this.db.select().from(customSkills)
        : conditions.length === 1
          ? this.db.select().from(customSkills).where(conditions[0]!)
          : this.db.select().from(customSkills).where(and(...conditions));

    const rows = await query.orderBy(asc(customSkills.name));
    return rows.map(rowToDto);
  }

  async getById(id: string): Promise<CustomSkill | null> {
    const [row] = await this.db
      .select()
      .from(customSkills)
      .where(eq(customSkills.id, id))
      .limit(1);
    return row ? rowToDto(row) : null;
  }

  async findBySlashCommand(
    slashCommand: string,
    projectId?: string | null,
  ): Promise<CustomSkill | null> {
    const target = normalizeCommandForLookup(slashCommand);
    const candidates = await this.list({
      projectId: projectId ?? null,
      includeGlobal: true,
      enabledOnly: true,
    });
    const matches = candidates.filter((s) => s.slashCommand?.toLowerCase() === target);
    if (projectId) {
      const projectMatch = matches.find((s) => s.projectId === projectId);
      if (projectMatch) return projectMatch;
    }
    return matches.find((s) => s.projectId === null) ?? null;
  }

  async create(input: CreateCustomSkillInput): Promise<CustomSkill> {
    const parsed = CreateCustomSkillSchema.parse(input);
    const existingInScope = await this.list({
      projectId: parsed.projectId,
      includeGlobal: false,
    });

    const now = new Date();
    const id = randomUUID();

    assertNoScopeConflict(existingInScope, {
      projectId: parsed.projectId,
      name: parsed.name,
      slashCommand: parsed.slashCommand,
    });

    try {
      const [inserted] = await this.db
        .insert(customSkills)
        .values({
          id,
          projectId: parsed.projectId,
          name: parsed.name,
          description: parsed.description,
          slashCommand: parsed.slashCommand,
          modeHint: parsed.modeHint,
          triggerMode: parsed.triggerMode,
          autoInject: parsed.triggerMode === 'always',
          enabled: parsed.enabled,
          content: parsed.content,
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      if (!inserted) {
        throw new Error('Failed to insert custom skill');
      }
      return rowToDto(inserted);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new CustomSkillConflictError(
          'A custom skill with that name or slash command already exists in this scope.',
        );
      }
      throw err;
    }
  }

  async update(id: string, input: UpdateCustomSkillInput): Promise<CustomSkill | null> {
    const existing = await this.getById(id);
    if (!existing) return null;

    const parsed = UpdateCustomSkillSchema.parse(input);
    const nextProjectId =
      parsed.projectId !== undefined ? parsed.projectId : existing.projectId;
    const nextName = parsed.name !== undefined ? parsed.name : existing.name;
    const nextSlash =
      parsed.slashCommand !== undefined ? parsed.slashCommand : existing.slashCommand;

    const existingInScope = await this.list({
      projectId: nextProjectId,
      includeGlobal: false,
    });

    assertNoScopeConflict(existingInScope, {
      id,
      projectId: nextProjectId,
      name: nextName,
      slashCommand: nextSlash,
    });

    const nextTriggerMode =
      parsed.triggerMode !== undefined ? parsed.triggerMode : existing.triggerMode;

    try {
      const [updated] = await this.db
        .update(customSkills)
        .set({
          projectId: nextProjectId,
          name: nextName,
          description:
            parsed.description !== undefined ? parsed.description : existing.description,
          slashCommand: nextSlash,
          modeHint: parsed.modeHint !== undefined ? parsed.modeHint : existing.modeHint,
          triggerMode: nextTriggerMode,
          autoInject: nextTriggerMode === 'always',
          enabled: parsed.enabled !== undefined ? parsed.enabled : existing.enabled,
          content: parsed.content !== undefined ? parsed.content : existing.content,
          updatedAt: new Date(),
        })
        .where(eq(customSkills.id, id))
        .returning();

      return updated ? rowToDto(updated) : null;
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new CustomSkillConflictError(
          'A custom skill with that name or slash command already exists in this scope.',
        );
      }
      throw err;
    }
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(customSkills)
      .where(eq(customSkills.id, id))
      .returning({ id: customSkills.id });
    return deleted.length > 0;
  }
}
