import { randomUUID } from 'node:crypto';
import {
  CreateMemoryInputSchema,
  UpdateMemoryInputSchema,
  normalizeMemoryTags,
  type CreateMemoryInput,
  type MemoryCategory,
  type MemoryDto,
  type MemoryScope,
  type MemorySource,
  type UpdateMemoryInput,
} from '@agentmesh/shared';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { memories, type MemoryRow } from '../db/schema.js';
import { stripNullBytes } from '../sessions/session-store.js';

export class MemoryValidationError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'MemoryValidationError';
  }
}

export interface MemoryListOptions {
  /** `all` (default) returns global + project memories; a concrete scope narrows to one. */
  scope?: 'all' | MemoryScope;
  /** When set with scope `all`, limits to this project's memories plus global memories. */
  projectId?: string | null;
  category?: MemoryCategory;
  tag?: string;
  /** Matches memories containing ALL of the given tags (jsonb containment). */
  tags?: string[];
  source?: MemorySource;
  pinned?: boolean;
  limit?: number;
  offset?: number;
}

export interface MemorySearchOptions extends MemoryListOptions {
  /** Full-text search query (Postgres FTS with an exact-substring fallback). */
  q?: string;
}

export interface MemorySearchResult {
  memories: MemoryDto[];
  total: number;
}

export interface CoreMemoriesResult {
  memories: MemoryDto[];
  promptBlock: string | null;
}

export const DEFAULT_MEMORY_PROMPT_BUDGET_CHARS = 4_000;
export const DEFAULT_MEMORY_PROMPT_MAX_ITEMS = 15;
/** Reserved character budget for the prompt block header/footer guidance. */
const MEMORY_PROMPT_OVERHEAD_CHARS = 512;
const MEMORY_CONTENT_PREVIEW_CHARS = 300;
const CORE_MEMORY_CANDIDATE_LIMIT = 60;

/**
 * Candidate-row limit for `DrizzleMemoryStore.getCoreMemoriesForPrompt`.
 * Must cover the requested item cap — the `memoryPromptMaxItems` system
 * setting allows up to 100, and a fixed 60-row candidate pool would silently
 * cap values above it (the in-memory store honors the full range).
 */
export function coreMemoryCandidateLimit(maxItems?: number): number {
  if (maxItems !== undefined && Number.isFinite(maxItems) && maxItems > 0) {
    return Math.max(Math.trunc(maxItems), CORE_MEMORY_CANDIDATE_LIMIT);
  }
  return CORE_MEMORY_CANDIDATE_LIMIT;
}

export interface MemoryStore {
  list(options?: MemoryListOptions): Promise<MemoryDto[]>;
  search(options: MemorySearchOptions): Promise<MemorySearchResult>;
  getById(id: string): Promise<MemoryDto | null>;
  create(input: CreateMemoryInput): Promise<MemoryDto>;
  update(id: string, input: UpdateMemoryInput): Promise<MemoryDto | null>;
  delete(id: string): Promise<boolean>;
  touchAccessed(id: string): Promise<void>;
  getCoreMemoriesForPrompt(
    projectId: string | null,
    budgetChars?: number,
    maxItems?: number,
  ): Promise<CoreMemoriesResult>;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function assertValidScope(scope: MemoryScope, projectId: string | null): void {
  if (scope === 'global' && projectId !== null) {
    throw new MemoryValidationError('Global memories must not have a projectId');
  }
  if (scope === 'project' && projectId === null) {
    throw new MemoryValidationError('Project memories require a projectId');
  }
}

/**
 * Resolves the next `{ scope, projectId }` pair for an update, supporting
 * promote-to-global / move-to-project transitions:
 * - `scope: 'global'` clears the project association.
 * - `scope: 'project'` requires a projectId (from the patch or the existing row).
 * - A bare `projectId` change implies the matching scope.
 */
export function resolveMemoryScopeTransition(
  existing: Pick<MemoryDto, 'scope' | 'projectId'>,
  patch: Pick<UpdateMemoryInput, 'scope' | 'projectId'>,
): { scope: MemoryScope; projectId: string | null } {
  let scope = patch.scope ?? existing.scope;
  let projectId = existing.projectId;

  if (patch.scope !== undefined && patch.scope !== existing.scope) {
    if (patch.scope === 'global') {
      projectId = null;
    } else {
      if (patch.projectId !== undefined) projectId = patch.projectId;
      if (projectId === null) {
        throw new MemoryValidationError(
          'Moving a memory to project scope requires a projectId',
        );
      }
    }
  } else if (patch.projectId !== undefined && patch.projectId !== existing.projectId) {
    projectId = patch.projectId;
    scope = projectId === null ? 'global' : 'project';
  }

  assertValidScope(scope, projectId);
  return { scope, projectId };
}

function memoryRecencyMs(memory: MemoryDto): number {
  const updated = Date.parse(memory.updatedAt) || 0;
  const accessed = memory.lastAccessedAt ? Date.parse(memory.lastAccessedAt) || 0 : 0;
  return Math.max(updated, accessed);
}

function truncateContent(content: string, maxChars: number): string {
  const collapsed = content.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 1)}…`;
}

function formatMemoryPromptLine(memory: MemoryDto): string {
  const flags = [
    memory.scope,
    memory.category,
    memory.pinned ? 'pinned' : null,
    memory.tags.length > 0 ? `tags: ${memory.tags.join(', ')}` : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return `- (${memory.id}) [${flags}] ${memory.title}: ${truncateContent(memory.content, MEMORY_CONTENT_PREVIEW_CHARS)}`;
}

/** Renders the compact `[AgentMesh Memory]` prompt block injected into turn prompts. */
export function buildMemoryPromptBlock(selected: readonly MemoryDto[]): string | null {
  if (selected.length === 0) return null;
  const lines = selected.map(formatMemoryPromptLine);
  return [
    '[AgentMesh Memory]',
    'The following persistent memories are already loaded into this session:',
    '',
    ...lines,
    '',
    'Use the agentmesh-memory MCP tools to search deeper (memory_search), read a full memory (memory_get), or persist new learnings (memory_save / memory_update / memory_delete). Save durable facts, preferences, conventions, and troubleshooting notes; never save secrets, credentials, or tokens. Prefer at most 6 focused tags per memory.',
    '[/AgentMesh Memory]',
  ].join('\n');
}

/**
 * Selects the core memories for prompt injection: all pinned memories first,
 * then the most recently updated/accessed ones, bounded by an item cap and a
 * character budget (header/footer overhead reserved).
 */
export function selectCoreMemories(
  candidates: readonly MemoryDto[],
  options: { budgetChars?: number; maxItems?: number } = {},
): CoreMemoriesResult {
  const budgetChars = options.budgetChars ?? DEFAULT_MEMORY_PROMPT_BUDGET_CHARS;
  const maxItems = options.maxItems ?? DEFAULT_MEMORY_PROMPT_MAX_ITEMS;
  const itemBudget = Math.max(0, budgetChars - MEMORY_PROMPT_OVERHEAD_CHARS);

  const sorted = [...candidates].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return memoryRecencyMs(b) - memoryRecencyMs(a);
  });

  const selected: MemoryDto[] = [];
  let usedChars = 0;
  for (const memory of sorted) {
    if (selected.length >= maxItems) break;
    const line = formatMemoryPromptLine(memory);
    const cost = line.length + 1;
    if (usedChars + cost > itemBudget) continue;
    selected.push(memory);
    usedChars += cost;
  }

  return { memories: selected, promptBlock: buildMemoryPromptBlock(selected) };
}

/** Lowercases and normalizes a single tag for filtering/comparison. */
export function normalizeTag(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 48);
}

/** Case-insensitive query matching shared by the in-memory store. */
export function memoryMatchesQuery(memory: MemoryDto, query: string): boolean {
  const haystack = `${memory.title}\n${memory.content}`.toLowerCase();
  const needle = query.toLowerCase().trim();
  if (!needle) return true;
  if (haystack.includes(needle)) return true;
  const tokens = needle.split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) return false;
  return tokens.every((t) => haystack.includes(t));
}

function memoryQueryScore(memory: MemoryDto, query: string): number {
  const haystack = `${memory.title}\n${memory.content}`.toLowerCase();
  const needle = query.toLowerCase().trim();
  if (haystack.includes(needle)) return 2;
  return memoryMatchesQuery(memory, query) ? 1 : 0;
}

function rowToDto(row: MemoryRow): MemoryDto {
  return {
    id: row.id,
    scope: row.scope,
    projectId: row.projectId ?? null,
    title: row.title,
    content: row.content,
    category: row.category,
    tags: row.tags ?? [],
    pinned: row.pinned,
    source: row.source,
    sourceSessionId: row.sourceSessionId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    lastAccessedAt: row.lastAccessedAt ? row.lastAccessedAt.toISOString() : null,
  };
}

function buildScopeCondition(options: MemoryListOptions): SQL<unknown> | undefined {
  const scope = options.scope ?? 'all';
  if (scope === 'global') {
    return eq(memories.scope, 'global');
  }
  if (scope === 'project') {
    return options.projectId
      ? and(eq(memories.scope, 'project'), eq(memories.projectId, options.projectId))
      : eq(memories.scope, 'project');
  }
  // all
  if (options.projectId) {
    return or(eq(memories.projectId, options.projectId), isNull(memories.projectId));
  }
  return undefined;
}

function buildFilterConditions(options: MemoryListOptions): SQL<unknown>[] {
  const conditions: SQL<unknown>[] = [];
  const scopeCondition = buildScopeCondition(options);
  if (scopeCondition) conditions.push(scopeCondition);
  if (options.category) conditions.push(eq(memories.category, options.category));
  if (options.source) conditions.push(eq(memories.source, options.source));
  if (options.pinned !== undefined) conditions.push(eq(memories.pinned, options.pinned));
  if (options.tag) {
    conditions.push(
      sql`${memories.tags} @> ${JSON.stringify([normalizeTag(options.tag)])}::jsonb`,
    );
  }
  if (options.tags?.length) {
    conditions.push(
      sql`${memories.tags} @> ${JSON.stringify(options.tags.map(normalizeTag))}::jsonb`,
    );
  }
  return conditions;
}

function combineConditions(conditions: SQL<unknown>[]): SQL<unknown> | undefined {
  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return and(...conditions);
}

// ---------------------------------------------------------------------------
// In-memory store
// ---------------------------------------------------------------------------

export class InMemoryMemoryStore implements MemoryStore {
  private readonly items = new Map<string, MemoryDto>();

  private matchesFilters(memory: MemoryDto, options: MemoryListOptions): boolean {
    const scope = options.scope ?? 'all';
    if (scope !== 'all' && memory.scope !== scope) return false;
    if (scope === 'all' && options.projectId) {
      if (memory.projectId !== options.projectId && memory.scope !== 'global') return false;
    }
    if (scope === 'project' && options.projectId && memory.projectId !== options.projectId) {
      return false;
    }
    if (options.category && memory.category !== options.category) return false;
    if (options.source && memory.source !== options.source) return false;
    if (options.pinned !== undefined && memory.pinned !== options.pinned) return false;
    if (options.tag && !memory.tags.includes(normalizeTag(options.tag))) return false;
    if (options.tags?.length) {
      const required = options.tags.map(normalizeTag);
      if (!required.every((t) => memory.tags.includes(t))) return false;
    }
    return true;
  }

  async list(options: MemoryListOptions = {}): Promise<MemoryDto[]> {
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const filtered = Array.from(this.items.values())
      .filter((m) => this.matchesFilters(m, options))
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return memoryRecencyMs(b) - memoryRecencyMs(a);
      });
    return filtered.slice(offset, offset + limit).map((m) => structuredClone(m));
  }

  async search(options: MemorySearchOptions): Promise<MemorySearchResult> {
    const limit = options.limit ?? 20;
    const offset = options.offset ?? 0;
    const query = options.q?.trim() ?? '';

    const matched = Array.from(this.items.values())
      .filter((m) => this.matchesFilters(m, options))
      .filter((m) => (query ? memoryMatchesQuery(m, query) : true));

    const sorted = matched.sort((a, b) => {
      if (query) {
        const scoreDiff = memoryQueryScore(b, query) - memoryQueryScore(a, query);
        if (scoreDiff !== 0) return scoreDiff;
      }
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return memoryRecencyMs(b) - memoryRecencyMs(a);
    });

    return {
      memories: sorted.slice(offset, offset + limit).map((m) => structuredClone(m)),
      total: sorted.length,
    };
  }

  async getById(id: string): Promise<MemoryDto | null> {
    const row = this.items.get(id);
    return row ? structuredClone(row) : null;
  }

  async create(input: CreateMemoryInput): Promise<MemoryDto> {
    const parsed = CreateMemoryInputSchema.parse(input);
    assertValidScope(parsed.scope, parsed.projectId);
    const projectId = parsed.projectId;

    const now = new Date().toISOString();
    const record: MemoryDto = {
      id: randomUUID(),
      scope: parsed.scope,
      projectId,
      title: parsed.title,
      content: parsed.content,
      category: parsed.category,
      tags: normalizeMemoryTags(parsed.tags),
      pinned: parsed.pinned,
      source: parsed.source,
      sourceSessionId: parsed.sourceSessionId ?? null,
      createdAt: now,
      updatedAt: now,
      lastAccessedAt: null,
    };
    this.items.set(record.id, record);
    return structuredClone(record);
  }

  async update(id: string, input: UpdateMemoryInput): Promise<MemoryDto | null> {
    const existing = this.items.get(id);
    if (!existing) return null;

    const parsed = UpdateMemoryInputSchema.parse(input);
    const { scope, projectId } = resolveMemoryScopeTransition(existing, parsed);

    const next: MemoryDto = {
      ...existing,
      scope,
      projectId,
      title: parsed.title !== undefined ? parsed.title : existing.title,
      content: parsed.content !== undefined ? parsed.content : existing.content,
      category: parsed.category !== undefined ? parsed.category : existing.category,
      tags: parsed.tags !== undefined ? normalizeMemoryTags(parsed.tags) : existing.tags,
      pinned: parsed.pinned !== undefined ? parsed.pinned : existing.pinned,
      updatedAt: new Date().toISOString(),
    };
    this.items.set(id, next);
    return structuredClone(next);
  }

  async delete(id: string): Promise<boolean> {
    return this.items.delete(id);
  }

  async touchAccessed(id: string): Promise<void> {
    const existing = this.items.get(id);
    if (!existing) return;
    this.items.set(id, { ...existing, lastAccessedAt: new Date().toISOString() });
  }

  async getCoreMemoriesForPrompt(
    projectId: string | null,
    budgetChars?: number,
    maxItems?: number,
  ): Promise<CoreMemoriesResult> {
    const candidates = Array.from(this.items.values()).filter((m) => {
      if (m.scope === 'global') return true;
      return projectId !== null && m.projectId === projectId;
    });
    return selectCoreMemories(candidates, { budgetChars, maxItems });
  }
}

// ---------------------------------------------------------------------------
// Drizzle (Postgres) store
// ---------------------------------------------------------------------------

const SEARCH_VECTOR_SQL = sql`"memories"."search_vector"`;

export class DrizzleMemoryStore implements MemoryStore {
  constructor(private readonly db: Database) {}

  async list(options: MemoryListOptions = {}): Promise<MemoryDto[]> {
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    const where = combineConditions(buildFilterConditions(options));

    const rows = await this.db
      .select()
      .from(memories)
      .where(where)
      .orderBy(desc(memories.pinned), desc(memories.updatedAt))
      .limit(limit)
      .offset(offset);

    return rows.map(rowToDto);
  }

  async search(options: MemorySearchOptions): Promise<MemorySearchResult> {
    const limit = options.limit ?? 20;
    const offset = options.offset ?? 0;
    const query = options.q?.trim() ?? '';

    const conditions = buildFilterConditions(options);

    if (query) {
      const ftsQuery = sql`websearch_to_tsquery('english', ${query})`;
      const ftsMatch = sql`${SEARCH_VECTOR_SQL} @@ ${ftsQuery}`;
      const tokens = query.split(/\s+/).filter((t) => t.length >= 2);
      const substringConditions = tokens.length
        ? tokens.map((t) =>
            sql`(${memories.title} || ' ' || ${memories.content}) ILIKE ${`%${t}%`}`,
          )
        : [sql`(${memories.title} || ' ' || ${memories.content}) ILIKE ${`%${query}%`}`];
      const substringMatch = and(...substringConditions);
      conditions.push(or(ftsMatch, substringMatch)!);
    }

    const where = combineConditions(conditions);

    const rankExpr = query
      ? sql`ts_rank(${SEARCH_VECTOR_SQL}, websearch_to_tsquery('english', ${query}))`
      : undefined;

    const rows = await this.db
      .select()
      .from(memories)
      .where(where)
      .orderBy(
        ...(rankExpr
          ? [sql`${rankExpr} DESC`, desc(memories.updatedAt)]
          : [desc(memories.pinned), desc(memories.updatedAt)]),
      )
      .limit(limit)
      .offset(offset);

    const countRows = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(memories)
      .where(where);

    return {
      memories: rows.map(rowToDto),
      total: countRows[0]?.count ?? rows.length,
    };
  }

  async getById(id: string): Promise<MemoryDto | null> {
    const [row] = await this.db
      .select()
      .from(memories)
      .where(eq(memories.id, id))
      .limit(1);
    return row ? rowToDto(row) : null;
  }

  async create(input: CreateMemoryInput): Promise<MemoryDto> {
    const parsed = CreateMemoryInputSchema.parse(input);
    assertValidScope(parsed.scope, parsed.projectId);
    const projectId = parsed.projectId;

    const now = new Date();
    const [inserted] = await this.db
      .insert(memories)
      .values({
        id: randomUUID(),
        scope: parsed.scope,
        projectId,
        title: stripNullBytes(parsed.title),
        content: stripNullBytes(parsed.content),
        category: parsed.category,
        tags: normalizeMemoryTags(parsed.tags),
        pinned: parsed.pinned,
        source: parsed.source,
        sourceSessionId: parsed.sourceSessionId ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    if (!inserted) {
      throw new Error('Failed to insert memory');
    }
    return rowToDto(inserted);
  }

  async update(id: string, input: UpdateMemoryInput): Promise<MemoryDto | null> {
    const existing = await this.getById(id);
    if (!existing) return null;

    const parsed = UpdateMemoryInputSchema.parse(input);
    const { scope, projectId } = resolveMemoryScopeTransition(existing, parsed);

    const [updated] = await this.db
      .update(memories)
      .set({
        scope,
        projectId,
        title:
          parsed.title !== undefined ? stripNullBytes(parsed.title) : existing.title,
        content:
          parsed.content !== undefined ? stripNullBytes(parsed.content) : existing.content,
        category: parsed.category !== undefined ? parsed.category : existing.category,
        tags: parsed.tags !== undefined ? normalizeMemoryTags(parsed.tags) : existing.tags,
        pinned: parsed.pinned !== undefined ? parsed.pinned : existing.pinned,
        updatedAt: new Date(),
      })
      .where(eq(memories.id, id))
      .returning();

    return updated ? rowToDto(updated) : null;
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(memories)
      .where(eq(memories.id, id))
      .returning({ id: memories.id });
    return deleted.length > 0;
  }

  async touchAccessed(id: string): Promise<void> {
    await this.db
      .update(memories)
      .set({ lastAccessedAt: new Date() })
      .where(eq(memories.id, id));
  }

  async getCoreMemoriesForPrompt(
    projectId: string | null,
    budgetChars?: number,
    maxItems?: number,
  ): Promise<CoreMemoriesResult> {
    const recency = sql`greatest(${memories.updatedAt}, coalesce(${memories.lastAccessedAt}, ${memories.updatedAt}))`;
    const scopeFilter = projectId
      ? or(eq(memories.scope, 'global'), and(eq(memories.scope, 'project'), eq(memories.projectId, projectId)))
      : eq(memories.scope, 'global');

    const rows = await this.db
      .select()
      .from(memories)
      .where(scopeFilter)
      .orderBy(desc(memories.pinned), sql`${recency} DESC`)
      .limit(coreMemoryCandidateLimit(maxItems));

    return selectCoreMemories(rows.map(rowToDto), { budgetChars, maxItems });
  }
}