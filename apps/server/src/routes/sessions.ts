import { randomUUID } from 'node:crypto';
import {
  ArtifactKindSchema,
  AttachmentSchema,
  ProjectContextSelectionSchema,
  RoutingTierInputSchema,
  RunnerLabelSchema,
  RunnerTargetSchema,
  SessionModeSchema,
  SessionPhaseSchema,
  SessionStatusSchema,
  ShipPolicySchema,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ProjectStore } from '../projects/project-store.js';
import type { RepoStore } from '../repos/repo-service.js';
import { RunnerRpcTimeoutError, RunnerUnavailableError } from '../runner/runner-hub.js';
import type { SessionEventBus, SessionEventEnvelope } from '../sessions/event-bus.js';
import {
  BranchRolloverError,
  DirtyWorktreeError,
  NoUserMessageToRetryError,
  ProjectNotFoundError,
  QueuedPromptNotFoundError,
  RepoNotFoundError,
  RepoRequiredError,
  SessionNotFoundError,
  SessionShippingConflictError,
} from '../sessions/session-orchestrator.js';
import type { SessionOrchestrator } from '../sessions/session-orchestrator.js';
import type { SessionStore } from '../sessions/session-store.js';
import type { SecurityAuditStore } from '../security/security-audit-store.js';

const CreateSessionBodySchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  repoId: z.string().min(1).nullable().optional(),
  parentSessionId: z.string().min(1).nullable().optional(),
  title: z.string().min(1).max(200).optional(),
  mode: SessionModeSchema.optional(),
  phase: SessionPhaseSchema.optional(),
  pinned: z.boolean().optional(),
  routingOverride: z.string().min(1).nullable().optional(),
  branchName: z.string().min(1).nullable().optional(),
  worktreePath: z.string().min(1).nullable().optional(),
  homelabContextEnabled: z.boolean().optional(),
  computerUse: z.boolean().optional(),
  memoryEnabled: z.boolean().optional(),
  requiredLabels: z.array(RunnerLabelSchema).max(32).nullable().optional(),
  /** Omit to inherit the project default; `null` explicitly forces Auto. */
  preferredRunner: RunnerTargetSchema.nullable().optional(),
  shipPolicy: ShipPolicySchema.partial().nullable().optional(),
  projectContextSelection: ProjectContextSelectionSchema.partial().nullable().optional(),
  initialMessage: z.string().min(1).optional(),
  attachments: z.array(AttachmentSchema).optional(),
});

const PatchSessionBodySchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  repoId: z.string().min(1).nullable().optional(),
  title: z.string().min(1).max(200).optional(),
  mode: SessionModeSchema.optional(),
  phase: SessionPhaseSchema.optional(),
  status: SessionStatusSchema.optional(),
  pinned: z.boolean().optional(),
  archivedAt: z.string().datetime().nullable().optional(),
  routingOverride: z.string().min(1).nullable().optional(),
  branchName: z.string().min(1).nullable().optional(),
  worktreePath: z.string().min(1).nullable().optional(),
  homelabContextEnabled: z.boolean().optional(),
  computerUse: z.boolean().optional(),
  memoryEnabled: z.boolean().optional(),
  requiredLabels: z.array(RunnerLabelSchema).max(32).nullable().optional(),
  preferredRunner: RunnerTargetSchema.nullable().optional(),
  shipPolicy: ShipPolicySchema.partial().nullable().optional(),
  projectContextSelection: ProjectContextSelectionSchema.partial().nullable().optional(),
});

const SendMessageBodySchema = z.object({
  content: z.string().min(1),
  attachments: z.array(AttachmentSchema).optional(),
  sendNow: z.boolean().optional(),
});

const ExecuteAutopilotBodySchema = z
  .object({
    tier: RoutingTierInputSchema.optional(),
    routingOverride: z.string().min(1).nullable().optional(),
    prompt: z.string().optional(),
  })
  .default({});

const SwitchModelBodySchema = z.object({
  routingOverride: z.string().min(1).nullable().optional(),
  providerId: z.string().min(1).nullable().optional(),
  tier: RoutingTierInputSchema.nullable().optional(),
});

const RetryTurnBodySchema = z
  .object({
    tier: RoutingTierInputSchema.optional(),
    routingOverride: z.string().min(1).nullable().optional(),
    compact: z.boolean().optional(),
  })
  .default({});

const CancelTurnBodySchema = z
  .object({
    reason: z.string().optional(),
  })
  .default({});

const FollowUpPatchBodySchema = z
  .object({
    mode: SessionModeSchema.optional(),
    phase: SessionPhaseSchema.optional(),
    branchName: z.string().min(1).optional(),
  })
  .default({});

const ForkSessionBodySchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    mode: SessionModeSchema.optional(),
    phase: SessionPhaseSchema.optional(),
    initialMessage: z.string().min(1).optional(),
    attachments: z.array(AttachmentSchema).optional(),
  })
  .default({});

const PutArtifactBodySchema = z.object({
  kind: ArtifactKindSchema.optional(),
  content: z.string(),
});

const ListSessionsQuerySchema = z.object({
  projectId: z.string().min(1).optional(),
  unassigned: z.enum(['true', 'false']).optional(),
  includeArchived: z.enum(['true', 'false']).optional(),
  repoId: z.string().min(1).optional(),
  status: SessionStatusSchema.optional(),
});

export interface SessionRoutesDeps {
  sessionStore: SessionStore;
  projectStore?: ProjectStore;
  repoStore?: RepoStore;
  orchestrator: SessionOrchestrator;
  eventBus: SessionEventBus;
  sseHeartbeatMs?: number;
  /**
   * Used to reopen orphaned `in_progress` security findings when a linked
   * remediation session is deleted.
   */
  securityStore?: SecurityAuditStore;
  /** Optional ephemeral test Postgres DB service for immediate archive/delete cleanup. */
  ephemeralDbService?: {
    listSessionLeases?: (sessionId: string) => Promise<unknown[]>;
    dropSessionLeases: (sessionId: string, preloadedLeases?: unknown[]) => Promise<void>;
  };
  /**
   * Used to tear down persistent Playwright browsers when a computer-use
   * session is archived or deleted, and for the manual close-browser endpoint.
   */
  runnerHub?: {
    sendCloseBrowserSession?: (sessionId: string) => {
      sent: boolean;
      runnerId?: string;
      reason?: string;
    };
    /**
     * Drops the hub's in-memory worktree pin so a changed runner target is not
     * shadowed by the runner that held the previous target's worktree.
     */
    clearSessionRunner?: (sessionId: string) => void;
  };
}

export function registerSessionRoutes(app: FastifyInstance, deps: SessionRoutesDeps): void {
  const sseHeartbeatMs = deps.sseHeartbeatMs ?? 15_000;
  const activeSseClosers = new Set<() => void>();

  /**
   * Best-effort teardown of the session's persistent Playwright browser on the
   * runner that owns it. Never throws — archive/delete must not fail because a
   * runner is offline or the browser RPC could not be delivered.
   */
  const closeSessionBrowser = (sessionId: string): { sent: boolean; reason?: string } => {
    if (!deps.runnerHub?.sendCloseBrowserSession) {
      return { sent: false, reason: 'runner_hub_unavailable' };
    }
    try {
      return deps.runnerHub.sendCloseBrowserSession(sessionId);
    } catch {
      return { sent: false, reason: 'send_failed' };
    }
  };

  app.addHook('onClose', async () => {
    for (const close of activeSseClosers) {
      close();
    }
    activeSseClosers.clear();
  });

  app.get('/api/sessions', async (request) => {
    const query = ListSessionsQuerySchema.parse(request.query ?? {});
    const sessions = await deps.sessionStore.list({
      projectId: query.projectId,
      unassignedOnly: query.unassigned === 'true',
      includeArchived: query.includeArchived === 'false' ? false : true,
      repoId: query.repoId,
      status: query.status,
    });
    return { sessions };
  });

  app.post('/api/sessions', async (request, reply) => {
    const parsed = CreateSessionBodySchema.parse(request.body);
    try {
      const result = await deps.orchestrator.createSession(parsed);
      return reply.code(201).send(result);
    } catch (err) {
      if (err instanceof RepoNotFoundError || err instanceof ProjectNotFoundError) {
        return reply.code(404).send({ error: 'not_found', message: err.message });
      }
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    try {
      const detail = await deps.orchestrator.getSessionDetail(request.params.id);
      return detail;
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return reply.code(404).send({ error: 'not_found', message: err.message });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    const parsed = PatchSessionBodySchema.parse(request.body);
    if (parsed.projectId && deps.projectStore) {
      const proj = await deps.projectStore.getById(parsed.projectId);
      if (!proj) {
        return reply
          .code(404)
          .send({ error: 'not_found', message: `Project "${parsed.projectId}" not found` });
      }
    }
    if (parsed.repoId && deps.repoStore) {
      const repo = await deps.repoStore.getById(parsed.repoId);
      if (!repo) {
        return reply
          .code(404)
          .send({ error: 'not_found', message: `Repository "${parsed.repoId}" not found` });
      }
    }
    // Capture the prior target so we can drop the hub's worktree pin when it
    // changes; otherwise diff/ship/branch stay stuck on the old runner.
    let hadPreferredRunner = false;
    let previousPreferredRunner: string | null = null;
    if (parsed.preferredRunner !== undefined) {
      const existing = await deps.sessionStore.getById(request.params.id);
      hadPreferredRunner = existing !== null;
      previousPreferredRunner = existing?.preferredRunner ?? null;
    }

    const session = await deps.sessionStore.update(request.params.id, parsed);
    if (!session) {
      return reply.code(404).send({ error: 'not_found', message: 'Session not found' });
    }
    if (
      hadPreferredRunner &&
      deps.runnerHub?.clearSessionRunner &&
      previousPreferredRunner !== (session.preferredRunner ?? null)
    ) {
      deps.runnerHub.clearSessionRunner(session.id);
    }
    // Archiving a session tears down its persistent automation browser and ephemeral test DBs.
    if (parsed.archivedAt) {
      closeSessionBrowser(session.id);
      if (deps.ephemeralDbService) {
        void deps.ephemeralDbService.dropSessionLeases(session.id).catch(() => undefined);
      }
    }
    return { session };
  });

  app.delete<{ Params: { id: string } }>('/api/sessions/:id', async (request, reply) => {
    // Capture session-bound leases BEFORE deleting the session row, because
    // `ephemeral_db_leases.session_id` uses `ON DELETE SET NULL` — querying
    // after delete would always return 0 rows and leak the databases until TTL.
    const pendingLeases =
      deps.ephemeralDbService?.listSessionLeases
        ? await deps.ephemeralDbService.listSessionLeases(request.params.id).catch(() => undefined)
        : undefined;
    const deleted = await deps.sessionStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'Session not found' });
    }
    if (deps.securityStore) {
      try {
        await deps.securityStore.releaseInProgressFindingsBySession(request.params.id);
      } catch {
        // Best-effort cleanup; session deletion already succeeded.
      }
    }
    closeSessionBrowser(request.params.id);
    if (deps.ephemeralDbService) {
      void deps.ephemeralDbService
        .dropSessionLeases(request.params.id, pendingLeases)
        .catch(() => undefined);
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/browser/close',
    async (request, reply) => {
      const session = await deps.sessionStore.getById(request.params.id);
      if (!session) {
        return reply.code(404).send({ error: 'not_found', message: 'Session not found' });
      }
      const result = closeSessionBrowser(session.id);
      return reply.code(result.sent ? 202 : 200).send({
        closed: result.sent,
        ...(result.reason ? { reason: result.reason } : {}),
      });
    },
  );

  app.post<{ Params: { id: string } }>('/api/sessions/:id/messages', async (request, reply) => {
    const parsed = SendMessageBodySchema.parse(request.body);
    try {
      const result = await deps.orchestrator.sendMessage(request.params.id, parsed);
      return reply.code(result.queued ? 202 : 201).send(result);
    } catch (err) {
      if (err instanceof SessionNotFoundError || err instanceof RepoNotFoundError) {
        return reply.code(404).send({ error: 'not_found', message: err.message });
      }
      if (err instanceof DirtyWorktreeError || err instanceof BranchRolloverError) {
        return reply.code(409).send({ error: 'branch_rollover_conflict', message: err.message });
      }
      if (err instanceof RunnerUnavailableError) {
        return reply.code(503).send({ error: 'runner_unavailable', message: err.message });
      }
      if (err instanceof RunnerRpcTimeoutError) {
        return reply.code(504).send({ error: 'runner_timeout', message: err.message });
      }
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>('/api/sessions/:id/autopilot', async (request, reply) => {
    const parsed = ExecuteAutopilotBodySchema.parse(request.body ?? {});
    try {
      const result = await deps.orchestrator.executeInAutopilot(request.params.id, parsed);
      return reply.code(202).send(result);
    } catch (err) {
      if (err instanceof SessionNotFoundError || err instanceof RepoNotFoundError) {
        return reply.code(404).send({ error: 'not_found', message: err.message });
      }
      if (err instanceof DirtyWorktreeError || err instanceof BranchRolloverError) {
        return reply.code(409).send({ error: 'branch_rollover_conflict', message: err.message });
      }
      if (err instanceof RunnerUnavailableError) {
        return reply.code(503).send({ error: 'runner_unavailable', message: err.message });
      }
      if (err instanceof RunnerRpcTimeoutError) {
        return reply.code(504).send({ error: 'runner_timeout', message: err.message });
      }
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/follow-up-patch',
    async (request, reply) => {
      const parsed = FollowUpPatchBodySchema.parse(request.body ?? {});
      try {
        const result = await deps.orchestrator.startFollowUpPatch(request.params.id, parsed);
        return result;
      } catch (err) {
        if (err instanceof RepoRequiredError) {
          return reply.code(400).send({ error: 'repo_required', message: err.message });
        }
        if (err instanceof SessionNotFoundError || err instanceof RepoNotFoundError) {
          return reply.code(404).send({ error: 'not_found', message: err.message });
        }
        if (err instanceof DirtyWorktreeError || err instanceof BranchRolloverError) {
          return reply.code(409).send({ error: 'branch_rollover_conflict', message: err.message });
        }
        if (err instanceof RunnerUnavailableError) {
          return reply.code(503).send({ error: 'runner_unavailable', message: err.message });
        }
        if (err instanceof RunnerRpcTimeoutError) {
          return reply.code(504).send({ error: 'runner_timeout', message: err.message });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/sessions/:id/fork', async (request, reply) => {
    const parsed = ForkSessionBodySchema.parse(request.body ?? {});
    try {
      const result = await deps.orchestrator.forkFollowUpSession(request.params.id, parsed);
      return reply.code(201).send(result);
    } catch (err) {
      if (err instanceof SessionNotFoundError || err instanceof RepoNotFoundError) {
        return reply.code(404).send({ error: 'not_found', message: err.message });
      }
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/switch-model',
    async (request, reply) => {
      const parsed = SwitchModelBodySchema.parse(request.body ?? {});
      try {
        const session = await deps.orchestrator.switchModel(request.params.id, parsed);
        return { session };
      } catch (err) {
        if (err instanceof SessionNotFoundError) {
          return reply.code(404).send({ error: 'not_found', message: err.message });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/retry',
    async (request, reply) => {
      const parsed = RetryTurnBodySchema.parse(request.body ?? {});
      try {
        const result = await deps.orchestrator.retryLastTurn(request.params.id, parsed);
        return reply.code(202).send(result);
      } catch (err) {
        if (err instanceof SessionNotFoundError) {
          return reply.code(404).send({ error: 'not_found', message: err.message });
        }
        if (err instanceof NoUserMessageToRetryError) {
          return reply.code(400).send({ error: 'no_user_message', message: err.message });
        }
        if (err instanceof SessionShippingConflictError) {
          return reply.code(409).send({ error: 'session_shipping', message: err.message });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>('/api/sessions/:id/cancel', async (request, reply) => {
    const parsed = CancelTurnBodySchema.parse(request.body ?? {});
    try {
      const result = await deps.orchestrator.cancelActiveTurn(request.params.id, parsed.reason);
      return result;
    } catch (err) {
      if (err instanceof SessionNotFoundError) {
        return reply.code(404).send({ error: 'not_found', message: err.message });
      }
      throw err;
    }
  });

  app.post<{ Params: { id: string; promptId: string } }>(
    '/api/sessions/:id/queued-prompts/:promptId/send-now',
    async (request, reply) => {
      try {
        const result = await deps.orchestrator.sendQueuedPromptNow(
          request.params.id,
          request.params.promptId,
        );
        return reply.code(202).send(result);
      } catch (err) {
        if (err instanceof SessionNotFoundError || err instanceof QueuedPromptNotFoundError) {
          return reply.code(404).send({ error: 'not_found', message: err.message });
        }
        if (err instanceof RunnerRpcTimeoutError) {
          return reply.code(504).send({ error: 'runner_timeout', message: err.message });
        }
        throw err;
      }
    },
  );

  app.delete<{ Params: { id: string; promptId: string } }>(
    '/api/sessions/:id/queued-prompts/:promptId',
    async (request, reply) => {
      try {
        const result = await deps.orchestrator.removeQueuedPrompt(
          request.params.id,
          request.params.promptId,
        );
        return reply.code(200).send(result);
      } catch (err) {
        if (err instanceof SessionNotFoundError || err instanceof QueuedPromptNotFoundError) {
          return reply.code(404).send({ error: 'not_found', message: err.message });
        }
        throw err;
      }
    },
  );

  app.get<{ Params: { id: string } }>('/api/sessions/:id/stream', async (request, reply) => {
    const session = await deps.sessionStore.getById(request.params.id);
    if (!session) {
      return reply.code(404).send({ error: 'not_found', message: 'Session not found' });
    }

    const existingHeaders = reply.getHeaders();
    const rawHeaders: Record<string, string | number | readonly string[]> = {};
    for (const [k, v] of Object.entries(existingHeaders)) {
      if (v !== undefined) {
        rawHeaders[k] = v;
      }
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      ...rawHeaders,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });

    reply.raw.write(`: connected ${session.id}\n\n`);

    const headerLastEventId = request.headers['last-event-id'];
    const queryLastEventId = (request.query as { lastEventId?: unknown } | undefined)?.lastEventId;
    const lastEventId =
      (typeof headerLastEventId === 'string' && headerLastEventId.trim().length > 0
        ? headerLastEventId.trim()
        : Array.isArray(headerLastEventId) && headerLastEventId[0]?.trim()
          ? headerLastEventId[0].trim()
          : undefined) ??
      (typeof queryLastEventId === 'string' && queryLastEventId.trim().length > 0
        ? queryLastEventId.trim()
        : undefined);

    const writeEnvelope = (envelope: SessionEventEnvelope) => {
      if (reply.raw.writableEnded) return;
      reply.raw.write(
        `id: ${envelope.id}\nevent: ${envelope.event.type}\ndata: ${JSON.stringify(envelope.event)}\n\n`,
      );
    };

    let replaying = true;
    const queuedDuringReplay: SessionEventEnvelope[] = [];
    const sentEventIds = new Set<string>();

    const unsubscribe = deps.eventBus.subscribe(session.id, (envelope) => {
      if (replaying) {
        queuedDuringReplay.push(envelope);
        return;
      }
      writeEnvelope(envelope);
    });

    const replayEvents = deps.eventBus.getReplayEvents(session.id, lastEventId);
    for (const envelope of replayEvents) {
      sentEventIds.add(envelope.id);
      writeEnvelope(envelope);
    }

    for (const envelope of queuedDuringReplay) {
      if (sentEventIds.has(envelope.id)) continue;
      sentEventIds.add(envelope.id);
      writeEnvelope(envelope);
    }
    queuedDuringReplay.length = 0;
    sentEventIds.clear();
    replaying = false;

    const heartbeat = setInterval(() => {
      if (reply.raw.writableEnded) return;
      reply.raw.write(`: heartbeat ${new Date().toISOString()}\n\n`);
    }, sseHeartbeatMs);

    const cleanup = () => {
      clearInterval(heartbeat);
      unsubscribe();
      activeSseClosers.delete(cleanup);
      if (!reply.raw.writableEnded) {
        reply.raw.end();
      }
    };

    activeSseClosers.add(cleanup);
    request.raw.on('close', cleanup);
    request.raw.on('error', cleanup);
  });

  app.get<{ Params: { id: string } }>('/api/sessions/:id/artifacts', async (request, reply) => {
    const session = await deps.sessionStore.getById(request.params.id);
    if (!session) {
      return reply.code(404).send({ error: 'not_found', message: 'Session not found' });
    }
    const artifacts = await deps.sessionStore.listArtifacts(session.id);
    return { artifacts };
  });

  app.get<{ Params: { id: string; name: string } }>(
    '/api/sessions/:id/artifacts/:name',
    async (request, reply) => {
      const session = await deps.sessionStore.getById(request.params.id);
      if (!session) {
        return reply.code(404).send({ error: 'not_found', message: 'Session not found' });
      }
      const artifact = await deps.sessionStore.getArtifact(session.id, request.params.name);
      if (!artifact) {
        return reply.code(404).send({ error: 'not_found', message: 'Artifact not found' });
      }
      return { artifact };
    },
  );

  app.put<{ Params: { id: string; name: string } }>(
    '/api/sessions/:id/artifacts/:name',
    async (request, reply) => {
      const session = await deps.sessionStore.getById(request.params.id);
      if (!session) {
        return reply.code(404).send({ error: 'not_found', message: 'Session not found' });
      }
      const parsed = PutArtifactBodySchema.parse(request.body);
      const artifact = await deps.sessionStore.upsertArtifact(
        session.id,
        request.params.name,
        parsed,
      );

      deps.eventBus.publish(session.id, {
        type: 'artifact_updated',
        sessionId: session.id,
        turnId: `manual-${randomUUID().slice(0, 8)}`,
        timestamp: artifact.updatedAt,
        artifactId: artifact.id,
        kind: artifact.kind,
        title: artifact.name,
        content: artifact.content,
        version: artifact.version,
      });

      return { artifact };
    },
  );

  app.get<{ Params: { id: string } }>('/api/sessions/:id/diff', async (request, reply) => {
    try {
      const diff = await deps.orchestrator.getDiff(request.params.id);
      return { diff };
    } catch (err) {
      if (err instanceof RepoRequiredError) {
        return reply.code(400).send({ error: 'repo_required', message: err.message });
      }
      if (err instanceof SessionNotFoundError || err instanceof RepoNotFoundError) {
        return reply.code(404).send({ error: 'not_found', message: err.message });
      }
      if (err instanceof RunnerUnavailableError) {
        return reply.code(503).send({ error: 'runner_unavailable', message: err.message });
      }
      if (err instanceof RunnerRpcTimeoutError) {
        return reply.code(504).send({ error: 'runner_timeout', message: err.message });
      }
      throw err;
    }
  });
}
