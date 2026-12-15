import {
  CreateRunnerTokenInputSchema,
  UpdateRunnerTokenInputSchema,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import type { RunnerHub } from '../runner/runner-hub.js';
import {
  RunnerTokenConflictError,
  type RunnerTokenStore,
} from '../runner/runner-token-store.js';

export interface RunnerTokenRoutesDeps {
  runnerTokenStore: RunnerTokenStore;
  runnerHub?: RunnerHub;
}

export function registerRunnerTokenRoutes(
  app: FastifyInstance,
  deps: RunnerTokenRoutesDeps,
): void {
  app.get('/api/runner-tokens', async () => {
    const runnerTokens = await deps.runnerTokenStore.list();
    return { runnerTokens };
  });

  app.post('/api/runner-tokens', async (request, reply) => {
    const parsed = CreateRunnerTokenInputSchema.parse(request.body);
    try {
      const created = await deps.runnerTokenStore.create(parsed.name, {
        labels: parsed.labels,
        priority: parsed.priority,
        dedicated: parsed.dedicated,
        agentExecution: parsed.agentExecution,
        gpuInference: parsed.gpuInference,
      });
      return reply.code(201).send(created);
    } catch (err) {
      if (err instanceof RunnerTokenConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>(
    '/api/runner-tokens/:id',
    async (request, reply) => {
      const parsed = UpdateRunnerTokenInputSchema.parse(request.body);
      const updated = await deps.runnerTokenStore.update(request.params.id, {
        labels: parsed.labels,
        priority: parsed.priority,
        dedicated: parsed.dedicated,
        agentExecution: parsed.agentExecution,
        gpuInference: parsed.gpuInference,
      });
      if (!updated) {
        return reply.code(404).send({
          error: 'not_found',
          message: 'Runner token not found',
        });
      }
      deps.runnerHub?.applyTokenOverrides(updated.id, {
        labels: updated.labels ?? null,
        priority: updated.priority ?? null,
        dedicated: updated.dedicated ?? null,
        agentExecution: updated.agentExecution ?? null,
        gpuInference: updated.gpuInference ?? null,
      });
      return { runnerToken: updated };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/api/runner-tokens/:id',
    async (request, reply) => {
      const deleted = await deps.runnerTokenStore.delete(request.params.id);
      if (!deleted) {
        return reply.code(404).send({
          error: 'not_found',
          message: 'Runner token not found',
        });
      }
      deps.runnerHub?.disconnectByTokenId(request.params.id);
      return reply.code(204).send();
    },
  );
}
