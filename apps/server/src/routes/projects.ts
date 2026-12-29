import {
  ArtifactKindSchema,
  CreateProjectInputSchema,
  UpdateProjectInputSchema,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ProjectSlugConflictError } from '../projects/project-store.js';
import type { ProjectDto, ProjectStore } from '../projects/project-store.js';
import type { RepoDto, RepoStore } from '../repos/repo-service.js';
import type { UsageLedgerStore } from '../routing/usage-store.js';
import type { SessionStore } from '../sessions/session-store.js';
import type { ShipRunStore } from '../ship/ship-store.js';
import { isActiveShipRunStatus } from '../ship/ship-store.js';
import type { AttachmentStorage } from '../storage/s3.js';

export interface ProjectSummaryDto extends ProjectDto {
  repoIds: string[];
  sessionCount: number;
  activeSessionCount: number;
  openPrCount: number;
}

export interface ProjectRoutesDeps {
  projectStore: ProjectStore;
  repoStore: RepoStore;
  sessionStore: SessionStore;
  usageStore: UsageLedgerStore;
  shipStore: ShipRunStore;
  attachmentStorage: AttachmentStorage;
  /** May be a getter so the system settings store can adjust it live. */
  maxAttachmentBytes: number | (() => number);
}

const LinkRepoBodySchema = z.object({
  repoId: z.string().min(1),
  isPrimary: z.boolean().optional(),
});

const PutProjectArtifactBodySchema = z.object({
  kind: ArtifactKindSchema.optional(),
  content: z.string(),
});

const PromoteArtifactBodySchema = z.object({
  sessionId: z.string().min(1),
  artifactName: z.string().min(1),
  targetName: z.string().min(1).optional(),
});

const UpsertEnvBodySchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Env key must start with a letter or _ and contain only A-Z, 0-9, _'),
  value: z.string(),
  isSecret: z.boolean().optional(),
  description: z.string().max(500).nullable().optional(),
});

const DeleteProjectBodySchema = z
  .object({
    deleteSessions: z.boolean().optional(),
  })
  .optional();

function sanitizeDownloadFilename(name: string): string {
  return name.replace(/["\r\n\\/]+/g, '_') || 'download';
}

export function registerProjectRoutes(app: FastifyInstance, deps: ProjectRoutesDeps): void {
  app.get('/api/projects', async () => {
    const [projectsList, allLinks, allSessions] = await Promise.all([
      deps.projectStore.list(),
      deps.projectStore.listAllRepoLinks(),
      deps.sessionStore.list({ includeArchived: true }),
    ]);

    const allSessionIds = allSessions.map((s) => s.id);
    const allShipRuns = await deps.shipStore.listBySessionIds(allSessionIds);
    const shipRunsBySession = new Map<string, typeof allShipRuns>();
    for (const run of allShipRuns) {
      const list = shipRunsBySession.get(run.sessionId) ?? [];
      list.push(run);
      shipRunsBySession.set(run.sessionId, list);
    }

    const repoIdsByProject = new Map<string, string[]>();
    for (const link of allLinks) {
      const list = repoIdsByProject.get(link.projectId) ?? [];
      list.push(link.repoId);
      repoIdsByProject.set(link.projectId, list);
    }

    const summaries: ProjectSummaryDto[] = projectsList.map((proj) => {
      const projSessions = allSessions.filter((s) => s.projectId === proj.id);
      const activeSessionCount = projSessions.filter(
        (s) => s.status === 'running' || s.status === 'queued' || s.status === 'shipping',
      ).length;
      const openPrCount = projSessions.reduce((acc, s) => {
        const runs = shipRunsBySession.get(s.id) ?? [];
        return acc + runs.filter((r) => isActiveShipRunStatus(r.status) && r.prNumber !== null).length;
      }, 0);

      return {
        ...proj,
        repoIds: repoIdsByProject.get(proj.id) ?? [],
        sessionCount: projSessions.length,
        activeSessionCount,
        openPrCount,
      };
    });

    return { projects: summaries };
  });

  app.post('/api/projects', async (request, reply) => {
    const parsed = CreateProjectInputSchema.parse(request.body);

    if (parsed.repoIds && parsed.repoIds.length > 0) {
      for (const repoId of parsed.repoIds) {
        const repo = await deps.repoStore.getById(repoId);
        if (!repo) {
          return reply.code(404).send({
            error: 'not_found',
            message: `Repository "${repoId}" not found`,
          });
        }
      }
    }

    try {
      const project = await deps.projectStore.create(parsed);
      const repoIds = await deps.projectStore.listLinkedRepoIds(project.id);
      return reply.code(201).send({
        project: {
          ...project,
          repoIds,
          sessionCount: 0,
          activeSessionCount: 0,
          openPrCount: 0,
        },
      });
    } catch (err) {
      if (err instanceof ProjectSlugConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id', async (request, reply) => {
    const project = await deps.projectStore.getById(request.params.id);
    if (!project) {
      return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
    }

    const [repoLinks, allRepos, files, artifacts, envVars, projectSessions] = await Promise.all([
      deps.projectStore.listRepoLinks(project.id),
      deps.repoStore.list(),
      deps.projectStore.listFiles(project.id),
      deps.projectStore.listArtifacts(project.id),
      deps.projectStore.listEnvVars(project.id),
      deps.sessionStore.list({ projectId: project.id, includeArchived: true }),
    ]);

    const repoMap = new Map(allRepos.map((r) => [r.id, r]));
    const repos: Array<RepoDto & { isPrimary: boolean }> = [];
    for (const link of repoLinks) {
      const repo = repoMap.get(link.repoId);
      if (repo) {
        repos.push({ ...repo, isPrimary: link.isPrimary });
      }
    }

    const sessionIds = projectSessions.map((s) => s.id);
    const [usage, shipRuns] = await Promise.all([
      deps.usageStore.getRollup({ sessionIds }),
      deps.shipStore.listBySessionIds(sessionIds),
    ]);

    // Surface the live staging/upload cap so the UI can warn about files that will
    // be skipped on turn dispatch. Resolved per-request because it is user-configurable.
    const maxAttachmentBytes =
      typeof deps.maxAttachmentBytes === 'function'
        ? deps.maxAttachmentBytes()
        : deps.maxAttachmentBytes;

    return {
      project: {
        ...project,
        repoIds: repos.map((r) => r.id),
      },
      repos,
      files,
      artifacts,
      envVars,
      usage,
      shipRuns,
      maxAttachmentBytes,
    };
  });

  app.patch<{ Params: { id: string } }>('/api/projects/:id', async (request, reply) => {
    const parsed = UpdateProjectInputSchema.parse(request.body);
    try {
      const project = await deps.projectStore.update(request.params.id, parsed);
      if (!project) {
        return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
      }
      const repoIds = await deps.projectStore.listLinkedRepoIds(project.id);
      return {
        project: {
          ...project,
          repoIds,
        },
      };
    } catch (err) {
      if (err instanceof ProjectSlugConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      throw err;
    }
  });

  app.delete<{ Params: { id: string }; Querystring: { deleteSessions?: string } }>(
    '/api/projects/:id',
    async (request, reply) => {
      const project = await deps.projectStore.getById(request.params.id);
      if (!project) {
        return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
      }

      const bodyParsed = DeleteProjectBodySchema.parse(request.body);
      const deleteSessions =
        request.query.deleteSessions === 'true' || bodyParsed?.deleteSessions === true;

      if (deleteSessions) {
        await deps.sessionStore.deleteByProject(project.id);
      } else {
        await deps.sessionStore.clearProjectFromSessions(project.id);
      }

      const files = await deps.projectStore.listFiles(project.id);
      for (const file of files) {
        await deps.attachmentStorage.deleteAttachment(file.storageKey).catch(() => {});
      }

      await deps.projectStore.delete(project.id);
      return reply.code(204).send();
    },
  );

  // ---- Repo Linking ----

  app.post<{ Params: { id: string } }>('/api/projects/:id/repos', async (request, reply) => {
    const project = await deps.projectStore.getById(request.params.id);
    if (!project) {
      return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
    }
    const parsed = LinkRepoBodySchema.parse(request.body);
    const repo = await deps.repoStore.getById(parsed.repoId);
    if (!repo) {
      return reply.code(404).send({ error: 'not_found', message: 'Repository not found' });
    }
    const link = await deps.projectStore.linkRepo(project.id, repo.id, parsed.isPrimary ?? false);
    const repoIds = await deps.projectStore.listLinkedRepoIds(project.id);
    return reply.code(201).send({ link, repoIds });
  });

  app.delete<{ Params: { id: string; repoId: string } }>(
    '/api/projects/:id/repos/:repoId',
    async (request, reply) => {
      const project = await deps.projectStore.getById(request.params.id);
      if (!project) {
        return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
      }
      const unlinked = await deps.projectStore.unlinkRepo(project.id, request.params.repoId);
      if (!unlinked) {
        return reply.code(404).send({ error: 'not_found', message: 'Repository link not found' });
      }
      return reply.code(204).send();
    },
  );

  // ---- Project Files ----

  app.post<{ Params: { id: string } }>('/api/projects/:id/files', async (request, reply) => {
    const project = await deps.projectStore.getById(request.params.id);
    if (!project) {
      return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
    }

    if (!request.isMultipart()) {
      return reply.code(400).send({
        error: 'bad_request',
        message: 'Expected multipart/form-data upload',
      });
    }

    const maxAttachmentBytes =
      typeof deps.maxAttachmentBytes === 'function'
        ? deps.maxAttachmentBytes()
        : deps.maxAttachmentBytes;
    const filePart = await request.file({
      limits: {
        fileSize: maxAttachmentBytes,
        files: 1,
      },
    });
    if (!filePart) {
      return reply.code(400).send({
        error: 'bad_request',
        message: 'No file part provided in multipart upload',
      });
    }

    const buffer = await filePart.toBuffer();
    if (filePart.file.truncated) {
      return reply.code(413).send({
        error: 'payload_too_large',
        message: `File exceeds maximum size of ${maxAttachmentBytes} bytes`,
      });
    }

    const uploaded = await deps.attachmentStorage.uploadAttachment({
      sessionId: `project-${project.id}`,
      messageId: null,
      filename: filePart.filename || 'file',
      contentType: filePart.mimetype || 'application/octet-stream',
      body: buffer,
    });

    const file = await deps.projectStore.createFile(project.id, {
      id: uploaded.id,
      filename: uploaded.filename,
      mimeType: uploaded.mimeType,
      sizeBytes: uploaded.sizeBytes,
      storageKey: uploaded.storageKey,
      sha256: uploaded.sha256 ?? null,
    });

    return reply.code(201).send({ file });
  });

  app.get<{ Params: { id: string; fileId: string } }>(
    '/api/projects/:id/files/:fileId/download',
    async (request, reply) => {
      const file = await deps.projectStore.getFile(request.params.id, request.params.fileId);
      if (!file) {
        return reply.code(404).send({ error: 'not_found', message: 'Project file not found' });
      }

      const streamRes = await deps.attachmentStorage.getAttachmentStream(file.storageKey);
      if (!streamRes) {
        return reply.code(404).send({ error: 'not_found', message: 'File object not found in storage' });
      }

      reply.header('Content-Type', streamRes.contentType);
      if (typeof streamRes.contentLength === 'number') {
        reply.header('Content-Length', String(streamRes.contentLength));
      }
      reply.header(
        'Content-Disposition',
        `attachment; filename="${sanitizeDownloadFilename(file.filename)}"`,
      );
      reply.header('X-Content-Type-Options', 'nosniff');
      return reply.send(streamRes.stream);
    },
  );

  app.delete<{ Params: { id: string; fileId: string } }>(
    '/api/projects/:id/files/:fileId',
    async (request, reply) => {
      const file = await deps.projectStore.getFile(request.params.id, request.params.fileId);
      if (!file) {
        return reply.code(404).send({ error: 'not_found', message: 'Project file not found' });
      }
      await deps.attachmentStorage.deleteAttachment(file.storageKey).catch(() => {});
      await deps.projectStore.deleteFile(request.params.id, request.params.fileId);
      return reply.code(204).send();
    },
  );

  // ---- Project Shared Artifacts ----

  app.put<{ Params: { id: string; name: string } }>(
    '/api/projects/:id/artifacts/:name',
    async (request, reply) => {
      const project = await deps.projectStore.getById(request.params.id);
      if (!project) {
        return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
      }
      const parsed = PutProjectArtifactBodySchema.parse(request.body);
      const artifact = await deps.projectStore.upsertArtifact(
        project.id,
        request.params.name,
        parsed,
      );
      return { artifact };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/projects/:id/artifacts/promote',
    async (request, reply) => {
      const project = await deps.projectStore.getById(request.params.id);
      if (!project) {
        return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
      }
      const parsed = PromoteArtifactBodySchema.parse(request.body);
      const session = await deps.sessionStore.getById(parsed.sessionId);
      if (!session) {
        return reply.code(404).send({ error: 'not_found', message: 'Source session not found' });
      }
      const sourceArtifact = await deps.sessionStore.getArtifact(
        session.id,
        parsed.artifactName,
      );
      if (!sourceArtifact) {
        return reply.code(404).send({ error: 'not_found', message: 'Source artifact not found' });
      }

      const targetName = parsed.targetName?.trim() || sourceArtifact.name;
      const artifact = await deps.projectStore.upsertArtifact(project.id, targetName, {
        kind: sourceArtifact.kind,
        content: sourceArtifact.content,
        sourceSessionId: session.id,
      });
      return reply.code(201).send({ artifact });
    },
  );

  app.delete<{ Params: { id: string; artifactId: string } }>(
    '/api/projects/:id/artifacts/:artifactId',
    async (request, reply) => {
      const project = await deps.projectStore.getById(request.params.id);
      if (!project) {
        return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
      }
      const deleted = await deps.projectStore.deleteArtifact(
        project.id,
        request.params.artifactId,
      );
      if (!deleted) {
        return reply.code(404).send({ error: 'not_found', message: 'Project artifact not found' });
      }
      return reply.code(204).send();
    },
  );

  // ---- Project Encrypted Env Vars / Secrets ----

  app.put<{ Params: { id: string } }>('/api/projects/:id/env', async (request, reply) => {
    const project = await deps.projectStore.getById(request.params.id);
    if (!project) {
      return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
    }
    const parsed = UpsertEnvBodySchema.parse(request.body);
    const envVar = await deps.projectStore.upsertEnvVar(project.id, parsed);
    return { envVar };
  });

  app.delete<{ Params: { id: string; key: string } }>(
    '/api/projects/:id/env/:key',
    async (request, reply) => {
      const project = await deps.projectStore.getById(request.params.id);
      if (!project) {
        return reply.code(404).send({ error: 'not_found', message: 'Project not found' });
      }
      const deleted = await deps.projectStore.deleteEnvVar(project.id, request.params.key);
      if (!deleted) {
        return reply.code(404).send({ error: 'not_found', message: 'Environment variable not found' });
      }
      return reply.code(204).send();
    },
  );
}
