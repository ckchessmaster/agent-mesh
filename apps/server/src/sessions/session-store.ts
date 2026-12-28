import { randomUUID } from 'node:crypto';
import type {
  ArtifactKind,
  Attachment,
  MessageActivityItem,
  MessageRole,
  ProjectContextSelection,
  SessionKind,
  SessionMode,
  SessionPhase,
  SessionStatus,
  ShipPolicy,
  ToolEvent,
} from '@agentmesh/shared';
import { normalizeRunnerTarget } from '@agentmesh/shared';
import { and, asc, desc, eq, gte, inArray, isNull, or } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { messages, sessionArtifacts, sessionPhaseEvents, sessions } from '../db/schema.js';
import type {
  MessageRow,
  QueuedPromptItem,
  SessionArtifactRow,
  SessionRow,
} from '../db/schema.js';

export interface SessionDto {
  id: string;
  projectId: string | null;
  repoId: string | null;
  parentSessionId: string | null;
  /** Distinguishes user sessions from control-plane spawned child sessions. */
  sessionKind: SessionKind;
  title: string;
  mode: SessionMode;
  phase: SessionPhase;
  status: SessionStatus;
  pinned: boolean;
  routingOverride: string | null;
  activeProviderId: string | null;
  nativeSessionMap: Record<string, string>;
  branchName: string | null;
  worktreePath: string | null;
  homelabContextEnabled: boolean;
  computerUse: boolean;
  memoryEnabled: boolean;
  requiredLabels: string[];
  /** Explicit runner target for this session (`null` = Auto routing). */
  preferredRunner: string | null;
  /** Runner that most recently ran a turn on this session. */
  lastRunnerId: string | null;
  shipPolicy: Partial<ShipPolicy> | null;
  projectContextSelection: ProjectContextSelection;
  queuedPrompts: QueuedPromptItem[];
  consecutiveFailures: number;
  benchmarkCellId: string | null;
  phaseEnteredAt: string;
  lastActivityAt: string;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionPhaseEventDto {
  id: string;
  sessionId: string;
  phase: SessionPhase;
  status: SessionStatus;
  enteredAt: string;
  exitedAt: string | null;
  durationMs: number | null;
}

export interface MessageDto {
  id: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  attachments: Attachment[];
  providerId: string | null;
  modelId: string | null;
  toolEvents: ToolEvent[];
  activity: MessageActivityItem[];
  turnDurationMs: number | null;
  createdAt: string;
}

export interface SessionArtifactDto {
  id: string;
  sessionId: string;
  name: string;
  kind: ArtifactKind;
  content: string;
  version: number;
  updatedAt: string;
}

export interface CreateSessionRecordInput {
  id?: string;
  projectId?: string | null;
  repoId?: string | null;
  parentSessionId?: string | null;
  /** Defaults to `'standard'`; the Ship lifecycle sets `'pr_review'` for reviewers. */
  sessionKind?: SessionKind;
  title: string;
  mode?: SessionMode;
  phase?: SessionPhase;
  status?: SessionStatus;
  pinned?: boolean;
  routingOverride?: string | null;
  branchName?: string | null;
  worktreePath?: string | null;
  homelabContextEnabled?: boolean;
  computerUse?: boolean;
  memoryEnabled?: boolean;
  requiredLabels?: readonly string[] | null;
  preferredRunner?: string | null;
  shipPolicy?: Partial<ShipPolicy> | null;
  projectContextSelection?: Partial<ProjectContextSelection> | null;
  benchmarkCellId?: string | null;
}

export interface UpdateSessionRecordInput {
  projectId?: string | null;
  repoId?: string | null;
  title?: string;
  mode?: SessionMode;
  phase?: SessionPhase;
  status?: SessionStatus;
  pinned?: boolean;
  archivedAt?: string | null;
  routingOverride?: string | null;
  activeProviderId?: string | null;
  nativeSessionMap?: Record<string, string>;
  branchName?: string | null;
  worktreePath?: string | null;
  homelabContextEnabled?: boolean;
  computerUse?: boolean;
  memoryEnabled?: boolean;
  requiredLabels?: readonly string[] | null;
  preferredRunner?: string | null;
  lastRunnerId?: string | null;
  shipPolicy?: Partial<ShipPolicy> | null;
  projectContextSelection?: Partial<ProjectContextSelection> | null;
  queuedPrompts?: QueuedPromptItem[];
  consecutiveFailures?: number;
}

export interface AppendMessageInput {
  id?: string;
  sessionId: string;
  role: MessageRole;
  content: string;
  attachments?: Attachment[];
  providerId?: string | null;
  modelId?: string | null;
  toolEvents?: ToolEvent[];
  activity?: MessageActivityItem[];
  turnDurationMs?: number | null;
  createdAt?: Date;
}

export interface UpsertArtifactInput {
  kind?: ArtifactKind;
  content: string;
}

export interface ListSessionsFilter {
  projectId?: string | null;
  unassignedOnly?: boolean;
  repoId?: string;
  status?: SessionStatus;
  includeArchived?: boolean;
  includeBenchmarkSessions?: boolean;
  /**
   * When false (default), control-plane spawned child sessions (e.g. `pr_review`
   * reviewers) are excluded so they stay out of the top-level session list.
   */
  includeChildSessions?: boolean;
}

export interface SessionStore {
  list(filter?: ListSessionsFilter): Promise<SessionDto[]>;
  getById(id: string): Promise<SessionDto | null>;
  create(input: CreateSessionRecordInput): Promise<SessionDto>;
  update(id: string, input: UpdateSessionRecordInput): Promise<SessionDto | null>;
  touchLastActivity(sessionIds: readonly string[], at?: Date): Promise<void>;
  listPhaseEvents?(since?: Date, sessionIds?: readonly string[]): Promise<SessionPhaseEventDto[]>;
  delete(id: string): Promise<boolean>;
  clearProjectFromSessions(projectId: string): Promise<number>;
  deleteByProject(projectId: string): Promise<number>;

  listMessages(sessionId: string): Promise<MessageDto[]>;
  appendMessage(input: AppendMessageInput): Promise<MessageDto>;

  listArtifacts(sessionId: string): Promise<SessionArtifactDto[]>;
  getArtifact(sessionId: string, name: string): Promise<SessionArtifactDto | null>;
  upsertArtifact(
    sessionId: string,
    name: string,
    input: UpsertArtifactInput,
  ): Promise<SessionArtifactDto>;

  enqueuePrompt(sessionId: string, item: QueuedPromptItem): Promise<SessionDto | null>;
  dequeuePrompt(sessionId: string): Promise<{ item: QueuedPromptItem | null; session: SessionDto | null }>;
  removeQueuedPrompt(
    sessionId: string,
    promptId: string,
  ): Promise<{ item: QueuedPromptItem | null; session: SessionDto | null }>;
}

const DEFAULT_CONTEXT_SELECTION: ProjectContextSelection = {
  fileIds: [],
  artifactIds: [],
  envKeys: [],
};

/**
 * PostgreSQL rejects NUL bytes (`\u0000`) inside both `text` and `jsonb` columns
 * with SQLSTATE `22P05`. Recursively strip `\u0000` before persistence.
 */
export function stripNullBytes<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') {
    return (value.includes('\u0000') ? value.replace(/\u0000/g, '') : value) as T;
  }
  if (value === null || typeof value !== 'object' || value instanceof Date) {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => stripNullBytes(item, seen)) as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k.includes('\u0000') ? k.replace(/\u0000/g, '') : k] = stripNullBytes(v, seen);
  }
  return out as T;
}

function normalizeContextSelection(
  input?: Partial<ProjectContextSelection> | null,
  fallback: ProjectContextSelection = DEFAULT_CONTEXT_SELECTION,
): ProjectContextSelection {
  return {
    fileIds: input?.fileIds ? [...input.fileIds] : [...fallback.fileIds],
    artifactIds: input?.artifactIds ? [...input.artifactIds] : [...fallback.artifactIds],
    envKeys: input?.envKeys ? [...input.envKeys] : [...fallback.envKeys],
  };
}

/** Trims, drops empties, and de-duplicates session runner labels while preserving order. */
export function normalizeSessionLabels(
  labels: readonly string[] | null | undefined,
): string[] {
  if (!labels) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const label of labels) {
    const trimmed = typeof label === 'string' ? label.trim() : '';
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function sessionRowToDto(row: SessionRow): SessionDto {
  return {
    id: row.id,
    projectId: row.projectId ?? null,
    repoId: row.repoId ?? null,
    parentSessionId: row.parentSessionId ?? null,
    sessionKind: row.sessionKind ?? 'standard',
    title: row.title,
    mode: row.mode,
    phase: row.phase,
    status: row.status,
    pinned: row.pinned ?? false,
    routingOverride: row.routingOverride ?? null,
    activeProviderId: row.activeProviderId ?? null,
    nativeSessionMap: row.nativeSessionMap ?? {},
    branchName: row.branchName ?? null,
    worktreePath: row.worktreePath ?? null,
    homelabContextEnabled: row.homelabContextEnabled,
    computerUse: row.computerUse ?? false,
    memoryEnabled: row.memoryEnabled ?? true,
    requiredLabels: normalizeSessionLabels(row.requiredLabels),
    preferredRunner: normalizeRunnerTarget(row.preferredRunner),
    lastRunnerId: row.lastRunnerId?.trim() || null,
    shipPolicy: row.shipPolicy ?? null,
    projectContextSelection: normalizeContextSelection(row.projectContextSelection),
    queuedPrompts: row.queuedPrompts ?? [],
    consecutiveFailures: row.consecutiveFailures,
    benchmarkCellId: row.benchmarkCellId ?? null,
    phaseEnteredAt: (row.phaseEnteredAt ?? row.updatedAt ?? row.createdAt).toISOString(),
    lastActivityAt: (row.lastActivityAt ?? row.updatedAt ?? row.createdAt).toISOString(),
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function messageRowToDto(row: MessageRow): MessageDto {
  return {
    id: row.id,
    sessionId: row.sessionId,
    role: row.role,
    content: row.content,
    attachments: row.attachments ?? [],
    providerId: row.providerId ?? null,
    modelId: row.modelId ?? null,
    toolEvents: row.toolEvents ?? [],
    activity: row.activity ?? [],
    turnDurationMs: row.turnDurationMs ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function artifactRowToDto(row: SessionArtifactRow): SessionArtifactDto {
  return {
    id: row.id,
    sessionId: row.sessionId,
    name: row.name,
    kind: row.kind,
    content: row.content,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function inferArtifactKind(name: string): ArtifactKind {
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

export class DrizzleSessionStore implements SessionStore {
  constructor(private readonly db: Database) {}

  async list(filter: ListSessionsFilter = {}): Promise<SessionDto[]> {
    const conditions = [];
    if (filter.unassignedOnly) {
      conditions.push(isNull(sessions.projectId));
    } else if (filter.projectId !== undefined) {
      if (filter.projectId === null) {
        conditions.push(isNull(sessions.projectId));
      } else {
        conditions.push(eq(sessions.projectId, filter.projectId));
      }
    }
    if (filter.repoId) conditions.push(eq(sessions.repoId, filter.repoId));
    if (filter.status) conditions.push(eq(sessions.status, filter.status));
    if (filter.includeArchived === false) {
      conditions.push(isNull(sessions.archivedAt));
    }
    if (!filter.includeBenchmarkSessions) {
      conditions.push(isNull(sessions.benchmarkCellId));
    }
    if (!filter.includeChildSessions) {
      conditions.push(eq(sessions.sessionKind, 'standard'));
    }

    const rows =
      conditions.length > 0
        ? await this.db
            .select()
            .from(sessions)
            .where(and(...conditions))
            .orderBy(desc(sessions.pinned), desc(sessions.updatedAt))
        : await this.db
            .select()
            .from(sessions)
            .orderBy(desc(sessions.pinned), desc(sessions.updatedAt));

    return rows.map(sessionRowToDto);
  }

  async getById(id: string): Promise<SessionDto | null> {
    const rows = await this.db.select().from(sessions).where(eq(sessions.id, id)).limit(1);
    return rows[0] ? sessionRowToDto(rows[0]) : null;
  }

  async create(input: CreateSessionRecordInput): Promise<SessionDto> {
    const id = input.id ?? randomUUID();
    const now = new Date();
    const inserted = await this.db
      .insert(sessions)
      .values({
        id,
        projectId: input.projectId ?? null,
        repoId: input.repoId ?? null,
        parentSessionId: input.parentSessionId ?? null,
        sessionKind: input.sessionKind ?? 'standard',
        title: stripNullBytes(input.title),
        mode: input.mode ?? 'interactive',
        phase: input.phase ?? 'chat',
        status: input.status ?? 'idle',
        pinned: input.pinned ?? false,
        routingOverride: input.routingOverride ?? null,
        activeProviderId: null,
        nativeSessionMap: {},
        branchName: input.branchName ?? null,
        worktreePath: input.worktreePath ?? null,
        homelabContextEnabled: input.homelabContextEnabled ?? false,
        computerUse: input.computerUse ?? false,
        memoryEnabled: input.memoryEnabled ?? true,
        requiredLabels: normalizeSessionLabels(input.requiredLabels),
        preferredRunner: normalizeRunnerTarget(input.preferredRunner),
        lastRunnerId: null,
        shipPolicy: input.shipPolicy ?? null,
        projectContextSelection: normalizeContextSelection(input.projectContextSelection),
        queuedPrompts: [],
        consecutiveFailures: 0,
        benchmarkCellId: input.benchmarkCellId ?? null,
        phaseEnteredAt: now,
        lastActivityAt: now,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to create session');
    }
    await this.db
      .insert(sessionPhaseEvents)
      .values({
        id: randomUUID(),
        sessionId: row.id,
        phase: row.phase,
        status: row.status,
        enteredAt: now,
      })
      .catch(() => {});
    return sessionRowToDto(row);
  }

  async update(id: string, input: UpdateSessionRecordInput): Promise<SessionDto | null> {
    const needsExisting =
      Boolean(input.projectContextSelection) ||
      input.phase !== undefined ||
      input.status !== undefined;
    const existing = needsExisting ? await this.getById(id) : null;
    const now = new Date();
    const patch: Partial<typeof sessions.$inferInsert> = {
      updatedAt: now,
      lastActivityAt: now,
    };

    const phaseChanged = Boolean(existing && input.phase !== undefined && input.phase !== existing.phase);
    const statusChanged = Boolean(existing && input.status !== undefined && input.status !== existing.status);
    if (phaseChanged) {
      patch.phaseEnteredAt = now;
    }

    if (input.projectId !== undefined) patch.projectId = input.projectId;
    if (input.repoId !== undefined) patch.repoId = input.repoId;
    if (input.title !== undefined) patch.title = stripNullBytes(input.title);
    if (input.mode !== undefined) patch.mode = input.mode;
    if (input.phase !== undefined) patch.phase = input.phase;
    if (input.status !== undefined) patch.status = input.status;
    if (input.pinned !== undefined) patch.pinned = input.pinned;
    if (input.archivedAt !== undefined) {
      patch.archivedAt = input.archivedAt ? new Date(input.archivedAt) : null;
    }
    if (input.routingOverride !== undefined) patch.routingOverride = input.routingOverride;
    if (input.activeProviderId !== undefined) patch.activeProviderId = input.activeProviderId;
    if (input.nativeSessionMap !== undefined) patch.nativeSessionMap = input.nativeSessionMap;
    if (input.branchName !== undefined) patch.branchName = input.branchName;
    if (input.worktreePath !== undefined) patch.worktreePath = input.worktreePath;
    if (input.homelabContextEnabled !== undefined) {
      patch.homelabContextEnabled = input.homelabContextEnabled;
    }
    if (input.computerUse !== undefined) {
      patch.computerUse = input.computerUse;
    }
    if (input.memoryEnabled !== undefined) {
      patch.memoryEnabled = input.memoryEnabled;
    }
    if (input.requiredLabels !== undefined) {
      patch.requiredLabels = normalizeSessionLabels(input.requiredLabels);
    }
    if (input.preferredRunner !== undefined) {
      patch.preferredRunner = normalizeRunnerTarget(input.preferredRunner);
    }
    if (input.lastRunnerId !== undefined) {
      patch.lastRunnerId = input.lastRunnerId?.trim() || null;
    }
    if (input.shipPolicy !== undefined) patch.shipPolicy = input.shipPolicy;
    if (input.projectContextSelection !== undefined) {
      patch.projectContextSelection = normalizeContextSelection(
        input.projectContextSelection,
        existing?.projectContextSelection ?? DEFAULT_CONTEXT_SELECTION,
      );
    }
    if (input.queuedPrompts !== undefined) patch.queuedPrompts = stripNullBytes(input.queuedPrompts);
    if (input.consecutiveFailures !== undefined) {
      patch.consecutiveFailures = input.consecutiveFailures;
    }

    const updated = await this.db
      .update(sessions)
      .set(patch)
      .where(eq(sessions.id, id))
      .returning();

    const row = updated[0];
    if (row && (phaseChanged || statusChanged)) {
      await this.recordPhaseTransition(row.id, row.phase, row.status, now).catch(() => {});
    }

    return row ? sessionRowToDto(row) : null;
  }

  private async recordPhaseTransition(
    sessionId: string,
    phase: SessionPhase,
    status: SessionStatus,
    now: Date,
  ): Promise<void> {
    const openRows = await this.db
      .select()
      .from(sessionPhaseEvents)
      .where(and(eq(sessionPhaseEvents.sessionId, sessionId), isNull(sessionPhaseEvents.exitedAt)));

    for (const open of openRows) {
      const durationMs = Math.max(0, now.getTime() - open.enteredAt.getTime());
      await this.db
        .update(sessionPhaseEvents)
        .set({ exitedAt: now, durationMs })
        .where(eq(sessionPhaseEvents.id, open.id));
    }

    await this.db.insert(sessionPhaseEvents).values({
      id: randomUUID(),
      sessionId,
      phase,
      status,
      enteredAt: now,
    });
  }

  async touchLastActivity(sessionIds: readonly string[], at: Date = new Date()): Promise<void> {
    const unique = Array.from(new Set(sessionIds.filter(Boolean)));
    if (unique.length === 0) return;
    await this.db
      .update(sessions)
      .set({ lastActivityAt: at })
      .where(inArray(sessions.id, unique));
  }

  async listPhaseEvents(
    since?: Date,
    sessionIds?: readonly string[],
  ): Promise<SessionPhaseEventDto[]> {
    if (sessionIds && sessionIds.length === 0) return [];
    const conditions = [];
    if (sessionIds && sessionIds.length > 0) {
      conditions.push(inArray(sessionPhaseEvents.sessionId, [...sessionIds]));
    }
    if (since) {
      // Push window filter into SQL so Postgres never performs an unbounded
      // full-table scan of session_phase_events. Keep currently-open rows
      // (exited_at IS NULL) and rows that overlapped or ended after `since`.
      conditions.push(
        or(
          isNull(sessionPhaseEvents.exitedAt),
          gte(sessionPhaseEvents.exitedAt, since),
        ),
      );
    }
    const rows =
      conditions.length > 0
        ? await this.db
            .select()
            .from(sessionPhaseEvents)
            .where(and(...conditions))
            .orderBy(asc(sessionPhaseEvents.enteredAt))
        : await this.db
            .select()
            .from(sessionPhaseEvents)
            .orderBy(asc(sessionPhaseEvents.enteredAt));

    return rows.map((r) => ({
      id: r.id,
      sessionId: r.sessionId,
      phase: r.phase,
      status: r.status,
      enteredAt: r.enteredAt.toISOString(),
      exitedAt: r.exitedAt ? r.exitedAt.toISOString() : null,
      durationMs: r.durationMs ?? null,
    }));
  }

  async delete(id: string): Promise<boolean> {
    const deleted = await this.db
      .delete(sessions)
      .where(eq(sessions.id, id))
      .returning({ id: sessions.id });
    return deleted.length > 0;
  }

  async clearProjectFromSessions(projectId: string): Promise<number> {
    const updated = await this.db
      .update(sessions)
      .set({ projectId: null, updatedAt: new Date() })
      .where(eq(sessions.projectId, projectId))
      .returning({ id: sessions.id });
    return updated.length;
  }

  async deleteByProject(projectId: string): Promise<number> {
    const deleted = await this.db
      .delete(sessions)
      .where(eq(sessions.projectId, projectId))
      .returning({ id: sessions.id });
    return deleted.length;
  }

  async listMessages(sessionId: string): Promise<MessageDto[]> {
    const rows = await this.db
      .select()
      .from(messages)
      .where(eq(messages.sessionId, sessionId))
      .orderBy(asc(messages.createdAt));
    return rows.map(messageRowToDto);
  }

  async appendMessage(input: AppendMessageInput): Promise<MessageDto> {
    const inserted = await this.db
      .insert(messages)
      .values({
        id: input.id ?? randomUUID(),
        sessionId: input.sessionId,
        role: input.role,
        content: stripNullBytes(input.content),
        attachments: stripNullBytes(input.attachments ?? []),
        providerId: input.providerId ?? null,
        modelId: input.modelId ?? null,
        toolEvents: stripNullBytes(input.toolEvents ?? []),
        activity: stripNullBytes(input.activity ?? []),
        turnDurationMs: input.turnDurationMs ?? null,
        createdAt: input.createdAt ?? new Date(),
      })
      .returning();

    const row = inserted[0];
    if (!row) {
      throw new Error('Failed to append message');
    }
    return messageRowToDto(row);
  }

  async listArtifacts(sessionId: string): Promise<SessionArtifactDto[]> {
    const rows = await this.db
      .select()
      .from(sessionArtifacts)
      .where(eq(sessionArtifacts.sessionId, sessionId))
      .orderBy(asc(sessionArtifacts.name));
    return rows.map(artifactRowToDto);
  }

  async getArtifact(sessionId: string, name: string): Promise<SessionArtifactDto | null> {
    const rows = await this.db
      .select()
      .from(sessionArtifacts)
      .where(and(eq(sessionArtifacts.sessionId, sessionId), eq(sessionArtifacts.name, name)))
      .limit(1);
    return rows[0] ? artifactRowToDto(rows[0]) : null;
  }

  async upsertArtifact(
    sessionId: string,
    name: string,
    input: UpsertArtifactInput,
  ): Promise<SessionArtifactDto> {
    const cleanName = stripNullBytes(name);
    const cleanContent = stripNullBytes(input.content);
    const existing = await this.getArtifact(sessionId, cleanName);
    const nextVersion = existing ? existing.version + 1 : 1;
    const kind = input.kind ?? existing?.kind ?? inferArtifactKind(cleanName);
    const now = new Date();

    const rows = await this.db
      .insert(sessionArtifacts)
      .values({
        id: existing?.id ?? randomUUID(),
        sessionId,
        name: cleanName,
        kind,
        content: cleanContent,
        version: nextVersion,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [sessionArtifacts.sessionId, sessionArtifacts.name],
        set: {
          kind,
          content: cleanContent,
          version: nextVersion,
          updatedAt: now,
        },
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to upsert session artifact');
    }
    return artifactRowToDto(row);
  }

  async enqueuePrompt(sessionId: string, item: QueuedPromptItem): Promise<SessionDto | null> {
    const current = await this.getById(sessionId);
    if (!current) return null;
    return this.update(sessionId, {
      queuedPrompts: [...current.queuedPrompts, item],
    });
  }

  async dequeuePrompt(
    sessionId: string,
  ): Promise<{ item: QueuedPromptItem | null; session: SessionDto | null }> {
    const current = await this.getById(sessionId);
    if (!current) return { item: null, session: null };
    if (current.queuedPrompts.length === 0) {
      return { item: null, session: current };
    }
    const [next, ...rest] = current.queuedPrompts;
    const updated = await this.update(sessionId, { queuedPrompts: rest });
    return { item: next ?? null, session: updated };
  }

  async removeQueuedPrompt(
    sessionId: string,
    promptId: string,
  ): Promise<{ item: QueuedPromptItem | null; session: SessionDto | null }> {
    const current = await this.getById(sessionId);
    if (!current) return { item: null, session: null };
    const item = current.queuedPrompts.find((qp) => qp.id === promptId) ?? null;
    if (!item) return { item: null, session: current };
    const updated = await this.update(sessionId, {
      queuedPrompts: current.queuedPrompts.filter((qp) => qp.id !== promptId),
    });
    return { item, session: updated };
  }
}

export class InMemorySessionStore implements SessionStore {
  private readonly sessionRows = new Map<string, SessionDto>();
  private readonly messageRows = new Map<string, MessageDto[]>();
  private readonly artifactRows = new Map<string, Map<string, SessionArtifactDto>>();
  private readonly phaseEventRows: SessionPhaseEventDto[] = [];

  async list(filter: ListSessionsFilter = {}): Promise<SessionDto[]> {
    return Array.from(this.sessionRows.values())
      .filter((s) => {
        if (filter.unassignedOnly) {
          if (s.projectId !== null) return false;
        } else if (filter.projectId !== undefined) {
          if (s.projectId !== filter.projectId) return false;
        }
        if (filter.repoId && s.repoId !== filter.repoId) return false;
        if (filter.status && s.status !== filter.status) return false;
        if (filter.includeArchived === false && s.archivedAt !== null) return false;
        if (!filter.includeBenchmarkSessions && s.benchmarkCellId !== null) return false;
        if (!filter.includeChildSessions && s.sessionKind !== 'standard') return false;
        return true;
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      })
      .map((s) => structuredClone(s));
  }

  async getById(id: string): Promise<SessionDto | null> {
    const row = this.sessionRows.get(id);
    return row ? structuredClone(row) : null;
  }

  async create(input: CreateSessionRecordInput): Promise<SessionDto> {
    const id = input.id ?? randomUUID();
    const now = new Date().toISOString();
    const dto: SessionDto = {
      id,
      projectId: input.projectId ?? null,
      repoId: input.repoId ?? null,
      parentSessionId: input.parentSessionId ?? null,
      sessionKind: input.sessionKind ?? 'standard',
      title: input.title,
      mode: input.mode ?? 'interactive',
      phase: input.phase ?? 'chat',
      status: input.status ?? 'idle',
      pinned: input.pinned ?? false,
      routingOverride: input.routingOverride ?? null,
      activeProviderId: null,
      nativeSessionMap: {},
      branchName: input.branchName ?? null,
      worktreePath: input.worktreePath ?? null,
      homelabContextEnabled: input.homelabContextEnabled ?? false,
      computerUse: input.computerUse ?? false,
      memoryEnabled: input.memoryEnabled ?? true,
      requiredLabels: normalizeSessionLabels(input.requiredLabels),
      preferredRunner: normalizeRunnerTarget(input.preferredRunner),
      lastRunnerId: null,
      shipPolicy: input.shipPolicy ?? null,
      projectContextSelection: normalizeContextSelection(input.projectContextSelection),
      queuedPrompts: [],
      consecutiveFailures: 0,
      benchmarkCellId: input.benchmarkCellId ?? null,
      phaseEnteredAt: now,
      lastActivityAt: now,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    };
    this.sessionRows.set(id, dto);
    this.messageRows.set(id, []);
    this.artifactRows.set(id, new Map());
    this.phaseEventRows.push({
      id: randomUUID(),
      sessionId: id,
      phase: dto.phase,
      status: dto.status,
      enteredAt: now,
      exitedAt: null,
      durationMs: null,
    });
    return structuredClone(dto);
  }

  async update(id: string, input: UpdateSessionRecordInput): Promise<SessionDto | null> {
    const existing = this.sessionRows.get(id);
    if (!existing) return null;

    const nowIso = new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const phaseChanged = input.phase !== undefined && input.phase !== existing.phase;
    const statusChanged = input.status !== undefined && input.status !== existing.status;

    const updated: SessionDto = {
      ...existing,
      projectId: input.projectId !== undefined ? input.projectId : existing.projectId,
      repoId: input.repoId !== undefined ? input.repoId : existing.repoId,
      title: input.title ?? existing.title,
      mode: input.mode ?? existing.mode,
      phase: input.phase ?? existing.phase,
      status: input.status ?? existing.status,
      pinned: input.pinned ?? existing.pinned,
      archivedAt: input.archivedAt !== undefined ? input.archivedAt : existing.archivedAt,
      routingOverride:
        input.routingOverride !== undefined ? input.routingOverride : existing.routingOverride,
      activeProviderId:
        input.activeProviderId !== undefined ? input.activeProviderId : existing.activeProviderId,
      nativeSessionMap:
        input.nativeSessionMap !== undefined
          ? { ...input.nativeSessionMap }
          : existing.nativeSessionMap,
      branchName: input.branchName !== undefined ? input.branchName : existing.branchName,
      worktreePath: input.worktreePath !== undefined ? input.worktreePath : existing.worktreePath,
      homelabContextEnabled: input.homelabContextEnabled ?? existing.homelabContextEnabled,
      computerUse: input.computerUse ?? existing.computerUse,
      memoryEnabled: input.memoryEnabled ?? existing.memoryEnabled,
      requiredLabels:
        input.requiredLabels !== undefined
          ? normalizeSessionLabels(input.requiredLabels)
          : existing.requiredLabels,
      preferredRunner:
        input.preferredRunner !== undefined
          ? normalizeRunnerTarget(input.preferredRunner)
          : existing.preferredRunner,
      lastRunnerId:
        input.lastRunnerId !== undefined
          ? input.lastRunnerId?.trim() || null
          : existing.lastRunnerId,
      shipPolicy: input.shipPolicy !== undefined ? input.shipPolicy : existing.shipPolicy,
      projectContextSelection:
        input.projectContextSelection !== undefined
          ? normalizeContextSelection(
              input.projectContextSelection,
              existing.projectContextSelection,
            )
          : existing.projectContextSelection,
      queuedPrompts:
        input.queuedPrompts !== undefined ? [...input.queuedPrompts] : existing.queuedPrompts,
      consecutiveFailures:
        input.consecutiveFailures !== undefined
          ? input.consecutiveFailures
          : existing.consecutiveFailures,
      phaseEnteredAt: phaseChanged ? nowIso : existing.phaseEnteredAt,
      lastActivityAt: nowIso,
      updatedAt: nowIso,
    };

    if (phaseChanged || statusChanged) {
      for (const ev of this.phaseEventRows) {
        if (ev.sessionId === id && ev.exitedAt === null) {
          ev.exitedAt = nowIso;
          ev.durationMs = Math.max(0, nowMs - Date.parse(ev.enteredAt));
        }
      }
      this.phaseEventRows.push({
        id: randomUUID(),
        sessionId: id,
        phase: updated.phase,
        status: updated.status,
        enteredAt: nowIso,
        exitedAt: null,
        durationMs: null,
      });
    }

    this.sessionRows.set(id, updated);
    return structuredClone(updated);
  }

  async touchLastActivity(sessionIds: readonly string[], at: Date = new Date()): Promise<void> {
    const iso = at.toISOString();
    for (const id of new Set(sessionIds.filter(Boolean))) {
      const existing = this.sessionRows.get(id);
      if (existing) {
        this.sessionRows.set(id, { ...existing, lastActivityAt: iso });
      }
    }
  }

  async listPhaseEvents(
    since?: Date,
    sessionIds?: readonly string[],
  ): Promise<SessionPhaseEventDto[]> {
    const idSet = sessionIds ? new Set(sessionIds) : null;
    const sinceMs = since?.getTime();
    return this.phaseEventRows
      .filter((ev) => {
        if (idSet && !idSet.has(ev.sessionId)) return false;
        if (sinceMs !== undefined) {
          const endMs = ev.exitedAt ? Date.parse(ev.exitedAt) : Date.now();
          if (endMs < sinceMs) return false;
        }
        return true;
      })
      .map((ev) => structuredClone(ev));
  }

  async delete(id: string): Promise<boolean> {
    const existed = this.sessionRows.delete(id);
    this.messageRows.delete(id);
    this.artifactRows.delete(id);
    return existed;
  }

  async clearProjectFromSessions(projectId: string): Promise<number> {
    let count = 0;
    const now = new Date().toISOString();
    for (const [id, session] of this.sessionRows.entries()) {
      if (session.projectId === projectId) {
        this.sessionRows.set(id, { ...session, projectId: null, updatedAt: now });
        count += 1;
      }
    }
    return count;
  }

  async deleteByProject(projectId: string): Promise<number> {
    let count = 0;
    for (const [id, session] of Array.from(this.sessionRows.entries())) {
      if (session.projectId === projectId) {
        await this.delete(id);
        count += 1;
      }
    }
    return count;
  }

  async listMessages(sessionId: string): Promise<MessageDto[]> {
    return structuredClone(this.messageRows.get(sessionId) ?? []);
  }

  async appendMessage(input: AppendMessageInput): Promise<MessageDto> {
    const msg: MessageDto = {
      id: input.id ?? randomUUID(),
      sessionId: input.sessionId,
      role: input.role,
      content: input.content,
      attachments: input.attachments ? [...input.attachments] : [],
      providerId: input.providerId ?? null,
      modelId: input.modelId ?? null,
      toolEvents: input.toolEvents ? [...input.toolEvents] : [],
      activity: input.activity ? structuredClone(input.activity) : [],
      turnDurationMs: input.turnDurationMs ?? null,
      createdAt: (input.createdAt ?? new Date()).toISOString(),
    };
    const list = this.messageRows.get(input.sessionId) ?? [];
    list.push(msg);
    this.messageRows.set(input.sessionId, list);
    return structuredClone(msg);
  }

  async listArtifacts(sessionId: string): Promise<SessionArtifactDto[]> {
    const map = this.artifactRows.get(sessionId);
    if (!map) return [];
    return Array.from(map.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((a) => structuredClone(a));
  }

  async getArtifact(sessionId: string, name: string): Promise<SessionArtifactDto | null> {
    const artifact = this.artifactRows.get(sessionId)?.get(name);
    return artifact ? structuredClone(artifact) : null;
  }

  async upsertArtifact(
    sessionId: string,
    name: string,
    input: UpsertArtifactInput,
  ): Promise<SessionArtifactDto> {
    let map = this.artifactRows.get(sessionId);
    if (!map) {
      map = new Map();
      this.artifactRows.set(sessionId, map);
    }
    const existing = map.get(name);
    const dto: SessionArtifactDto = {
      id: existing?.id ?? randomUUID(),
      sessionId,
      name,
      kind: input.kind ?? existing?.kind ?? inferArtifactKind(name),
      content: input.content,
      version: existing ? existing.version + 1 : 1,
      updatedAt: new Date().toISOString(),
    };
    map.set(name, dto);
    return structuredClone(dto);
  }

  async enqueuePrompt(sessionId: string, item: QueuedPromptItem): Promise<SessionDto | null> {
    const current = this.sessionRows.get(sessionId);
    if (!current) return null;
    return this.update(sessionId, {
      queuedPrompts: [...current.queuedPrompts, item],
    });
  }

  async dequeuePrompt(
    sessionId: string,
  ): Promise<{ item: QueuedPromptItem | null; session: SessionDto | null }> {
    const current = this.sessionRows.get(sessionId);
    if (!current) return { item: null, session: null };
    if (current.queuedPrompts.length === 0) {
      return { item: null, session: structuredClone(current) };
    }
    const [next, ...rest] = current.queuedPrompts;
    const updated = await this.update(sessionId, { queuedPrompts: rest });
    return { item: next ?? null, session: updated };
  }

  async removeQueuedPrompt(
    sessionId: string,
    promptId: string,
  ): Promise<{ item: QueuedPromptItem | null; session: SessionDto | null }> {
    const current = this.sessionRows.get(sessionId);
    if (!current) return { item: null, session: null };
    const item = current.queuedPrompts.find((qp) => qp.id === promptId) ?? null;
    if (!item) return { item: null, session: structuredClone(current) };
    const updated = await this.update(sessionId, {
      queuedPrompts: current.queuedPrompts.filter((qp) => qp.id !== promptId),
    });
    return { item, session: updated };
  }
}
