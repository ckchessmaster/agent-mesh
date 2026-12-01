import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { repos } from '../db/schema.js';
import type { ReleaseConfig, RepoRow } from '../db/schema.js';
import { decryptSecret, encryptSecret } from '../security/crypto.js';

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
  hasGithubPat: boolean;
  defaultRoutingPreset: string | null;
  homelabNamespaces: string[];
  releaseConfig: ReleaseConfig;
  createdAt: string;
  updatedAt: string;
}

export class RepoConflictError extends Error {
  readonly code = 'REPO_SLUG_CONFLICT';
  constructor(slug: string) {
    super(`Repository with slug "${slug}" already exists`);
    this.name = 'RepoConflictError';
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

function rowToDto(row: RepoRow): RepoDto {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    cloneUrl: row.cloneUrl,
    defaultBranch: row.defaultBranch,
    hasGithubPat: Boolean(row.encryptedGithubPat),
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
  ) {}

  async list(): Promise<RepoDto[]> {
    const rows = await this.db.select().from(repos).orderBy(asc(repos.name));
    return rows.map(rowToDto);
  }

  async getById(id: string): Promise<RepoDto | null> {
    const rows = await this.db.select().from(repos).where(eq(repos.id, id)).limit(1);
    const row = rows[0];
    return row ? rowToDto(row) : null;
  }

  async getBySlug(slug: string): Promise<RepoDto | null> {
    const rows = await this.db.select().from(repos).where(eq(repos.slug, slug)).limit(1);
    const row = rows[0];
    return row ? rowToDto(row) : null;
  }

  async create(input: CreateRepoBody): Promise<RepoDto> {
    const id = randomUUID();
    const slug = input.slug ?? slugifyRepoName(input.name);
    const now = new Date();
    const encryptedGithubPat = input.githubPat
      ? encryptSecret(input.githubPat, this.encryptionKey)
      : null;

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
      return rowToDto(row);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new RepoConflictError(slug);
      }
      throw err;
    }
  }

  async update(id: string, input: UpdateRepoBody): Promise<RepoDto | null> {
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
      updateValues.encryptedGithubPat = input.githubPat
        ? encryptSecret(input.githubPat, this.encryptionKey)
        : null;
    }

    try {
      const updated = await this.db
        .update(repos)
        .set(updateValues)
        .where(eq(repos.id, id))
        .returning();
      const row = updated[0];
      return row ? rowToDto(row) : null;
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
      .select({ encryptedGithubPat: repos.encryptedGithubPat })
      .from(repos)
      .where(eq(repos.id, id))
      .limit(1);
    const encrypted = rows[0]?.encryptedGithubPat;
    if (!encrypted) return null;
    return decryptSecret(encrypted, this.encryptionKey);
  }
}

/**
 * In-memory RepoStore for local development without Postgres and for unit/route tests.
 */
export class InMemoryRepoStore implements RepoStore {
  private readonly rows = new Map<string, RepoRow>();

  constructor(private readonly encryptionKey: Buffer) {}

  async list(): Promise<RepoDto[]> {
    return Array.from(this.rows.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(rowToDto);
  }

  async getById(id: string): Promise<RepoDto | null> {
    const row = this.rows.get(id);
    return row ? rowToDto(row) : null;
  }

  async getBySlug(slug: string): Promise<RepoDto | null> {
    for (const row of this.rows.values()) {
      if (row.slug === slug) return rowToDto(row);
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

    const now = new Date();
    const row: RepoRow = {
      id: randomUUID(),
      slug,
      name: input.name,
      cloneUrl: input.cloneUrl,
      defaultBranch: input.defaultBranch ?? 'main',
      encryptedGithubPat: input.githubPat
        ? encryptSecret(input.githubPat, this.encryptionKey)
        : null,
      defaultRoutingPreset: input.defaultRoutingPreset ?? null,
      homelabNamespaces: input.homelabNamespaces ?? [],
      releaseConfig: input.releaseConfig ?? {},
      createdAt: now,
      updatedAt: now,
    };

    this.rows.set(row.id, row);
    return rowToDto(row);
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
      encryptedGithubPat:
        input.githubPat !== undefined
          ? input.githubPat
            ? encryptSecret(input.githubPat, this.encryptionKey)
            : null
          : existing.encryptedGithubPat,
      updatedAt: new Date(),
    };

    this.rows.set(id, updated);
    return rowToDto(updated);
  }

  async delete(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }

  async getDecryptedGithubPat(id: string): Promise<string | null> {
    const row = this.rows.get(id);
    if (!row?.encryptedGithubPat) return null;
    return decryptSecret(row.encryptedGithubPat, this.encryptionKey);
  }
}
