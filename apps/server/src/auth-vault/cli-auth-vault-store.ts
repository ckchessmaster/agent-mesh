import { randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import {
  validateAuthVaultBundleFiles,
  type AipSessionInvalidReason,
  type AuthVaultBundleFile,
  type AuthVaultBundleMetadata,
  type AuthVaultBundlePayload,
  type AuthVaultScopeType,
} from '@agentmesh/shared';
import type { Database } from '../db/index.js';
import { cliAuthBundles } from '../db/schema.js';
import type { CliAuthBundleRow } from '../db/schema.js';
import { decryptJson, encryptJson } from '../security/crypto.js';

export class InvalidAuthVaultBundleError extends Error {
  readonly file: string;
  readonly reason: AipSessionInvalidReason;
  readonly detail: string;

  constructor(params: { file: string; reason: AipSessionInvalidReason; detail: string }) {
    super(`Invalid auth bundle (${params.file}): ${params.detail}`);
    this.name = 'InvalidAuthVaultBundleError';
    this.file = params.file;
    this.reason = params.reason;
    this.detail = params.detail;
  }
}

function assertValidBundleFiles(input: UpsertCliAuthBundleInput): void {
  const validation = validateAuthVaultBundleFiles({
    scopeType: input.scopeType,
    scopeKey: input.scopeKey,
    files: input.files,
  });
  if (!validation.valid) {
    throw new InvalidAuthVaultBundleError({
      file: validation.file,
      reason: validation.reason,
      detail: validation.detail,
    });
  }
}

export interface UpsertCliAuthBundleInput {
  scopeType: AuthVaultScopeType;
  scopeKey: string;
  cliProfile?: string | null;
  contentHash: string;
  files: AuthVaultBundleFile[];
  sourceRunnerId?: string | null;
  sourcePlatform?: string | null;
  accountHint?: string | null;
  /** Optimistic CAS: when provided and `!force`, reject if stored version !== expectedVersion. */
  expectedVersion?: number | null;
  /** Force overwrite regardless of version (used for explicit user `login` and `capture`). */
  force?: boolean;
}

export interface UpsertCliAuthBundleResult {
  metadata: AuthVaultBundleMetadata;
  changed: boolean;
  rejectedReason?: 'stale_version' | null;
}

export interface CliAuthVaultStore {
  listMetadata(): Promise<AuthVaultBundleMetadata[]>;
  getMetadataById(id: string): Promise<AuthVaultBundleMetadata | null>;
  getMetadataByScope(
    scopeType: AuthVaultScopeType,
    scopeKey: string,
    cliProfile?: string | null,
  ): Promise<AuthVaultBundleMetadata | null>;
  getDecryptedBundle(
    scopeType: AuthVaultScopeType,
    scopeKey: string,
    cliProfile?: string | null,
  ): Promise<AuthVaultBundlePayload | null>;
  listDecryptedBundles(): Promise<AuthVaultBundlePayload[]>;
  upsertBundle(input: UpsertCliAuthBundleInput): Promise<UpsertCliAuthBundleResult>;
  deleteBundle(id: string): Promise<AuthVaultBundleMetadata | null>;
}

interface EncryptedVaultPayload {
  files: AuthVaultBundleFile[];
}

function normalizeProfile(cliProfile?: string | null): string {
  return cliProfile?.trim() ?? '';
}

function scopeCompositeKey(
  scopeType: AuthVaultScopeType,
  scopeKey: string,
  cliProfile?: string | null,
): string {
  return `${scopeType}:${scopeKey}:${normalizeProfile(cliProfile)}`;
}

function rowToMetadata(row: CliAuthBundleRow): AuthVaultBundleMetadata {
  return {
    id: row.id,
    scopeType: row.scopeType,
    scopeKey: row.scopeKey,
    cliProfile: row.cliProfile,
    contentHash: row.contentHash,
    version: row.version,
    sourceRunnerId: row.sourceRunnerId ?? null,
    sourcePlatform: row.sourcePlatform ?? null,
    accountHint: row.accountHint ?? null,
    fileCount: row.fileCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export class DrizzleCliAuthVaultStore implements CliAuthVaultStore {
  constructor(
    private readonly db: Database,
    private readonly encryptionKey: Buffer,
  ) {}

  async listMetadata(): Promise<AuthVaultBundleMetadata[]> {
    const rows = await this.db
      .select()
      .from(cliAuthBundles)
      .orderBy(asc(cliAuthBundles.scopeType), asc(cliAuthBundles.scopeKey), asc(cliAuthBundles.cliProfile));
    return rows.map(rowToMetadata);
  }

  async getMetadataById(id: string): Promise<AuthVaultBundleMetadata | null> {
    const rows = await this.db
      .select()
      .from(cliAuthBundles)
      .where(eq(cliAuthBundles.id, id))
      .limit(1);
    return rows[0] ? rowToMetadata(rows[0]) : null;
  }

  async getMetadataByScope(
    scopeType: AuthVaultScopeType,
    scopeKey: string,
    cliProfile?: string | null,
  ): Promise<AuthVaultBundleMetadata | null> {
    const profile = normalizeProfile(cliProfile);
    const rows = await this.db
      .select()
      .from(cliAuthBundles)
      .where(
        and(
          eq(cliAuthBundles.scopeType, scopeType),
          eq(cliAuthBundles.scopeKey, scopeKey),
          eq(cliAuthBundles.cliProfile, profile),
        ),
      )
      .limit(1);
    return rows[0] ? rowToMetadata(rows[0]) : null;
  }

  async getDecryptedBundle(
    scopeType: AuthVaultScopeType,
    scopeKey: string,
    cliProfile?: string | null,
  ): Promise<AuthVaultBundlePayload | null> {
    const profile = normalizeProfile(cliProfile);
    const rows = await this.db
      .select()
      .from(cliAuthBundles)
      .where(
        and(
          eq(cliAuthBundles.scopeType, scopeType),
          eq(cliAuthBundles.scopeKey, scopeKey),
          eq(cliAuthBundles.cliProfile, profile),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    const decrypted = decryptJson<EncryptedVaultPayload>(row.encryptedBundle, this.encryptionKey);
    return {
      scopeType: row.scopeType,
      scopeKey: row.scopeKey,
      cliProfile: row.cliProfile,
      contentHash: row.contentHash,
      version: row.version,
      accountHint: row.accountHint ?? null,
      files: decrypted.files ?? [],
    };
  }

  async listDecryptedBundles(): Promise<AuthVaultBundlePayload[]> {
    const rows = await this.db
      .select()
      .from(cliAuthBundles)
      .orderBy(asc(cliAuthBundles.scopeType), asc(cliAuthBundles.scopeKey), asc(cliAuthBundles.cliProfile));
    return rows.map((row) => {
      const decrypted = decryptJson<EncryptedVaultPayload>(row.encryptedBundle, this.encryptionKey);
      return {
        scopeType: row.scopeType,
        scopeKey: row.scopeKey,
        cliProfile: row.cliProfile,
        contentHash: row.contentHash,
        version: row.version,
        accountHint: row.accountHint ?? null,
        files: decrypted.files ?? [],
      };
    });
  }

  async upsertBundle(input: UpsertCliAuthBundleInput): Promise<UpsertCliAuthBundleResult> {
    assertValidBundleFiles(input);
    const profile = normalizeProfile(input.cliProfile);
    const now = new Date();
    const existingRows = await this.db
      .select()
      .from(cliAuthBundles)
      .where(
        and(
          eq(cliAuthBundles.scopeType, input.scopeType),
          eq(cliAuthBundles.scopeKey, input.scopeKey),
          eq(cliAuthBundles.cliProfile, profile),
        ),
      )
      .limit(1);
    const existing = existingRows[0];

    if (existing && existing.contentHash === input.contentHash) {
      return { metadata: rowToMetadata(existing), changed: false, rejectedReason: null };
    }

    if (
      existing &&
      !input.force &&
      input.expectedVersion !== undefined &&
      input.expectedVersion !== null &&
      input.expectedVersion !== existing.version
    ) {
      return {
        metadata: rowToMetadata(existing),
        changed: false,
        rejectedReason: 'stale_version',
      };
    }

    const encryptedBundle = encryptJson<EncryptedVaultPayload>(
      { files: input.files },
      this.encryptionKey,
    );

    if (existing) {
      const whereClause = input.force
        ? eq(cliAuthBundles.id, existing.id)
        : and(eq(cliAuthBundles.id, existing.id), eq(cliAuthBundles.version, existing.version));
      const updated = await this.db
        .update(cliAuthBundles)
        .set({
          encryptedBundle,
          contentHash: input.contentHash,
          version: existing.version + 1,
          sourceRunnerId: input.sourceRunnerId ?? existing.sourceRunnerId,
          sourcePlatform: input.sourcePlatform ?? existing.sourcePlatform,
          accountHint: input.accountHint !== undefined ? input.accountHint : existing.accountHint,
          fileCount: input.files.length,
          updatedAt: now,
        })
        .where(whereClause)
        .returning();
      if (!updated[0]) {
        const latest = await this.getMetadataById(existing.id);
        return {
          metadata: latest ?? rowToMetadata(existing),
          changed: false,
          rejectedReason: 'stale_version',
        };
      }
      return { metadata: rowToMetadata(updated[0]!), changed: true, rejectedReason: null };
    }

    const inserted = await this.db
      .insert(cliAuthBundles)
      .values({
        id: randomUUID(),
        scopeType: input.scopeType,
        scopeKey: input.scopeKey,
        cliProfile: profile,
        encryptedBundle,
        contentHash: input.contentHash,
        version: 1,
        sourceRunnerId: input.sourceRunnerId ?? null,
        sourcePlatform: input.sourcePlatform ?? null,
        accountHint: input.accountHint ?? null,
        fileCount: input.files.length,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    return { metadata: rowToMetadata(inserted[0]!), changed: true };
  }

  async deleteBundle(id: string): Promise<AuthVaultBundleMetadata | null> {
    const deleted = await this.db
      .delete(cliAuthBundles)
      .where(eq(cliAuthBundles.id, id))
      .returning();
    return deleted[0] ? rowToMetadata(deleted[0]) : null;
  }
}

export class InMemoryCliAuthVaultStore implements CliAuthVaultStore {
  private readonly rows = new Map<string, CliAuthBundleRow>();
  private readonly encryptionKey: Buffer;

  constructor(encryptionKey?: Buffer) {
    this.encryptionKey = encryptionKey ?? Buffer.alloc(32, 7);
  }

  async listMetadata(): Promise<AuthVaultBundleMetadata[]> {
    return Array.from(this.rows.values())
      .map(rowToMetadata)
      .sort((a, b) =>
        `${a.scopeType}:${a.scopeKey}:${a.cliProfile}`.localeCompare(
          `${b.scopeType}:${b.scopeKey}:${b.cliProfile}`,
        ),
      );
  }

  async getMetadataById(id: string): Promise<AuthVaultBundleMetadata | null> {
    const row = this.rows.get(id);
    return row ? rowToMetadata(row) : null;
  }

  async getMetadataByScope(
    scopeType: AuthVaultScopeType,
    scopeKey: string,
    cliProfile?: string | null,
  ): Promise<AuthVaultBundleMetadata | null> {
    const targetKey = scopeCompositeKey(scopeType, scopeKey, cliProfile);
    for (const row of this.rows.values()) {
      if (scopeCompositeKey(row.scopeType, row.scopeKey, row.cliProfile) === targetKey) {
        return rowToMetadata(row);
      }
    }
    return null;
  }

  async getDecryptedBundle(
    scopeType: AuthVaultScopeType,
    scopeKey: string,
    cliProfile?: string | null,
  ): Promise<AuthVaultBundlePayload | null> {
    const targetKey = scopeCompositeKey(scopeType, scopeKey, cliProfile);
    for (const row of this.rows.values()) {
      if (scopeCompositeKey(row.scopeType, row.scopeKey, row.cliProfile) === targetKey) {
        const decrypted = decryptJson<EncryptedVaultPayload>(row.encryptedBundle, this.encryptionKey);
        return {
          scopeType: row.scopeType,
          scopeKey: row.scopeKey,
          cliProfile: row.cliProfile,
          contentHash: row.contentHash,
          version: row.version,
          accountHint: row.accountHint ?? null,
          files: decrypted.files ?? [],
        };
      }
    }
    return null;
  }

  async listDecryptedBundles(): Promise<AuthVaultBundlePayload[]> {
    const out: AuthVaultBundlePayload[] = [];
    for (const row of this.rows.values()) {
      const decrypted = decryptJson<EncryptedVaultPayload>(row.encryptedBundle, this.encryptionKey);
      out.push({
        scopeType: row.scopeType,
        scopeKey: row.scopeKey,
        cliProfile: row.cliProfile,
        contentHash: row.contentHash,
        version: row.version,
        accountHint: row.accountHint ?? null,
        files: decrypted.files ?? [],
      });
    }
    return out;
  }

  async upsertBundle(input: UpsertCliAuthBundleInput): Promise<UpsertCliAuthBundleResult> {
    assertValidBundleFiles(input);
    const profile = normalizeProfile(input.cliProfile);
    const targetKey = scopeCompositeKey(input.scopeType, input.scopeKey, profile);
    const now = new Date();

    let existing: CliAuthBundleRow | undefined;
    for (const row of this.rows.values()) {
      if (scopeCompositeKey(row.scopeType, row.scopeKey, row.cliProfile) === targetKey) {
        existing = row;
        break;
      }
    }

    if (existing && existing.contentHash === input.contentHash) {
      return { metadata: rowToMetadata(existing), changed: false, rejectedReason: null };
    }

    if (
      existing &&
      !input.force &&
      input.expectedVersion !== undefined &&
      input.expectedVersion !== null &&
      input.expectedVersion !== existing.version
    ) {
      return {
        metadata: rowToMetadata(existing),
        changed: false,
        rejectedReason: 'stale_version',
      };
    }

    const encryptedBundle = encryptJson<EncryptedVaultPayload>(
      { files: input.files },
      this.encryptionKey,
    );

    if (existing) {
      const updated: CliAuthBundleRow = {
        ...existing,
        encryptedBundle,
        contentHash: input.contentHash,
        version: existing.version + 1,
        sourceRunnerId: input.sourceRunnerId ?? existing.sourceRunnerId,
        sourcePlatform: input.sourcePlatform ?? existing.sourcePlatform,
        accountHint: input.accountHint !== undefined ? input.accountHint : existing.accountHint,
        fileCount: input.files.length,
        updatedAt: now,
      };
      this.rows.set(existing.id, updated);
      return { metadata: rowToMetadata(updated), changed: true, rejectedReason: null };
    }

    const id = randomUUID();
    const created: CliAuthBundleRow = {
      id,
      scopeType: input.scopeType,
      scopeKey: input.scopeKey,
      cliProfile: profile,
      encryptedBundle,
      contentHash: input.contentHash,
      version: 1,
      sourceRunnerId: input.sourceRunnerId ?? null,
      sourcePlatform: input.sourcePlatform ?? null,
      accountHint: input.accountHint ?? null,
      fileCount: input.files.length,
      createdAt: now,
      updatedAt: now,
    };
    this.rows.set(id, created);
    return { metadata: rowToMetadata(created), changed: true };
  }

  async deleteBundle(id: string): Promise<AuthVaultBundleMetadata | null> {
    const existing = this.rows.get(id);
    if (!existing) return null;
    this.rows.delete(id);
    return rowToMetadata(existing);
  }
}
