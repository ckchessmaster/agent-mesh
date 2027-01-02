import { randomUUID } from 'node:crypto';
import type { ArtifactKind, ProjectLink } from '@agentmesh/shared';
import { normalizeRunnerTarget } from '@agentmesh/shared';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import {
  projectArtifacts,
  projectEnvVars,
  projectFiles,
  projectRepos,
  projects,
} from '../db/schema.js';
import type {
  ProjectArtifactRow,
  ProjectEnvVarRow,
  ProjectFileRow,
  ProjectRepoRow,
  ProjectRow,
} from '../db/schema.js';
import { decryptSecret, encryptSecret } from '../security/crypto.js';
import { stripNullBytes } from '../sessions/session-store.js';
import { buildAttachmentUrl } from '../storage/s3.js';

export interface ProjectDto {
  id: string;
  slug: string;
  name: string;
  description: string;
  icon: string;
  color: string;
  instructions: string;
  links: ProjectLink[];
  defaultRoutingPreset: string | null;
  homelabNamespaces: string[];
  requiredLabels: string[];
  /** Default runner target for sessions created in this project (`null` = Auto). */
  preferredRunner: string | null;
  useWorktrees: boolean;
  securityScanEnabled: boolean;
  ephemeralDbEnabled: boolean;
  ephemeralDbEnvVar: string;
  pinned: boolean;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectRepoLinkDto {
  projectId: string;
  repoId: string;
  isPrimary: boolean;
  createdAt: string;
}

export interface ProjectFileDto {
  id: string;
  projectId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storageKey: string;
  url: string;
  sha256: string | null;
  createdAt: string;
}

export interface ProjectArtifactDto {
  id: string;
  projectId: string;
  name: string;
  kind: ArtifactKind;
  content: string;
  version: number;
  sourceSessionId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectEnvVarDto {
  id: string;
  projectId: string;
  key: string;
  isSecret: boolean;
  description: string | null;
  hasValue: boolean;
  valuePreview: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateProjectInput {
  id?: string;
  name: string;
  slug?: string;
  description?: string;
  icon?: string;
  color?: string;
  instructions?: string;
  links?: ProjectLink[];
  defaultRoutingPreset?: string | null;
  homelabNamespaces?: string[];
  requiredLabels?: string[];
  preferredRunner?: string | null;
  useWorktrees?: boolean;
  securityScanEnabled?: boolean;
  ephemeralDbEnabled?: boolean;
  ephemeralDbEnvVar?: string;
  repoIds?: string[];
}

export interface UpdateProjectInput {
  name?: string;
  slug?: string;
  description?: string;
  icon?: string;
  color?: string;
  instructions?: string;
  links?: ProjectLink[];
  defaultRoutingPreset?: string | null;
  homelabNamespaces?: string[];
  requiredLabels?: string[];
  preferredRunner?: string | null;
  useWorktrees?: boolean;
  securityScanEnabled?: boolean;
  ephemeralDbEnabled?: boolean;
  ephemeralDbEnvVar?: string;
  pinned?: boolean;
  archivedAt?: string | null;
}

export interface CreateProjectFileInput {
  id?: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  storageKey: string;
  sha256?: string | null;
}

export interface UpsertProjectArtifactInput {
  kind?: ArtifactKind;
  content: string;
  sourceSessionId?: string | null;
}

export interface UpsertProjectEnvVarInput {
  key: string;
  value: string;
  isSecret?: boolean;
  description?: string | null;
}

export class ProjectSlugConflictError extends Error {
  readonly code = 'PROJECT_SLUG_CONFLICT';
  readonly statusCode = 409;
  constructor(slug: string) {
    super(`Project with slug "${slug}" already exists`);
    this.name = 'ProjectSlugConflictError';
  }
}

export interface ProjectStore {
  list(): Promise<ProjectDto[]>;
  getById(id: string): Promise<ProjectDto | null>;
  getBySlug(slug: string): Promise<ProjectDto | null>;
  create(input: CreateProjectInput): Promise<ProjectDto>;
  update(id: string, input: UpdateProjectInput): Promise<ProjectDto | null>;
  delete(id: string): Promise<boolean>;

  listLinkedRepoIds(projectId: string): Promise<string[]>;
  listRepoLinks(projectId: string): Promise<ProjectRepoLinkDto[]>;
  listAllRepoLinks(): Promise<ProjectRepoLinkDto[]>;
  linkRepo(projectId: string, repoId: string, isPrimary?: boolean): Promise<ProjectRepoLinkDto>;
  unlinkRepo(projectId: string, repoId: string): Promise<boolean>;

  listFiles(projectId: string): Promise<ProjectFileDto[]>;
  getFile(projectId: string, fileId: string): Promise<ProjectFileDto | null>;
  createFile(projectId: string, input: CreateProjectFileInput): Promise<ProjectFileDto>;
  deleteFile(projectId: string, fileId: string): Promise<boolean>;

  listArtifacts(projectId: string): Promise<ProjectArtifactDto[]>;
  getArtifactById(projectId: string, artifactId: string): Promise<ProjectArtifactDto | null>;
  getArtifactByName(projectId: string, name: string): Promise<ProjectArtifactDto | null>;
  upsertArtifact(
    projectId: string,
    name: string,
    input: UpsertProjectArtifactInput,
  ): Promise<ProjectArtifactDto>;
  deleteArtifact(projectId: string, artifactId: string): Promise<boolean>;

  listEnvVars(projectId: string): Promise<ProjectEnvVarDto[]>;
  upsertEnvVar(projectId: string, input: UpsertProjectEnvVarInput): Promise<ProjectEnvVarDto>;
  deleteEnvVar(projectId: string, key: string): Promise<boolean>;
  getDecryptedEnvVars(projectId: string, keys?: string[]): Promise<Record<string, string>>;
}

export function slugifyProjectName(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `project-${randomUUID().slice(0, 8)}`;
}

export function normalizeProjectLabels(labels?: readonly string[]): string[] {
  if (!labels || labels.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of labels) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function projectRowToDto(row: ProjectRow): ProjectDto {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    icon: row.icon,
    color: row.color,
    instructions: row.instructions,
    links: row.links ?? [],
    defaultRoutingPreset: row.defaultRoutingPreset ?? null,
    homelabNamespaces: row.homelabNamespaces ?? [],
    requiredLabels: normalizeProjectLabels(row.requiredLabels),
    preferredRunner: normalizeRunnerTarget(row.preferredRunner),
    useWorktrees: row.useWorktrees ?? true,
    securityScanEnabled: row.securityScanEnabled ?? false,
    ephemeralDbEnabled: row.ephemeralDbEnabled ?? false,
    ephemeralDbEnvVar: row.ephemeralDbEnvVar ?? 'TEST_DATABASE_URL',
    pinned: row.pinned,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function repoLinkRowToDto(row: ProjectRepoRow): ProjectRepoLinkDto {
  return {
    projectId: row.projectId,
    repoId: row.repoId,
    isPrimary: row.isPrimary,
    createdAt: row.createdAt.toISOString(),
  };
}

function fileRowToDto(row: ProjectFileRow): ProjectFileDto {
  return {
    id: row.id,
    projectId: row.projectId,
    filename: row.filename,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    storageKey: row.storageKey,
    url: buildAttachmentUrl(row.storageKey),
    sha256: row.sha256 ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function artifactRowToDto(row: ProjectArtifactRow): ProjectArtifactDto {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.name,
    kind: row.kind,
    content: row.content,
    version: row.version,
    sourceSessionId: row.sourceSessionId ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function envVarRowToDto(row: ProjectEnvVarRow, masterKey: Buffer): ProjectEnvVarDto {
  let valuePreview: string | null = null;
  if (!row.isSecret) {
    try {
      valuePreview = decryptSecret(row.encryptedValue, masterKey);
    } catch {
      valuePreview = null;
    }
  }
  return {
    id: row.id,
    projectId: row.projectId,
    key: row.key,
    isSecret: row.isSecret,
    description: row.description ?? null,
    hasValue: Boolean(row.encryptedValue),
    valuePreview,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function inferProjectArtifactKind(name: string): ArtifactKind {
  const lower = name.toLowerCase();
  if (lower.includes('spec')) return 'spec';
  if (lower.includes('plan')) return 'plan';
  if (lower.includes('handoff')) return 'handoff_brief';
  if (lower.includes('diff')) return 'diff';
  if (lower.includes('qa')) return 'qa_report';
  if (lower.includes('release')) return 'release_notes';
  if (
    lower.includes('screenshot') ||
    lower.endsWith('.png') ||
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.webp')
  ) {
    return 'screenshot';
  }
  return 'custom';
}

export function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  // drizzle-orm >= 0.44 wraps driver errors in DrizzleQueryError, moving the
  // pg SQLSTATE onto `err.cause.code` — check both (matches repo-service.ts).
  const candidate = err as { code?: unknown; cause?: { code?: unknown } };
  return candidate.code === '23505' || candidate.cause?.code === '23505';
}

export class DrizzleProjectStore implements ProjectStore {
  constructor(
    private readonly db: Database,
    private readonly masterKey: Buffer,
  ) {}

  async list(): Promise<ProjectDto[]> {
    const rows = await this.db
      .select()
      .from(projects)
      .orderBy(desc(projects.pinned), asc(projects.name));
    return rows.map(projectRowToDto);
  }

  async getById(id: string): Promise<ProjectDto | null> {
    const rows = await this.db.select().from(projects).where(eq(projects.id, id)).limit(1);
    return rows[0] ? projectRowToDto(rows[0]) : null;
  }

  async getBySlug(slug: string): Promise<ProjectDto | null> {
    const rows = await this.db.select().from(projects).where(eq(projects.slug, slug)).limit(1);
    return rows[0] ? projectRowToDto(rows[0]) : null;
  }

  async create(input: CreateProjectInput): Promise<ProjectDto> {
    const id = input.id ?? randomUUID();
    const slug = (input.slug?.trim() || slugifyProjectName(input.name)).toLowerCase();
    const now = new Date();

    let inserted: ProjectRow[];
    try {
      inserted = await this.db
        .insert(projects)
        .values({
          id,
          slug,
          name: input.name.trim(),
          description: input.description ?? '',
          icon: input.icon ?? 'folder',
          color: input.color ?? '#6366f1',
          instructions: input.instructions ?? '',
          links: input.links ?? [],
          defaultRoutingPreset: input.defaultRoutingPreset ?? null,
          homelabNamespaces: input.homelabNamespaces ?? [],
          requiredLabels: normalizeProjectLabels(input.requiredLabels),
          preferredRunner: normalizeRunnerTarget(input.preferredRunner),
          useWorktrees: input.useWorktrees ?? true,
          securityScanEnabled: input.securityScanEnabled ?? false,
          ephemeralDbEnabled: input.ephemeralDbEnabled ?? false,
          ephemeralDbEnvVar: input.ephemeralDbEnvVar ?? 'TEST_DATABASE_URL',
          pinned: false,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ProjectSlugConflictError(slug);
      }
      throw err;
    }

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to create project');
    }

    if (input.repoIds && input.repoIds.length > 0) {
      for (let i = 0; i < input.repoIds.length; i += 1) {
        await this.linkRepo(row.id, input.repoIds[i]!, i === 0);
      }
    }

    return projectRowToDto(row);
  }

  async update(id: string, input: UpdateProjectInput): Promise<ProjectDto | null> {
    const patch: Partial<typeof projects.$inferInsert> = {
      updatedAt: new Date(),
    };
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.slug !== undefined) patch.slug = input.slug.trim().toLowerCase();
    if (input.description !== undefined) patch.description = input.description;
    if (input.icon !== undefined) patch.icon = input.icon;
    if (input.color !== undefined) patch.color = input.color;
    if (input.instructions !== undefined) patch.instructions = input.instructions;
    if (input.links !== undefined) patch.links = input.links;
    if (input.defaultRoutingPreset !== undefined) {
      patch.defaultRoutingPreset = input.defaultRoutingPreset;
    }
    if (input.homelabNamespaces !== undefined) patch.homelabNamespaces = input.homelabNamespaces;
    if (input.requiredLabels !== undefined) {
      patch.requiredLabels = normalizeProjectLabels(input.requiredLabels);
    }
    if (input.preferredRunner !== undefined) {
      patch.preferredRunner = normalizeRunnerTarget(input.preferredRunner);
    }
    if (input.useWorktrees !== undefined) patch.useWorktrees = input.useWorktrees;
    if (input.securityScanEnabled !== undefined) {
      patch.securityScanEnabled = input.securityScanEnabled;
    }
    if (input.ephemeralDbEnabled !== undefined) {
      patch.ephemeralDbEnabled = input.ephemeralDbEnabled;
    }
    if (input.ephemeralDbEnvVar !== undefined) {
      patch.ephemeralDbEnvVar = input.ephemeralDbEnvVar;
    }
    if (input.pinned !== undefined) patch.pinned = input.pinned;
    if (input.archivedAt !== undefined) {
      patch.archivedAt = input.archivedAt ? new Date(input.archivedAt) : null;
    }

    let updated: ProjectRow[];
    try {
      updated = await this.db
        .update(projects)
        .set(patch)
        .where(eq(projects.id, id))
        .returning();
    } catch (err) {
      if (isUniqueViolation(err) && patch.slug) {
        throw new ProjectSlugConflictError(patch.slug);
      }
      throw err;
    }

    return updated[0] ? projectRowToDto(updated[0]) : null;
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(projects)
      .where(eq(projects.id, id))
      .returning({ id: projects.id });
    return deleted.length > 0;
  }

  async listLinkedRepoIds(projectId: string): Promise<string[]> {
    const links = await this.listRepoLinks(projectId);
    return links.map((l) => l.repoId);
  }

  async listRepoLinks(projectId: string): Promise<ProjectRepoLinkDto[]> {
    const rows = await this.db
      .select()
      .from(projectRepos)
      .where(eq(projectRepos.projectId, projectId))
      .orderBy(desc(projectRepos.isPrimary), asc(projectRepos.createdAt));
    return rows.map(repoLinkRowToDto);
  }

  async listAllRepoLinks(): Promise<ProjectRepoLinkDto[]> {
    const rows = await this.db
      .select()
      .from(projectRepos)
      .orderBy(desc(projectRepos.isPrimary), asc(projectRepos.createdAt));
    return rows.map(repoLinkRowToDto);
  }

  async linkRepo(
    projectId: string,
    repoId: string,
    isPrimary = false,
  ): Promise<ProjectRepoLinkDto> {
    if (isPrimary) {
      await this.db
        .update(projectRepos)
        .set({ isPrimary: false })
        .where(eq(projectRepos.projectId, projectId));
    }

    const rows = await this.db
      .insert(projectRepos)
      .values({
        projectId,
        repoId,
        isPrimary,
        createdAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [projectRepos.projectId, projectRepos.repoId],
        set: { isPrimary },
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to link repository to project');
    }
    return repoLinkRowToDto(row);
  }

  async unlinkRepo(projectId: string, repoId: string): Promise<boolean> {
    const deleted = await this.db
      .delete(projectRepos)
      .where(and(eq(projectRepos.projectId, projectId), eq(projectRepos.repoId, repoId)))
      .returning({ repoId: projectRepos.repoId });
    return deleted.length > 0;
  }

  async listFiles(projectId: string): Promise<ProjectFileDto[]> {
    const rows = await this.db
      .select()
      .from(projectFiles)
      .where(eq(projectFiles.projectId, projectId))
      .orderBy(desc(projectFiles.createdAt));
    return rows.map(fileRowToDto);
  }

  async getFile(projectId: string, fileId: string): Promise<ProjectFileDto | null> {
    const rows = await this.db
      .select()
      .from(projectFiles)
      .where(and(eq(projectFiles.projectId, projectId), eq(projectFiles.id, fileId)))
      .limit(1);
    return rows[0] ? fileRowToDto(rows[0]) : null;
  }

  async createFile(projectId: string, input: CreateProjectFileInput): Promise<ProjectFileDto> {
    const inserted = await this.db
      .insert(projectFiles)
      .values({
        id: input.id ?? randomUUID(),
        projectId,
        filename: input.filename,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        storageKey: input.storageKey,
        sha256: input.sha256 ?? null,
        createdAt: new Date(),
      })
      .returning();
    const row = inserted[0];
    if (!row) throw new Error('Failed to create project file');
    return fileRowToDto(row);
  }

  async deleteFile(projectId: string, fileId: string): Promise<boolean> {
    const deleted = await this.db
      .delete(projectFiles)
      .where(and(eq(projectFiles.projectId, projectId), eq(projectFiles.id, fileId)))
      .returning({ id: projectFiles.id });
    return deleted.length > 0;
  }

  async listArtifacts(projectId: string): Promise<ProjectArtifactDto[]> {
    const rows = await this.db
      .select()
      .from(projectArtifacts)
      .where(eq(projectArtifacts.projectId, projectId))
      .orderBy(asc(projectArtifacts.name));
    return rows.map(artifactRowToDto);
  }

  async getArtifactById(projectId: string, artifactId: string): Promise<ProjectArtifactDto | null> {
    const rows = await this.db
      .select()
      .from(projectArtifacts)
      .where(and(eq(projectArtifacts.projectId, projectId), eq(projectArtifacts.id, artifactId)))
      .limit(1);
    return rows[0] ? artifactRowToDto(rows[0]) : null;
  }

  async getArtifactByName(projectId: string, name: string): Promise<ProjectArtifactDto | null> {
    const rows = await this.db
      .select()
      .from(projectArtifacts)
      .where(and(eq(projectArtifacts.projectId, projectId), eq(projectArtifacts.name, name)))
      .limit(1);
    return rows[0] ? artifactRowToDto(rows[0]) : null;
  }

  async upsertArtifact(
    projectId: string,
    name: string,
    input: UpsertProjectArtifactInput,
  ): Promise<ProjectArtifactDto> {
    const cleanName = stripNullBytes(name);
    const cleanContent = stripNullBytes(input.content);
    const existing = await this.getArtifactByName(projectId, cleanName);
    const nextVersion = existing ? existing.version + 1 : 1;
    const kind = input.kind ?? existing?.kind ?? inferProjectArtifactKind(cleanName);
    const sourceSessionId =
      input.sourceSessionId !== undefined
        ? input.sourceSessionId
        : existing?.sourceSessionId ?? null;
    const now = new Date();

    const rows = await this.db
      .insert(projectArtifacts)
      .values({
        id: existing?.id ?? randomUUID(),
        projectId,
        name: cleanName,
        kind,
        content: cleanContent,
        version: nextVersion,
        sourceSessionId,
        createdAt: existing ? new Date(existing.createdAt) : now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [projectArtifacts.projectId, projectArtifacts.name],
        set: {
          kind,
          content: cleanContent,
          version: nextVersion,
          sourceSessionId,
          updatedAt: now,
        },
      })
      .returning();

    const row = rows[0];
    if (!row) throw new Error('Failed to upsert project artifact');
    return artifactRowToDto(row);
  }

  async deleteArtifact(projectId: string, artifactId: string): Promise<boolean> {
    const deleted = await this.db
      .delete(projectArtifacts)
      .where(and(eq(projectArtifacts.projectId, projectId), eq(projectArtifacts.id, artifactId)))
      .returning({ id: projectArtifacts.id });
    return deleted.length > 0;
  }

  async listEnvVars(projectId: string): Promise<ProjectEnvVarDto[]> {
    const rows = await this.db
      .select()
      .from(projectEnvVars)
      .where(eq(projectEnvVars.projectId, projectId))
      .orderBy(asc(projectEnvVars.key));
    return rows.map((r) => envVarRowToDto(r, this.masterKey));
  }

  async upsertEnvVar(
    projectId: string,
    input: UpsertProjectEnvVarInput,
  ): Promise<ProjectEnvVarDto> {
    const key = input.key.trim();
    const isSecret = input.isSecret ?? true;
    const encryptedValue = encryptSecret(input.value, this.masterKey);
    const now = new Date();

    const rows = await this.db
      .insert(projectEnvVars)
      .values({
        id: randomUUID(),
        projectId,
        key,
        encryptedValue,
        isSecret,
        description: input.description ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [projectEnvVars.projectId, projectEnvVars.key],
        set: {
          encryptedValue,
          isSecret,
          description: input.description ?? null,
          updatedAt: now,
        },
      })
      .returning();

    const row = rows[0];
    if (!row) throw new Error('Failed to upsert project env var');
    return envVarRowToDto(row, this.masterKey);
  }

  async deleteEnvVar(projectId: string, key: string): Promise<boolean> {
    const deleted = await this.db
      .delete(projectEnvVars)
      .where(and(eq(projectEnvVars.projectId, projectId), eq(projectEnvVars.key, key)))
      .returning({ id: projectEnvVars.id });
    return deleted.length > 0;
  }

  async getDecryptedEnvVars(
    projectId: string,
    keys?: string[],
  ): Promise<Record<string, string>> {
    if (keys && keys.length === 0) {
      return {};
    }
    const rows = keys
      ? await this.db
          .select()
          .from(projectEnvVars)
          .where(and(eq(projectEnvVars.projectId, projectId), inArray(projectEnvVars.key, keys)))
      : await this.db
          .select()
          .from(projectEnvVars)
          .where(eq(projectEnvVars.projectId, projectId));

    const out: Record<string, string> = {};
    for (const row of rows) {
      out[row.key] = decryptSecret(row.encryptedValue, this.masterKey);
    }
    return out;
  }
}

export class InMemoryProjectStore implements ProjectStore {
  private readonly projectsMap = new Map<string, ProjectDto>();
  private readonly repoLinksMap = new Map<string, ProjectRepoLinkDto[]>();
  private readonly filesMap = new Map<string, ProjectFileDto[]>();
  private readonly artifactsMap = new Map<string, ProjectArtifactDto[]>();
  private readonly envVarsMap = new Map<string, Map<string, ProjectEnvVarRow>>();

  constructor(private readonly masterKey: Buffer) {}

  async list(): Promise<ProjectDto[]> {
    return Array.from(this.projectsMap.values())
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map((p) => structuredClone(p));
  }

  async getById(id: string): Promise<ProjectDto | null> {
    const found = this.projectsMap.get(id);
    return found ? structuredClone(found) : null;
  }

  async getBySlug(slug: string): Promise<ProjectDto | null> {
    const normalized = slug.trim().toLowerCase();
    for (const p of this.projectsMap.values()) {
      if (p.slug === normalized) return structuredClone(p);
    }
    return null;
  }

  async create(input: CreateProjectInput): Promise<ProjectDto> {
    const slug = (input.slug?.trim() || slugifyProjectName(input.name)).toLowerCase();
    for (const existing of this.projectsMap.values()) {
      if (existing.slug === slug) {
        throw new ProjectSlugConflictError(slug);
      }
    }

    const now = new Date().toISOString();
    const dto: ProjectDto = {
      id: input.id ?? randomUUID(),
      slug,
      name: input.name.trim(),
      description: input.description ?? '',
      icon: input.icon ?? 'folder',
      color: input.color ?? '#6366f1',
      instructions: input.instructions ?? '',
      links: input.links ? structuredClone(input.links) : [],
      defaultRoutingPreset: input.defaultRoutingPreset ?? null,
      homelabNamespaces: input.homelabNamespaces ? [...input.homelabNamespaces] : [],
      requiredLabels: normalizeProjectLabels(input.requiredLabels),
      preferredRunner: normalizeRunnerTarget(input.preferredRunner),
      useWorktrees: input.useWorktrees ?? true,
      securityScanEnabled: input.securityScanEnabled ?? false,
      ephemeralDbEnabled: input.ephemeralDbEnabled ?? false,
      ephemeralDbEnvVar: input.ephemeralDbEnvVar ?? 'TEST_DATABASE_URL',
      pinned: false,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    this.projectsMap.set(dto.id, dto);
    this.repoLinksMap.set(dto.id, []);
    this.filesMap.set(dto.id, []);
    this.artifactsMap.set(dto.id, []);
    this.envVarsMap.set(dto.id, new Map());

    if (input.repoIds && input.repoIds.length > 0) {
      for (let i = 0; i < input.repoIds.length; i += 1) {
        await this.linkRepo(dto.id, input.repoIds[i]!, i === 0);
      }
    }

    return structuredClone(dto);
  }

  async update(id: string, input: UpdateProjectInput): Promise<ProjectDto | null> {
    const existing = this.projectsMap.get(id);
    if (!existing) return null;

    const nextSlug =
      input.slug !== undefined ? input.slug.trim().toLowerCase() : existing.slug;
    if (nextSlug !== existing.slug) {
      for (const other of this.projectsMap.values()) {
        if (other.id !== id && other.slug === nextSlug) {
          throw new ProjectSlugConflictError(nextSlug);
        }
      }
    }

    const updated: ProjectDto = {
      ...existing,
      slug: nextSlug,
      name: input.name !== undefined ? input.name.trim() : existing.name,
      description: input.description !== undefined ? input.description : existing.description,
      icon: input.icon !== undefined ? input.icon : existing.icon,
      color: input.color !== undefined ? input.color : existing.color,
      instructions: input.instructions !== undefined ? input.instructions : existing.instructions,
      links: input.links !== undefined ? structuredClone(input.links) : existing.links,
      defaultRoutingPreset:
        input.defaultRoutingPreset !== undefined
          ? input.defaultRoutingPreset
          : existing.defaultRoutingPreset,
      homelabNamespaces:
        input.homelabNamespaces !== undefined
          ? [...input.homelabNamespaces]
          : existing.homelabNamespaces,
      requiredLabels:
        input.requiredLabels !== undefined
          ? normalizeProjectLabels(input.requiredLabels)
          : existing.requiredLabels,
      preferredRunner:
        input.preferredRunner !== undefined
          ? normalizeRunnerTarget(input.preferredRunner)
          : existing.preferredRunner,
      useWorktrees:
        input.useWorktrees !== undefined ? input.useWorktrees : existing.useWorktrees,
      securityScanEnabled:
        input.securityScanEnabled !== undefined
          ? input.securityScanEnabled
          : existing.securityScanEnabled,
      ephemeralDbEnabled:
        input.ephemeralDbEnabled !== undefined
          ? input.ephemeralDbEnabled
          : existing.ephemeralDbEnabled,
      ephemeralDbEnvVar:
        input.ephemeralDbEnvVar !== undefined
          ? input.ephemeralDbEnvVar
          : existing.ephemeralDbEnvVar,
      pinned: input.pinned !== undefined ? input.pinned : existing.pinned,
      archivedAt: input.archivedAt !== undefined ? input.archivedAt : existing.archivedAt,
      updatedAt: new Date().toISOString(),
    };

    this.projectsMap.set(id, updated);
    return structuredClone(updated);
  }

  async delete(id: string): Promise<boolean> {
    const existed = this.projectsMap.delete(id);
    this.repoLinksMap.delete(id);
    this.filesMap.delete(id);
    this.artifactsMap.delete(id);
    this.envVarsMap.delete(id);
    return existed;
  }

  async listLinkedRepoIds(projectId: string): Promise<string[]> {
    const links = await this.listRepoLinks(projectId);
    return links.map((l) => l.repoId);
  }

  async listRepoLinks(projectId: string): Promise<ProjectRepoLinkDto[]> {
    const links = this.repoLinksMap.get(projectId) ?? [];
    return [...links]
      .sort((a, b) => {
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        return a.createdAt.localeCompare(b.createdAt);
      })
      .map((l) => structuredClone(l));
  }

  async listAllRepoLinks(): Promise<ProjectRepoLinkDto[]> {
    const all: ProjectRepoLinkDto[] = [];
    for (const links of this.repoLinksMap.values()) {
      all.push(...links.map((l) => structuredClone(l)));
    }
    return all;
  }

  async linkRepo(
    projectId: string,
    repoId: string,
    isPrimary = false,
  ): Promise<ProjectRepoLinkDto> {
    const list = this.repoLinksMap.get(projectId) ?? [];
    if (isPrimary) {
      for (const link of list) {
        link.isPrimary = false;
      }
    }
    const existing = list.find((l) => l.repoId === repoId);
    if (existing) {
      existing.isPrimary = isPrimary;
      this.repoLinksMap.set(projectId, list);
      return structuredClone(existing);
    }
    const created: ProjectRepoLinkDto = {
      projectId,
      repoId,
      isPrimary,
      createdAt: new Date().toISOString(),
    };
    list.push(created);
    this.repoLinksMap.set(projectId, list);
    return structuredClone(created);
  }

  async unlinkRepo(projectId: string, repoId: string): Promise<boolean> {
    const list = this.repoLinksMap.get(projectId) ?? [];
    const next = list.filter((l) => l.repoId !== repoId);
    if (next.length === list.length) return false;
    this.repoLinksMap.set(projectId, next);
    return true;
  }

  async listFiles(projectId: string): Promise<ProjectFileDto[]> {
    return structuredClone(this.filesMap.get(projectId) ?? []).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
  }

  async getFile(projectId: string, fileId: string): Promise<ProjectFileDto | null> {
    const list = this.filesMap.get(projectId) ?? [];
    const found = list.find((f) => f.id === fileId);
    return found ? structuredClone(found) : null;
  }

  async createFile(projectId: string, input: CreateProjectFileInput): Promise<ProjectFileDto> {
    const dto: ProjectFileDto = {
      id: input.id ?? randomUUID(),
      projectId,
      filename: input.filename,
      mimeType: input.mimeType,
      sizeBytes: input.sizeBytes,
      storageKey: input.storageKey,
      url: buildAttachmentUrl(input.storageKey),
      sha256: input.sha256 ?? null,
      createdAt: new Date().toISOString(),
    };
    const list = this.filesMap.get(projectId) ?? [];
    list.push(dto);
    this.filesMap.set(projectId, list);
    return structuredClone(dto);
  }

  async deleteFile(projectId: string, fileId: string): Promise<boolean> {
    const list = this.filesMap.get(projectId) ?? [];
    const next = list.filter((f) => f.id !== fileId);
    if (next.length === list.length) return false;
    this.filesMap.set(projectId, next);
    return true;
  }

  async listArtifacts(projectId: string): Promise<ProjectArtifactDto[]> {
    return structuredClone(this.artifactsMap.get(projectId) ?? []).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  async getArtifactById(projectId: string, artifactId: string): Promise<ProjectArtifactDto | null> {
    const list = this.artifactsMap.get(projectId) ?? [];
    const found = list.find((a) => a.id === artifactId);
    return found ? structuredClone(found) : null;
  }

  async getArtifactByName(projectId: string, name: string): Promise<ProjectArtifactDto | null> {
    const list = this.artifactsMap.get(projectId) ?? [];
    const found = list.find((a) => a.name === name);
    return found ? structuredClone(found) : null;
  }

  async upsertArtifact(
    projectId: string,
    name: string,
    input: UpsertProjectArtifactInput,
  ): Promise<ProjectArtifactDto> {
    const cleanName = stripNullBytes(name);
    const cleanContent = stripNullBytes(input.content);
    const list = this.artifactsMap.get(projectId) ?? [];
    const idx = list.findIndex((a) => a.name === cleanName);
    const existing = idx >= 0 ? list[idx]! : null;
    const now = new Date().toISOString();
    const dto: ProjectArtifactDto = {
      id: existing?.id ?? randomUUID(),
      projectId,
      name: cleanName,
      kind: input.kind ?? existing?.kind ?? inferProjectArtifactKind(cleanName),
      content: cleanContent,
      version: existing ? existing.version + 1 : 1,
      sourceSessionId:
        input.sourceSessionId !== undefined
          ? input.sourceSessionId
          : existing?.sourceSessionId ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    if (idx >= 0) {
      list[idx] = dto;
    } else {
      list.push(dto);
    }
    this.artifactsMap.set(projectId, list);
    return structuredClone(dto);
  }

  async deleteArtifact(projectId: string, artifactId: string): Promise<boolean> {
    const list = this.artifactsMap.get(projectId) ?? [];
    const next = list.filter((a) => a.id !== artifactId);
    if (next.length === list.length) return false;
    this.artifactsMap.set(projectId, next);
    return true;
  }

  async listEnvVars(projectId: string): Promise<ProjectEnvVarDto[]> {
    const map = this.envVarsMap.get(projectId);
    if (!map) return [];
    return Array.from(map.values())
      .sort((a, b) => a.key.localeCompare(b.key))
      .map((row) => envVarRowToDto(row, this.masterKey));
  }

  async upsertEnvVar(
    projectId: string,
    input: UpsertProjectEnvVarInput,
  ): Promise<ProjectEnvVarDto> {
    const key = input.key.trim();
    const isSecret = input.isSecret ?? true;
    const encryptedValue = encryptSecret(input.value, this.masterKey);
    let map = this.envVarsMap.get(projectId);
    if (!map) {
      map = new Map();
      this.envVarsMap.set(projectId, map);
    }
    const existing = map.get(key);
    const now = new Date();
    const row: ProjectEnvVarRow = {
      id: existing?.id ?? randomUUID(),
      projectId,
      key,
      encryptedValue,
      isSecret,
      description: input.description ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    map.set(key, row);
    return envVarRowToDto(row, this.masterKey);
  }

  async deleteEnvVar(projectId: string, key: string): Promise<boolean> {
    const map = this.envVarsMap.get(projectId);
    if (!map) return false;
    return map.delete(key);
  }

  async getDecryptedEnvVars(
    projectId: string,
    keys?: string[],
  ): Promise<Record<string, string>> {
    if (keys && keys.length === 0) return {};
    const map = this.envVarsMap.get(projectId);
    if (!map) return {};
    const keySet = keys ? new Set(keys) : null;
    const out: Record<string, string> = {};
    for (const row of map.values()) {
      if (keySet && !keySet.has(row.key)) continue;
      out[row.key] = decryptSecret(row.encryptedValue, this.masterKey);
    }
    return out;
  }
}
