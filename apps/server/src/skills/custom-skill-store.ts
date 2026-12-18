import { randomUUID } from 'node:crypto';
import {
  buildSkillAssetDirKey,
  CreateCustomSkillSchema,
  UpdateCustomSkillSchema,
  type CreateCustomSkillInput,
  type CustomSkill,
  type CustomSkillTriggerMode,
  type HarvestedSkillCandidate,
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
  packageId?: string;
}

export interface UpsertPackageSkillsInput {
  packageId: string;
  projectId: string | null;
  defaultTriggerMode: CustomSkillTriggerMode;
  candidates: readonly HarvestedSkillCandidate[];
  pruneStale?: boolean;
}

export interface UpsertPackageSkillsResult {
  added: CustomSkill[];
  updated: CustomSkill[];
  removed: CustomSkill[];
  removedSlugs: string[];
  skills: CustomSkill[];
}

export interface CustomSkillStore {
  list(options?: ListCustomSkillsOptions): Promise<CustomSkill[]>;
  getById(id: string): Promise<CustomSkill | null>;
  findBySlashCommand(slashCommand: string, projectId?: string | null): Promise<CustomSkill | null>;
  create(input: CreateCustomSkillInput): Promise<CustomSkill>;
  update(id: string, input: UpdateCustomSkillInput): Promise<CustomSkill | null>;
  delete(id: string): Promise<boolean>;
  deleteByPackageId(packageId: string): Promise<CustomSkill[]>;
  upsertPackageSkills(input: UpsertPackageSkillsInput): Promise<UpsertPackageSkillsResult>;
}

export class CustomSkillConflictError extends Error {
  readonly code = 'CUSTOM_SKILL_CONFLICT';
  readonly statusCode = 409;
  constructor(message: string) {
    super(message);
    this.name = 'CustomSkillConflictError';
  }
}

export function customSkillToSkillInfo(
  skill: CustomSkill,
  packageName?: string | null,
): SkillInfo {
  const triggerMode = skill.triggerMode;
  const resolvedPackageName = packageName ?? skill.packageName ?? null;
  return {
    id: `custom:${skill.id}`,
    name: skill.name,
    description: skill.description,
    source: 'agentmesh',
    sourceLabel: skill.packageId ? 'AgentMesh (npx)' : 'AgentMesh (Custom)',
    scope: 'custom',
    filePath: skill.sourcePath ?? null,
    slashCommand: skill.slashCommand,
    content: skill.content,
    editable: true,
    customSkillId: skill.id,
    projectId: skill.projectId,
    modeHint: skill.modeHint,
    triggerMode,
    autoInject: triggerMode === 'always',
    enabled: skill.enabled,
    ...(skill.packageId ? { packageId: skill.packageId } : {}),
    ...(resolvedPackageName ? { packageName: resolvedPackageName } : {}),
    ...(skill.companionFiles && skill.companionFiles.length > 0
      ? { companionFileCount: skill.companionFiles.length }
      : {}),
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
    packageId: row.packageId ?? null,
    sourcePath: row.sourcePath ?? null,
    companionFiles: row.companionFiles ?? null,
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

    if (options.packageId !== undefined) {
      list = list.filter((s) => s.packageId === options.packageId);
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

  async deleteByPackageId(packageId: string): Promise<CustomSkill[]> {
    const removed: CustomSkill[] = [];
    for (const [id, skill] of this.items.entries()) {
      if (skill.packageId === packageId) {
        removed.push(skill);
        this.items.delete(id);
      }
    }
    return removed;
  }

  async upsertPackageSkills(input: UpsertPackageSkillsInput): Promise<UpsertPackageSkillsResult> {
    // Stage all mutations against a cloned map so any conflict error leaves
    // the live store untouched (atomic commit).
    const staged = new Map(this.items);
    const existingForPkg = Array.from(staged.values()).filter(
      (s) => s.packageId === input.packageId,
    );
    const matchedIds = new Set<string>();
    const added: CustomSkill[] = [];
    const updated: CustomSkill[] = [];
    const allSkills: CustomSkill[] = [];
    const staleAssetKeys: string[] = [];
    const now = new Date().toISOString();

    for (const candidate of input.candidates) {
      const existing =
        existingForPkg.find(
          (s) => !matchedIds.has(s.id) && s.sourcePath && s.sourcePath === candidate.sourcePath,
        ) ??
        existingForPkg.find(
          (s) =>
            !matchedIds.has(s.id) &&
            s.name.trim().toLowerCase() === candidate.name.trim().toLowerCase(),
        );

      if (existing) {
        matchedIds.add(existing.id);
        const next: CustomSkill = {
          ...existing,
          projectId: input.projectId,
          name: candidate.name.trim(),
          description: candidate.description.trim(),
          content: candidate.content,
          sourcePath: candidate.sourcePath,
          companionFiles:
            candidate.companionFiles.length > 0 ? [...candidate.companionFiles] : null,
          updatedAt: now,
        };
        assertNoScopeConflict(Array.from(staged.values()), next);
        const oldHadFiles = Boolean(existing.companionFiles && existing.companionFiles.length > 0);
        const oldKey = buildSkillAssetDirKey(existing);
        const newKey = buildSkillAssetDirKey(next);
        if (oldHadFiles && (oldKey !== newKey || !next.companionFiles)) {
          staleAssetKeys.push(oldKey);
        }
        staged.set(existing.id, next);
        updated.push(next);
        allSkills.push(next);
      } else {
        const record: CustomSkill = {
          id: randomUUID(),
          projectId: input.projectId,
          name: candidate.name.trim(),
          description: candidate.description.trim(),
          slashCommand: null,
          modeHint: 'inherit',
          triggerMode: input.defaultTriggerMode,
          autoInject: input.defaultTriggerMode === 'always',
          enabled: true,
          content: candidate.content,
          packageId: input.packageId,
          sourcePath: candidate.sourcePath,
          companionFiles:
            candidate.companionFiles.length > 0 ? [...candidate.companionFiles] : null,
          createdAt: now,
          updatedAt: now,
        };
        assertNoScopeConflict(Array.from(staged.values()), record);
        staged.set(record.id, record);
        added.push(record);
        allSkills.push(record);
      }
    }

    const removed: CustomSkill[] = [];
    if (input.pruneStale) {
      for (const item of existingForPkg) {
        if (!matchedIds.has(item.id)) {
          staged.delete(item.id);
          removed.push(item);
          if (item.companionFiles && item.companionFiles.length > 0) {
            staleAssetKeys.push(buildSkillAssetDirKey(item));
          }
        }
      }
    }

    // Commit staged state atomically
    this.items.clear();
    for (const [id, skill] of staged.entries()) {
      this.items.set(id, skill);
    }

    return {
      added,
      updated,
      removed,
      removedSlugs: Array.from(new Set(staleAssetKeys)),
      skills: allSkills,
    };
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

    if (options.packageId !== undefined) {
      conditions.push(eq(customSkills.packageId, options.packageId));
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

  async deleteByPackageId(packageId: string): Promise<CustomSkill[]> {
    const deleted = await this.db
      .delete(customSkills)
      .where(eq(customSkills.packageId, packageId))
      .returning();
    return deleted.map(rowToDto);
  }

  async upsertPackageSkills(input: UpsertPackageSkillsInput): Promise<UpsertPackageSkillsResult> {
    return this.db.transaction(async (tx) => {
      const existingPkgRows = await tx
        .select()
        .from(customSkills)
        .where(eq(customSkills.packageId, input.packageId))
        .orderBy(asc(customSkills.name));
      const existingForPkg = existingPkgRows.map(rowToDto);

      const scopeCondition =
        input.projectId === null
          ? isNull(customSkills.projectId)
          : eq(customSkills.projectId, input.projectId);
      const existingScopeRows = await tx
        .select()
        .from(customSkills)
        .where(scopeCondition)
        .orderBy(asc(customSkills.name));
      const existingInScope = existingScopeRows.map(rowToDto);

      const matchedIds = new Set<string>();
      const added: CustomSkill[] = [];
      const updated: CustomSkill[] = [];
      const allSkills: CustomSkill[] = [];
      const staleAssetKeys: string[] = [];
      const now = new Date();

      for (const candidate of input.candidates) {
        const existing =
          existingForPkg.find(
            (s) => !matchedIds.has(s.id) && s.sourcePath && s.sourcePath === candidate.sourcePath,
          ) ??
          existingForPkg.find(
            (s) =>
              !matchedIds.has(s.id) &&
              s.name.trim().toLowerCase() === candidate.name.trim().toLowerCase(),
          );

        const companionFiles =
          candidate.companionFiles.length > 0 ? [...candidate.companionFiles] : null;

        if (existing) {
          matchedIds.add(existing.id);
          assertNoScopeConflict(existingInScope, {
            id: existing.id,
            projectId: input.projectId,
            name: candidate.name.trim(),
            slashCommand: existing.slashCommand,
          });
          try {
            const [row] = await tx
              .update(customSkills)
              .set({
                projectId: input.projectId,
                name: candidate.name.trim(),
                description: candidate.description.trim(),
                content: candidate.content,
                sourcePath: candidate.sourcePath,
                companionFiles,
                updatedAt: now,
              })
              .where(eq(customSkills.id, existing.id))
              .returning();
            if (row) {
              const dto = rowToDto(row);
              const oldHadFiles = Boolean(
                existing.companionFiles && existing.companionFiles.length > 0,
              );
              const oldKey = buildSkillAssetDirKey(existing);
              const newKey = buildSkillAssetDirKey(dto);
              if (oldHadFiles && (oldKey !== newKey || !dto.companionFiles)) {
                staleAssetKeys.push(oldKey);
              }
              updated.push(dto);
              allSkills.push(dto);
              const idx = existingInScope.findIndex((s) => s.id === dto.id);
              if (idx >= 0) existingInScope[idx] = dto;
            }
          } catch (err) {
            if (isPgUniqueViolation(err)) {
              throw new CustomSkillConflictError(
                `A custom skill named "${candidate.name}" already exists in this scope.`,
              );
            }
            throw err;
          }
        } else {
          assertNoScopeConflict(existingInScope, {
            projectId: input.projectId,
            name: candidate.name.trim(),
            slashCommand: null,
          });
          try {
            const [row] = await tx
              .insert(customSkills)
              .values({
                id: randomUUID(),
                projectId: input.projectId,
                name: candidate.name.trim(),
                description: candidate.description.trim(),
                slashCommand: null,
                modeHint: 'inherit',
                triggerMode: input.defaultTriggerMode,
                autoInject: input.defaultTriggerMode === 'always',
                enabled: true,
                content: candidate.content,
                packageId: input.packageId,
                sourcePath: candidate.sourcePath,
                companionFiles,
                createdAt: now,
                updatedAt: now,
              })
              .returning();
            if (row) {
              const dto = rowToDto(row);
              added.push(dto);
              allSkills.push(dto);
              existingInScope.push(dto);
            }
          } catch (err) {
            if (isPgUniqueViolation(err)) {
              throw new CustomSkillConflictError(
                `A custom skill named "${candidate.name}" already exists in this scope.`,
              );
            }
            throw err;
          }
        }
      }

      const removed: CustomSkill[] = [];
      if (input.pruneStale) {
        for (const item of existingForPkg) {
          if (!matchedIds.has(item.id)) {
            const deletedRows = await tx
              .delete(customSkills)
              .where(eq(customSkills.id, item.id))
              .returning();
            if (deletedRows[0]) {
              const dto = rowToDto(deletedRows[0]);
              removed.push(dto);
              if (dto.companionFiles && dto.companionFiles.length > 0) {
                staleAssetKeys.push(buildSkillAssetDirKey(dto));
              }
            }
          }
        }
      }

      return {
        added,
        updated,
        removed,
        removedSlugs: Array.from(new Set(staleAssetKeys)),
        skills: allSkills,
      };
    });
  }
}
