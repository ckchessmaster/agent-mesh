import type { FastifyInstance } from 'fastify';
import {
  CreateGitHubPatBodySchema,
  GitHubPatConflictError,
  UpdateGitHubPatBodySchema,
} from '../repos/github-pat-store.js';
import type { GitHubPatStore } from '../repos/github-pat-store.js';

export function registerGitHubPatRoutes(
  app: FastifyInstance,
  githubPatStore: GitHubPatStore,
): void {
  app.get('/api/github-pats', async () => {
    const githubPats = await githubPatStore.list();
    return { githubPats };
  });

  app.get<{ Params: { id: string } }>('/api/github-pats/:id', async (request, reply) => {
    const githubPat = await githubPatStore.getById(request.params.id);
    if (!githubPat) {
      return reply.code(404).send({ error: 'not_found', message: 'GitHub PAT not found' });
    }
    return { githubPat };
  });

  app.post('/api/github-pats', async (request, reply) => {
    const parsed = CreateGitHubPatBodySchema.parse(request.body);
    try {
      const githubPat = await githubPatStore.create(parsed);
      return reply.code(201).send({ githubPat });
    } catch (err) {
      if (err instanceof GitHubPatConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>('/api/github-pats/:id', async (request, reply) => {
    const parsed = UpdateGitHubPatBodySchema.parse(request.body);
    try {
      const githubPat = await githubPatStore.update(request.params.id, parsed);
      if (!githubPat) {
        return reply.code(404).send({ error: 'not_found', message: 'GitHub PAT not found' });
      }
      return { githubPat };
    } catch (err) {
      if (err instanceof GitHubPatConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      throw err;
    }
  });

  app.delete<{ Params: { id: string } }>('/api/github-pats/:id', async (request, reply) => {
    const deleted = await githubPatStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'GitHub PAT not found' });
    }
    return reply.code(204).send();
  });
}
