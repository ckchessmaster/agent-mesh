import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from '../db/index.js';
import { githubPats } from '../db/schema.js';
import type { GitHubPatRow } from '../db/schema.js';
import { decryptSecret, encryptSecret } from '../security/crypto.js';

export const CreateGitHubPatBodySchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120),
  token: z.string().trim().min(1, 'GitHub PAT token is required'),
  isDefault: z.boolean().default(false),
});

export type CreateGitHubPatBody = z.infer<typeof CreateGitHubPatBodySchema>;

export const UpdateGitHubPatBodySchema = z.object({
  name: z.string().trim().min(1, 'Name must not be empty').max(120).optional(),
  token: z.string().trim().min(1, 'Token must not be empty').optional(),
  isDefault: z.boolean().optional(),
});

export type UpdateGitHubPatBody = z.infer<typeof UpdateGitHubPatBodySchema>;

/**
 * Public-safe GitHub PAT DTO: never leaks raw or encrypted tokens.
 */
export interface GitHubPatDto {
  id: string;
  name: string;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}

export class GitHubPatConflictError extends Error {
  readonly code = 'GITHUB_PAT_NAME_CONFLICT';
  readonly statusCode = 409;
  constructor(name: string) {
    super(`GitHub PAT named "${name}" already exists`);
    this.name = 'GitHubPatConflictError';
  }
}

export interface GitHubPatStore {
  list(): Promise<GitHubPatDto[]>;
  getById(id: string): Promise<GitHubPatDto | null>;
  getDefault(): Promise<GitHubPatDto | null>;
  create(input: CreateGitHubPatBody): Promise<GitHubPatDto>;
  update(id: string, input: UpdateGitHubPatBody): Promise<GitHubPatDto | null>;
  delete(id: string): Promise<boolean>;
  getDecryptedToken(id: string): Promise<string | null>;
  getDecryptedDefaultToken(): Promise<string | null>;
}

function rowToDto(row: GitHubPatRow): GitHubPatDto {
  return {
    id: row.id,
    name: row.name,
    isDefault: row.isDefault,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: string; cause?: { code?: string } };
  return candidate.code === '23505' || candidate.cause?.code === '23505';
}

export class DrizzleGitHubPatStore implements GitHubPatStore {
  constructor(
    private readonly db: Database,
    private readonly encryptionKey: Buffer,
  ) {}

  async list(): Promise<GitHubPatDto[]> {
    const rows = await this.db
      .select()
      .from(githubPats)
      .orderBy(desc(githubPats.isDefault), asc(githubPats.name));
    return rows.map(rowToDto);
  }

  async getById(id: string): Promise<GitHubPatDto | null> {
    const rows = await this.db
      .select()
      .from(githubPats)
      .where(eq(githubPats.id, id))
      .limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }

  async getDefault(): Promise<GitHubPatDto | null> {
    const rows = await this.db
      .select()
      .from(githubPats)
      .where(eq(githubPats.isDefault, true))
      .limit(1);
    return rows[0] ? rowToDto(rows[0]) : null;
  }

  async create(input: CreateGitHubPatBody): Promise<GitHubPatDto> {
    const id = randomUUID();
    const now = new Date();
    const encryptedToken = encryptSecret(input.token.trim(), this.encryptionKey);
    const isDefault = input.isDefault ?? false;

    try {
      const row = await this.db.transaction(async (tx) => {
        if (isDefault) {
          await tx
            .update(githubPats)
            .set({ isDefault: false, updatedAt: now })
            .where(eq(githubPats.isDefault, true));
        }

        const inserted = await tx
          .insert(githubPats)
          .values({
            id,
            name: input.name.trim(),
            encryptedToken,
            isDefault,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        const created = inserted[0];
        if (!created) {
          throw new Error('Failed to insert GitHub PAT');
        }
        return created;
      });

      return rowToDto(row);
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new GitHubPatConflictError(input.name.trim());
      }
      throw err;
    }
  }

  async update(id: string, input: UpdateGitHubPatBody): Promise<GitHubPatDto | null> {
    const now = new Date();

    try {
      const row = await this.db.transaction(async (tx) => {
        const existingRows = await tx
          .select({ id: githubPats.id })
          .from(githubPats)
          .where(eq(githubPats.id, id))
          .limit(1);
        if (!existingRows[0]) {
          return null;
        }

        if (input.isDefault === true) {
          await tx
            .update(githubPats)
            .set({ isDefault: false, updatedAt: now })
            .where(and(eq(githubPats.isDefault, true), ne(githubPats.id, id)));
        }

        const updateValues: Partial<typeof githubPats.$inferInsert> = {
          updatedAt: now,
        };
        if (input.name !== undefined) {
          updateValues.name = input.name.trim();
        }
        if (input.token !== undefined) {
          updateValues.encryptedToken = encryptSecret(input.token.trim(), this.encryptionKey);
        }
        if (input.isDefault !== undefined) {
          updateValues.isDefault = input.isDefault;
        }

        const updated = await tx
          .update(githubPats)
          .set(updateValues)
          .where(eq(githubPats.id, id))
          .returning();
        return updated[0] ?? null;
      });

      return row ? rowToDto(row) : null;
    } catch (err) {
      if (isPgUniqueViolation(err)) {
        throw new GitHubPatConflictError(input.name?.trim() ?? id);
      }
      throw err;
    }
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(githubPats)
      .where(eq(githubPats.id, id))
      .returning({ id: githubPats.id });
    return deleted.length > 0;
  }

  async getDecryptedToken(id: string): Promise<string | null> {
    const rows = await this.db
      .select({ encryptedToken: githubPats.encryptedToken })
      .from(githubPats)
      .where(eq(githubPats.id, id))
      .limit(1);
    const encrypted = rows[0]?.encryptedToken;
    if (!encrypted) return null;
    return decryptSecret(encrypted, this.encryptionKey);
  }

  async getDecryptedDefaultToken(): Promise<string | null> {
    const rows = await this.db
      .select({ encryptedToken: githubPats.encryptedToken })
      .from(githubPats)
      .where(eq(githubPats.isDefault, true))
      .limit(1);
    const encrypted = rows[0]?.encryptedToken;
    if (!encrypted) return null;
    return decryptSecret(encrypted, this.encryptionKey);
  }
}

export class InMemoryGitHubPatStore implements GitHubPatStore {
  private readonly rows = new Map<string, GitHubPatRow>();

  constructor(private readonly encryptionKey: Buffer) {}

  async list(): Promise<GitHubPatDto[]> {
    return Array.from(this.rows.values())
      .sort((a, b) => {
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map(rowToDto);
  }

  async getById(id: string): Promise<GitHubPatDto | null> {
    const row = this.rows.get(id);
    return row ? rowToDto(row) : null;
  }

  async getDefault(): Promise<GitHubPatDto | null> {
    for (const row of this.rows.values()) {
      if (row.isDefault) return rowToDto(row);
    }
    return null;
  }

  async create(input: CreateGitHubPatBody): Promise<GitHubPatDto> {
    const name = input.name.trim();
    for (const existing of this.rows.values()) {
      if (existing.name === name) {
        throw new GitHubPatConflictError(name);
      }
    }

    const now = new Date();
    const isDefault = input.isDefault ?? false;
    if (isDefault) {
      for (const [id, existing] of this.rows.entries()) {
        if (existing.isDefault) {
          this.rows.set(id, { ...existing, isDefault: false, updatedAt: now });
        }
      }
    }

    const row: GitHubPatRow = {
      id: randomUUID(),
      name,
      encryptedToken: encryptSecret(input.token.trim(), this.encryptionKey),
      isDefault,
      createdAt: now,
      updatedAt: now,
    };

    this.rows.set(row.id, row);
    return rowToDto(row);
  }

  async update(id: string, input: UpdateGitHubPatBody): Promise<GitHubPatDto | null> {
    const existing = this.rows.get(id);
    if (!existing) return null;

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    if (nextName !== existing.name) {
      for (const other of this.rows.values()) {
        if (other.id !== id && other.name === nextName) {
          throw new GitHubPatConflictError(nextName);
        }
      }
    }

    const now = new Date();
    if (input.isDefault === true) {
      for (const [otherId, other] of this.rows.entries()) {
        if (otherId !== id && other.isDefault) {
          this.rows.set(otherId, { ...other, isDefault: false, updatedAt: now });
        }
      }
    }

    const updated: GitHubPatRow = {
      ...existing,
      name: nextName,
      encryptedToken:
        input.token !== undefined
          ? encryptSecret(input.token.trim(), this.encryptionKey)
          : existing.encryptedToken,
      isDefault: input.isDefault !== undefined ? input.isDefault : existing.isDefault,
      updatedAt: now,
    };

    this.rows.set(id, updated);
    return rowToDto(updated);
  }

  async delete(id: string): Promise<boolean> {
    return this.rows.delete(id);
  }

  async getDecryptedToken(id: string): Promise<string | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    return decryptSecret(row.encryptedToken, this.encryptionKey);
  }

  async getDecryptedDefaultToken(): Promise<string | null> {
    for (const row of this.rows.values()) {
      if (row.isDefault) {
        return decryptSecret(row.encryptedToken, this.encryptionKey);
      }
    }
    return null;
  }
}
