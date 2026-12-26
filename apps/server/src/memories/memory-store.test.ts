import { describe, expect, it } from 'vitest';
import {
  buildMemoryPromptBlock,
  coreMemoryCandidateLimit,
  InMemoryMemoryStore,
  MemoryValidationError,
  resolveMemoryScopeTransition,
  selectCoreMemories,
  type MemoryDto,
} from './memory-store.js';

function makeMemory(overrides: Partial<MemoryDto> = {}): MemoryDto {
  const now = new Date().toISOString();
  return {
    id: `mem_${Math.random().toString(36).slice(2, 10)}`,
    scope: 'global',
    projectId: null,
    title: 'Test memory',
    content: 'Test content',
    category: 'other',
    tags: [],
    pinned: false,
    source: 'user',
    sourceSessionId: null,
    createdAt: now,
    updatedAt: now,
    lastAccessedAt: null,
    ...overrides,
  };
}

describe('InMemoryMemoryStore', () => {
  it('creates global and project memories with normalized tags', async () => {
    const store = new InMemoryMemoryStore();

    const globalMem = await store.create({
      scope: 'global',
      title: 'Prefers pnpm',
      content: 'This repo uses pnpm workspaces.',
      category: 'preference',
      tags: ['Git', ' git ', 'CONVENTIONS'],
    });
    expect(globalMem.scope).toBe('global');
    expect(globalMem.projectId).toBeNull();
    expect(globalMem.tags).toEqual(['git', 'conventions']);
    expect(globalMem.source).toBe('user');

    const projectMem = await store.create({
      scope: 'project',
      projectId: 'proj-1',
      title: 'Deploy flow',
      content: 'Deploy via helm upgrade.',
    });
    expect(projectMem.scope).toBe('project');
    expect(projectMem.projectId).toBe('proj-1');
  });

  it('rejects invalid scope/projectId combinations', async () => {
    const store = new InMemoryMemoryStore();

    await expect(
      store.create({ scope: 'project', title: 'No project', content: 'x' }),
    ).rejects.toBeInstanceOf(MemoryValidationError);

    await expect(
      store.create({ scope: 'global', projectId: 'proj-1', title: 'Bad', content: 'x' }),
    ).rejects.toBeInstanceOf(MemoryValidationError);
  });

  it('updates memories and supports scope transitions', async () => {
    const store = new InMemoryMemoryStore();
    const created = await store.create({
      scope: 'project',
      projectId: 'proj-1',
      title: 'Original',
      content: 'Original content',
      tags: ['a'],
    });

    const updated = await store.update(created.id, {
      title: 'Updated',
      content: 'Updated content',
      category: 'fact',
      tags: ['b', 'c'],
      pinned: true,
    });
    expect(updated?.title).toBe('Updated');
    expect(updated?.category).toBe('fact');
    expect(updated?.tags).toEqual(['b', 'c']);
    expect(updated?.pinned).toBe(true);
    expect(updated?.scope).toBe('project');

    const promoted = await store.update(created.id, { scope: 'global' });
    expect(promoted?.scope).toBe('global');
    expect(promoted?.projectId).toBeNull();

    await expect(store.update(created.id, { scope: 'project' })).rejects.toBeInstanceOf(
      MemoryValidationError,
    );

    const moved = await store.update(created.id, { projectId: 'proj-2' });
    expect(moved?.scope).toBe('project');
    expect(moved?.projectId).toBe('proj-2');

    expect(await store.update('missing-id', { title: 'x' })).toBeNull();
  });

  it('searches with full query, tokens, and filters', async () => {
    const store = new InMemoryMemoryStore();
    await store.create({
      scope: 'global',
      title: 'Postgres FTS setup',
      content: 'Use websearch_to_tsquery with a GIN index on search_vector.',
      category: 'architecture',
      tags: ['postgres', 'search'],
    });
    await store.create({
      scope: 'project',
      projectId: 'proj-1',
      title: 'RUNNER_SHARED_SECRET env',
      content: 'The runner authenticates with RUNNER_SHARED_SECRET.',
      category: 'convention',
      tags: ['runner'],
      source: 'agent',
      sourceSessionId: 'sess-9',
    });
    await store.create({
      scope: 'project',
      projectId: 'proj-2',
      title: 'Unrelated',
      content: 'Nothing to do with search.',
    });

    const fts = await store.search({ q: 'websearch_to_tsquery' });
    expect(fts.memories.map((m) => m.title)).toEqual(['Postgres FTS setup']);

    const tokenSearch = await store.search({ q: 'runner secret' });
    expect(tokenSearch.memories).toHaveLength(1);
    expect(tokenSearch.memories[0]?.title).toBe('RUNNER_SHARED_SECRET env');

    const byTag = await store.search({ tags: ['postgres'] });
    expect(byTag.memories).toHaveLength(1);

    const bySource = await store.search({ source: 'agent' });
    expect(bySource.memories).toHaveLength(1);
    expect(bySource.memories[0]?.sourceSessionId).toBe('sess-9');

    const globalOnly = await store.search({ scope: 'global' });
    expect(globalOnly.memories).toHaveLength(1);

    const projectScoped = await store.search({ scope: 'project', projectId: 'proj-1' });
    expect(projectScoped.memories).toHaveLength(1);

    const allWithProject = await store.search({ projectId: 'proj-1' });
    // global + proj-1, but not proj-2
    expect(allWithProject.memories).toHaveLength(2);
    expect(allWithProject.memories.every((m) => m.projectId !== 'proj-2')).toBe(true);
  });

  it('lists pinned first and supports pagination', async () => {
    const store = new InMemoryMemoryStore();
    await store.create({ scope: 'global', title: 'a', content: 'a' });
    await store.create({ scope: 'global', title: 'b', content: 'b', pinned: true });

    const listed = await store.list({ limit: 10 });
    expect(listed.map((m) => m.title)).toEqual(['b', 'a']);

    const paged = await store.list({ limit: 1, offset: 1 });
    expect(paged.map((m) => m.title)).toEqual(['a']);
  });

  it('deletes memories and touches accessed timestamps', async () => {
    const store = new InMemoryMemoryStore();
    const created = await store.create({ scope: 'global', title: 'x', content: 'y' });
    expect(created.lastAccessedAt).toBeNull();

    await store.touchAccessed(created.id);
    const touched = await store.getById(created.id);
    expect(touched?.lastAccessedAt).not.toBeNull();

    expect(await store.delete(created.id)).toBe(true);
    expect(await store.delete(created.id)).toBe(false);
    expect(await store.getById(created.id)).toBeNull();
  });

  it('builds a bounded core memory prompt block with pinned first', async () => {
    const store = new InMemoryMemoryStore();
    await store.create({
      scope: 'global',
      title: 'Pinned convention',
      content: 'Always run npm run typecheck before committing.',
      pinned: true,
    });
    await store.create({
      scope: 'project',
      projectId: 'proj-1',
      title: 'Recent fact',
      content: 'The staging cluster runs Kubernetes 1.31.',
    });
    await store.create({
      scope: 'project',
      projectId: 'proj-2',
      title: 'Other project',
      content: 'Should not appear.',
    });

    const core = await store.getCoreMemoriesForPrompt('proj-1', 4_000);
    expect(core.memories.map((m) => m.title)).toEqual(['Pinned convention', 'Recent fact']);
    expect(core.promptBlock).toContain('[AgentMesh Memory]');
    expect(core.promptBlock).toContain('Pinned convention');
    expect(core.promptBlock).toContain('Recent fact');
    expect(core.promptBlock).not.toContain('Other project');
    expect(core.promptBlock).toContain(core.memories[0]!.id);

    const empty = await store.getCoreMemoriesForPrompt('proj-3');
    // proj-3 has no memories, but global pinned ones still apply
    expect(empty.memories.map((m) => m.title)).toEqual(['Pinned convention']);
  });

  it('respects the item cap and character budget in selectCoreMemories', () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      makeMemory({ title: `Memory ${i}`, content: 'x'.repeat(200) }),
    );

    const capped = selectCoreMemories(many, { maxItems: 5 });
    expect(capped.memories).toHaveLength(5);

    const budgeted = selectCoreMemories(many, { budgetChars: 800 });
    expect(budgeted.memories.length).toBeLessThan(25);
    const blockLength = budgeted.promptBlock?.length ?? 0;
    expect(blockLength).toBeLessThanOrEqual(800);

    const pinnedFirst = selectCoreMemories(
      [
        makeMemory({ title: 'old', pinned: false, updatedAt: '2026-01-01T00:00:00.000Z' }),
        makeMemory({ title: 'pinned-old', pinned: true, updatedAt: '2026-01-01T00:00:00.000Z' }),
        makeMemory({ title: 'new', pinned: false, updatedAt: '2026-12-01T00:00:00.000Z' }),
      ],
      { maxItems: 2 },
    );
    expect(pinnedFirst.memories.map((m) => m.title)).toEqual(['pinned-old', 'new']);
  });

  it('buildMemoryPromptBlock returns null for empty selections', () => {
    expect(buildMemoryPromptBlock([])).toBeNull();
  });

  it('scales the Postgres candidate limit with the requested item cap', () => {
    // No cap requested (or invalid): keep the historical 60-row pool.
    expect(coreMemoryCandidateLimit()).toBe(60);
    expect(coreMemoryCandidateLimit(0)).toBe(60);
    expect(coreMemoryCandidateLimit(Number.NaN)).toBe(60);
    // Caps at or below the pool keep the pool size (no behavior change).
    expect(coreMemoryCandidateLimit(15)).toBe(60);
    expect(coreMemoryCandidateLimit(60)).toBe(60);
    // Caps above the pool (memoryPromptMaxItems allows up to 100) must widen
    // the candidate fetch so values 61..100 are reachable in Postgres.
    expect(coreMemoryCandidateLimit(61)).toBe(61);
    expect(coreMemoryCandidateLimit(100)).toBe(100);
  });
});

describe('resolveMemoryScopeTransition', () => {
  it('keeps scope when neither scope nor projectId change', () => {
    const existing = { scope: 'project' as const, projectId: 'proj-1' };
    expect(resolveMemoryScopeTransition(existing, {})).toEqual({
      scope: 'project',
      projectId: 'proj-1',
    });
  });

  it('promotes to global by clearing projectId', () => {
    const existing = { scope: 'project' as const, projectId: 'proj-1' };
    expect(resolveMemoryScopeTransition(existing, { scope: 'global' })).toEqual({
      scope: 'global',
      projectId: null,
    });
  });

  it('requires a projectId when demoting to project scope', () => {
    const existing = { scope: 'global' as const, projectId: null };
    expect(() => resolveMemoryScopeTransition(existing, { scope: 'project' })).toThrow(
      MemoryValidationError,
    );
    expect(
      resolveMemoryScopeTransition(existing, { scope: 'project', projectId: 'proj-9' }),
    ).toEqual({ scope: 'project', projectId: 'proj-9' });
  });

  it('infers scope from a bare projectId change', () => {
    const existing = { scope: 'global' as const, projectId: null };
    expect(resolveMemoryScopeTransition(existing, { projectId: 'proj-1' })).toEqual({
      scope: 'project',
      projectId: 'proj-1',
    });
    const projectMem = { scope: 'project' as const, projectId: 'proj-1' };
    expect(resolveMemoryScopeTransition(projectMem, { projectId: null })).toEqual({
      scope: 'global',
      projectId: null,
    });
  });
});