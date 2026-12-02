import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { repos } from '../db/schema.js';
import type { GitHubPatMode, ReleaseConfig, RepoRow } from '../db/schema.js';
import { decryptSecret, encryptSecret } from '../security/crypto.js';
import type { GitHubPatDto, GitHubPatStore } from './github-pat-store.js';

export const GitHubPatModeSchema = z.enum(['default', 'specific', 'none']);

export const ReleaseConfigSchema = z
  .object({
    bump: z.enum(['patch', 'minor', 'major']).optional(),
    tagPrefix: z.string().optional(),
    createGithubRelease: z.boolean().optional(),
    releaseBranch: z.string().min(1).optional(),
    changelogPath: z.string().min(1).optional(),
  })
  .passthrough();

export const CreateRepoBodySchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9][a-z0-9._-]*$/, 'Slug must be lowercase alphanumeric with ._-')
    .optional(),
  name: z.string().min(1).max(200),
  cloneUrl: z.string().min(1),
  defaultBranch: z.string().min(1).default('main'),
  githubPatId: z.string().min(1).nullable().optional(),
  githubPatMode: GitHubPatModeSchema.optional(),
  githubPat: z.string().min(1).nullable().optional(),
  defaultRoutingPreset: z.string().min(1).nullable().optional(),
  homelabNamespaces: z.array(z.string().min(1)).default([]),
  releaseConfig: ReleaseConfigSchema.default({}),
});

export type CreateRepoBody = z.infer<typeof CreateRepoBodySchema>;

export const UpdateRepoBodySchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z0-9][a-z0-9._-]*$/, 'Slug must be lowercase alphanumeric with ._-')
    .optional(),
  name: z.string().min(1).max(200).optional(),
  cloneUrl: z.string().min(1).optional(),
  defaultBranch: z.string().min(1).optional(),
  githubPatId: z.string().min(1).nullable().optional(),
  githubPatMode: GitHubPatModeSchema.optional(),
  githubPat: z.string().min(1).nullable().optional(),
  defaultRoutingPreset: z.string().min(1).nullable().optional(),
  homelabNamespaces: z.array(z.string().min(1)).optional(),
  releaseConfig: ReleaseConfigSchema.optional(),
});

export type UpdateRepoBody = z.infer<typeof UpdateRepoBodySchema>;

export interface RepoDto {
  id: string;
  slug: string;
  name: string;
  cloneUrl: string;
  defaultBranch: string;
  githubPatId: string | null;
  githubPatMode: GitHubPatMode;
  hasGithubPat: boolean;
  defaultRoutingPreset: string | null;
  homelabNamespaces: string[];
  releaseConfig: ReleaseConfig;
  createdAt: string;
  updatedAt: string;
}

export class RepoConflictError extends Error {
  readonly code = 'REPO_SLUG_CONFLICT';
  readonly statusCode = 409;
  constructor(slug: string) {
    super(`Repository with slug "${slug}" already exists`);
    this.name = 'RepoConflictError';
  }
}

export class InvalidGitHubPatError extends Error {
  readonly code = 'INVALID_GITHUB_PAT';
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidGitHubPatError';
  }
}

export interface RepoStore {
  list(): Promise<RepoDto[]>;
  getById(id: string): Promise<RepoDto | null>;
  getBySlug(slug: string): Promise<RepoDto | null>;
  create(input: CreateRepoBody): Promise<RepoDto>;
  update(id: string, input: UpdateRepoBody): Promise<RepoDto | null>;
  delete(id: string): Promise<boolean>;
  getDecryptedGithubPat(id: string): Promise<string | null>;
}

export function slugifyRepoName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `repo-${randomUUID().slice(0, 8)}`;
}

async function resolvePatLookup(
  githubPatStore?: GitHubPatStore,
): Promise<{ patMap: Map<string, GitHubPatDto>; defaultPat: GitHubPatDto | null }> {
  if (!githubPatStore) {
    return { patMap: new Map(), defaultPat: null };
  }
  const pats = await githubPatStore.list();
  const patMap = new Map(pats.map((p) => [p.id, p]));
  const defaultPat = pats.find((p) => p.isDefault) ?? null;
  return { patMap, defaultPat };
}

function rowToDtoWithPats(
  row: RepoRow,
  patLookup: { patMap: Map<string, GitHubPatDto>; defaultPat: GitHubPatDto | null },
  hasPatStore: boolean,
): RepoDto {
  const mode: GitHubPatMode = row.githubPatMode ?? 'default';
  const rawPatId = row.githubPatId ?? null;
  const effectivePatId =
    mode === 'specific' && rawPatId && (!hasPatStore || patLookup.patMap.has(rawPatId))
      ? rawPatId
      : null;

  let hasGithubPat = false;
  if (mode === 'none') {
    hasGithubPat = false;
  } else if (mode === 'specific') {
    hasGithubPat = Boolean(effectivePatId) || Boolean(row.encryptedGithubPat);
  } else {
    hasGithubPat = Boolean(patLookup.defaultPat) || Boolean(row.encryptedGithubPat);
  }

  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    cloneUrl: row.cloneUrl,
    defaultBranch: row.defaultBranch,
    githubPatId: effectivePatId,
    githubPatMode: mode,
    hasGithubPat,
    defaultRoutingPreset: row.defaultRoutingPreset ?? null,
    homelabNamespaces: row.homelabNamespaces ?? [],
    releaseConfig: row.releaseConfig ?? {},
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: string; cause?: { code?: string } };
  return candidate.code === '23505' || candidate.cause?.code === '23505';
}

export class DrizzleRepoStore implements RepoStore {
  constructor(
    private readonly db: Database,
    private readonly encryptionKey: Buffer,
    private readonly githubPatStore?: GitHubPatStore,
  ) {}

  private async toDto(row: RepoRow): Promise<RepoDto> {
    const patLookup = await resolvePatLookup(this.githubPatStore);
    return rowToDtoWithPats(row, patLookup, Boolean(this.githubPatStore));
  }

  private async assertValidPatId(patId: string | null | undefined): Promise<string> {
    if (!patId) {
      throw new InvalidGitHubPatError('A GitHub PAT must be selected when githubPatMode is "specific"');
    }
    if (this.githubPatStore) {
      const pat = await this.githubPatStore.getById(patId);
      if (!pat) {
        throw new InvalidGitHubPatError(`GitHub PAT "${patId}" not found`);
      }
    }
    return patId;
  }

  async list(): Promise<RepoDto[]> {
    const [rows, patLookup] = await Promise.all([
      this.db.select().from(repos).orderBy(asc(repos.name)),
      resolvePatLookup(this.githubPatStore),
    ]);
    return rows.map((row) => rowToDtoWithPats(row, patLookup, Boolean(this.githubPatStore)));
  }

  async getById(id: string): Promise<RepoDto | null> {
    const rows = await this.db.select().from(repos).where(eq(repos.id, id)).limit(1);
    const row = rows[0];
    return row ? this.toDto(row) : null;
  }

  async getBySlug(slug: string): Promise<RepoDto | null> {
    const rows = await this.db.select().from(repos).where(eq(repos.slug, slug)).limit(1);
    const row = rows[0];
    return row ? this.toDto(row) : null;
  }

  async create(input: CreateRepoBody): Promise<RepoDto> {
    const id = randomUUID();
    const slug = input.slug ?? slugifyRepoName(input.name);
    const now = new Date();

    let encryptedGithubPat: string | null = null;
    let githubPatId: string | null = null;
    let githubPatMode: GitHubPatMode = 'default';

    if (input.githubPat) {
      encryptedGithubPat = encryptSecret(input.githubPat, this.encryptionKey);
      githubPatMode = 'specific';
    } else {
      githubPatMode =
        input.githubPatMode ?? (input.githubPatId ? 'specific' : 'default');
      if (githubPatMode === 'specific') {
        githubPatId = await this.assertValidPatId(input.githubPatId);
      }
    }

    try {
      const inserted = await this.db
        .insert(repos)
        .values({
          id,
          slug,
          name: input.name,
          cloneUrl: input.cloneUrl,
          defaultBranch: input.defaultBranch ?? 'main',
          encryptedGithubPat,
          githubPatId,
          githubPatMode,
          defaultRoutingPreset: input.defaultRoutingPreset ?? null,
          homelabNamespaces: input.homelabNamespaces ?? [],
          releaseConfig: input.releaseConfig ?? {},
          createdAt: now,
          updatedAt: now,
        })
        .returning();

      const row = inserted[0];
      if (!row) {
        throw new Error('Failed to insert repository');
      }
      return this.toDto(row);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new RepoConflictError(slug);
      }
      throw err;
    }
  }

  async update(id: string, input: UpdateRepoBody): Promise<RepoDto | null> {
    const existingRows = await this.db.select().from(repos).where(eq(repos.id, id)).limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return null;
    }

    const updateValues: Partial<typeof repos.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (input.slug !== undefined) updateValues.slug = input.slug;
    if (input.name !== undefined) updateValues.name = input.name;
    if (input.cloneUrl !== undefined) updateValues.cloneUrl = input.cloneUrl;
    if (input.defaultBranch !== undefined) updateValues.defaultBranch = input.defaultBranch;
    if (input.defaultRoutingPreset !== undefined) {
      updateValues.defaultRoutingPreset = input.defaultRoutingPreset;
    }
    if (input.homelabNamespaces !== undefined) {
      updateValues.homelabNamespaces = input.homelabNamespaces;
    }
    if (input.releaseConfig !== undefined) {
      updateValues.releaseConfig = input.releaseConfig;
    }

    if (input.githubPat !== undefined) {
      if (input.githubPat) {
        updateValues.encryptedGithubPat = encryptSecret(input.githubPat, this.encryptionKey);
        updateValues.githubPatId = null;
        updateValues.githubPatMode = 'specific';
      } else {
        updateValues.encryptedGithubPat = null;
        updateValues.githubPatId = null;
        updateValues.githubPatMode = 'none';
      }
    } else if (input.githubPatMode !== undefined || input.githubPatId !== undefined) {
      const nextMode: GitHubPatMode =
        input.githubPatMode ?? (input.githubPatId ? 'specific' : 'default');
      if (nextMode === 'specific') {
        const candidateId =
          input.githubPatId !== undefined ? input.githubPatId : existing.githubPatId;
        updateValues.githubPatId = await this.assertValidPatId(candidateId);
        updateValues.githubPatMode = 'specific';
        updateValues.encryptedGithubPat = null;
      } else {
        updateValues.githubPatId = null;
        updateValues.githubPatMode = nextMode;
        updateValues.encryptedGithubPat = null;
      }
    }

    try {
      const updated = await this.db
        .update(repos)
        .set(updateValues)
        .where(eq(repos.id, id))
        .returning();
      const row = updated[0];
      return row ? this.toDto(row) : null;
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new RepoConflictError(input.slug ?? id);
      }
      throw err;
    }
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(repos)
      .where(eq(repos.id, id))
      .returning({ id: repos.id });
    return deleted.length > 0;
  }

  async getDecryptedGithubPat(id: string): Promise<string | null> {
    const rows = await this.db
      .select({
        encryptedGithubPat: repos.encryptedGithubPat,
        githubPatId: repos.githubPatId,
        githubPatMode: repos.githubPatMode,
      })
      .from(repos)
      .where(eq(repos.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return null;

    const mode: GitHubPatMode = row.githubPatMode ?? 'default';
    if (mode === 'none') {
      return null;
    }
    if (mode === 'specific') {
      if (row.githubPatId && this.githubPatStore) {
        return this.githubPatStore.getDecryptedToken(row.githubPatId);
      }
      if (row.encryptedGithubPat) {
        return decryptSecret(row.encryptedGithubPat, this.encryptionKey);
      }
      return null;
    }

    if (this.githubPatStore) {
      const defaultToken = await this.githubPatStore.getDecryptedDefaultToken();
      if (defaultToken) return defaultToken;
    }
    if (row.encryptedGithubPat) {
      return decryptSecret(row.encryptedGithubPat, this.encryptionKey);
    }
    return null;
  }
}

/**
 * In-memory RepoStore for local development without Postgres and for unit/route tests.
 */
export class InMemoryRepoStore implements RepoStore {
  private readonly rows = new Map<string, RepoRow>();

  constructor(
    private readonly encryptionKey: Buffer,
    private readonly githubPatStore?: GitHubPatStore,
  ) {}

  private async toDto(row: RepoRow): Promise<RepoDto> {
    const patLookup = await resolvePatLookup(this.githubPatStore);
    return rowToDtoWithPats(row, patLookup, Boolean(this.githubPatStore));
  }

  private async assertValidPatId(patId: string | null | undefined): Promise<string> {
    if (!patId) {
      throw new InvalidGitHubPatError('A GitHub PAT must be selected when githubPatMode is "specific"');
    }
    if (this.githubPatStore) {
      const pat = await this.githubPatStore.getById(patId);
      if (!pat) {
        throw new InvalidGitHubPatError(`GitHub PAT "${patId}" not found`);
      }
    }
    return patId;
  }

  async list(): Promise<RepoDto[]> {
    const patLookup = await resolvePatLookup(this.githubPatStore);
    return Array.from(this.rows.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((row) => rowToDtoWithPats(row, patLookup, Boolean(this.githubPatStore)));
  }

  async getById(id: string): Promise<RepoDto | null> {
    const row = this.rows.get(id);
    return row ? this.toDto(row) : null;
  }

  async getBySlug(slug: string): Promise<RepoDto | null> {
    for (const row of this.rows.values()) {
      if (row.slug === slug) return this.toDto(row);
    }
    return null;
  }

  async create(input: CreateRepoBody): Promise<RepoDto> {
    const slug = input.slug ?? slugifyRepoName(input.name);
    for (const existing of this.rows.values()) {
      if (existing.slug === slug) {
        throw new RepoConflictError(slug);
      }
    }

    let encryptedGithubPat: string | null = null;
    let githubPatId: string | null = null;
    let githubPatMode: GitHubPatMode = 'default';

    if (input.githubPat) {
      encryptedGithubPat = encryptSecret(input.githubPat, this.encryptionKey);
      githubPatMode = 'specific';
    } else {
      githubPatMode =
        input.githubPatMode ?? (input.githubPatId ? 'specific' : 'default');
      if (githubPatMode === 'specific') {
        githubPatId = await this.assertValidPatId(input.githubPatId);
      }
    }

    const now = new Date();
    const row: RepoRow = {
      id: randomUUID(),
      slug,
      name: input.name,
      cloneUrl: input.cloneUrl,
      defaultBranch: input.defaultBranch ?? 'main',
      encryptedGithubPat,
      githubPatId,
      githubPatMode,
      defaultRoutingPreset: input.defaultRoutingPreset ?? null,
      homelabNamespaces: input.homelabNamespaces ?? [],
      releaseConfig: input.releaseConfig ?? {},
      createdAt: now,
      updatedAt: now,
    };

    this.rows.set(row.id, row);
    return this.toDto(row);
  }

  async update(id: string, input: UpdateRepoBody): Promise<RepoDto | null> {
    const existing = this.rows.get(id);
    if (!existing) return null;

    if (input.slug && input.slug !== existing.slug) {
      for (const other of this.rows.values()) {
        if (other.id !== id && other.slug === input.slug) {
          throw new RepoConflictError(input.slug);
        }
      }
    }

    let nextEncryptedGithubPat = existing.encryptedGithubPat;
    let nextGithubPatId = existing.githubPatId;
    let nextGithubPatMode: GitHubPatMode = existing.githubPatMode ?? 'default';

    if (input.githubPat !== undefined) {
      if (input.githubPat) {
        nextEncryptedGithubPat = encryptSecret(input.githubPat, this.encryptionKey);
        nextGithubPatId = null;
        nextGithubPatMode = 'specific';
      } else {
        nextEncryptedGithubPat = null;
        nextGithubPatId = null;
        nextGithubPatMode = 'none';
      }
    } else if (input.githubPatMode !== undefined || input.githubPatId !== undefined) {
      const requestedMode: GitHubPatMode =
        input.githubPatMode ?? (input.githubPatId ? 'specific' : 'default');
      if (requestedMode === 'specific') {
        const candidateId =
          input.githubPatId !== undefined ? input.githubPatId : existing.githubPatId;
        nextGithubPatId = await this.assertValidPatId(candidateId);
        nextGithubPatMode = 'specific';
        nextEncryptedGithubPat = null;
      } else {
        nextGithubPatId = null;
        nextGithubPatMode = requestedMode;
        nextEncryptedGithubPat = null;
      }
    }

    const updated: RepoRow = {
      ...existing,
      slug: input.slug ?? existing.slug,
      name: input.name ?? existing.name,
      cloneUrl: input.cloneUrl ?? existing.cloneUrl,
      defaultBranch: input.defaultBranch ?? existing.defaultBranch,
      defaultRoutingPreset:
        input.defaultRoutingPreset !== undefined
          ? input.defaultRoutingPreset
          : existing.defaultRoutingPreset,
      homelabNamespaces: input.homelabNamespaces ?? existing.homelabNamespaces,
      releaseConfig: input.releaseConfig ?? existing.releaseConfig,
      encryptedGithubPat: nextEncryptedGithubPat,
      githubPatId: nextGithubPatId,
      githubPatMode: nextGithubPatMode,
      updatedAt: new Date(),
    };

    this.rows.set(id, updated);
    return this.toDto(updated);
  }

  async delete(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }

  async getDecryptedGithubPat(id: string): Promise<string | null> {
    const row = this.rows.get(id);
    if (!row) return null;

    const mode: GitHubPatMode = row.githubPatMode ?? 'default';
    if (mode === 'none') {
      return null;
    }
    if (mode === 'specific') {
      if (row.githubPatId && this.githubPatStore) {
        return this.githubPatStore.getDecryptedToken(row.githubPatId);
      }
      if (row.encryptedGithubPat) {
        return decryptSecret(row.encryptedGithubPat, this.encryptionKey);
      }
      return null;
    }

    if (this.githubPatStore) {
      const defaultToken = await this.githubPatStore.getDecryptedDefaultToken();
      if (defaultToken) return defaultToken;
    }
    if (row.encryptedGithubPat) {
      return decryptSecret(row.encryptedGithubPat, this.encryptionKey);
    }
    return null;
  }
}
