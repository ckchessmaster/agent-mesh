import type { FastifyInstance } from 'fastify';
import {
  CreateRepoBodySchema,
  InvalidGitHubPatError,
  RepoConflictError,
  UpdateRepoBodySchema,
} from '../repos/repo-service.js';
import type { RepoStore } from '../repos/repo-service.js';

export function registerRepoRoutes(app: FastifyInstance, repoStore: RepoStore): void {
  app.get('/api/repos', async () => {
    const list = await repoStore.list();
    return { repos: list };
  });

  app.get<{ Params: { id: string } }>('/api/repos/:id', async (request, reply) => {
    const repo = await repoStore.getById(request.params.id);
    if (!repo) {
      return reply.code(404).send({ error: 'not_found', message: 'Repository not found' });
    }
    return { repo };
  });

  app.post('/api/repos', async (request, reply) => {
    const parsed = CreateRepoBodySchema.parse(request.body);
    try {
      const repo = await repoStore.create(parsed);
      return reply.code(201).send({ repo });
    } catch (err) {
      if (err instanceof RepoConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      if (err instanceof InvalidGitHubPatError) {
        return reply.code(400).send({ error: 'invalid_github_pat', message: err.message });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>('/api/repos/:id', async (request, reply) => {
    const parsed = UpdateRepoBodySchema.parse(request.body);
    try {
      const repo = await repoStore.update(request.params.id, parsed);
      if (!repo) {
        return reply.code(404).send({ error: 'not_found', message: 'Repository not found' });
      }
      return { repo };
    } catch (err) {
      if (err instanceof RepoConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      if (err instanceof InvalidGitHubPatError) {
        return reply.code(400).send({ error: 'invalid_github_pat', message: err.message });
      }
      throw err;
    }
  });

  app.delete<{ Params: { id: string } }>('/api/repos/:id', async (request, reply) => {
    const deleted = await repoStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'Repository not found' });
    }
    return reply.code(204).send();
  });
}
