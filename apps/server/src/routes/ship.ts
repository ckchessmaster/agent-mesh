import {
  ReleaseBumpSchema,
  ReleaseTagStrategySchema,
  RetryShipInputSchema,
  ShipPolicyModeSchema,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { RunnerRpcTimeoutError, RunnerUnavailableError } from '../runner/runner-hub.js';
import {
  BranchRolloverError,
  DirtyWorktreeError,
  RepoNotFoundError,
  SessionNotFoundError,
} from '../sessions/session-orchestrator.js';
import {
  ShipRunAlreadyActiveError,
  ShipRunNotFoundError,
  ShipValidationError,
} from '../ship/ship-runner.js';
import type { ShipRunner } from '../ship/ship-runner.js';
import type { ShipRunStore } from '../ship/ship-store.js';

export const StartShipBodySchema = z
  .object({
    mode: ShipPolicyModeSchema.optional(),
    defaultBaseBranch: z.string().min(1).optional(),
    requireCiPass: z.boolean().optional(),
    autoFixCi: z.boolean().optional(),
    maxCiFixAttempts: z.number().int().min(0).max(10).optional(),
    enablePrReview: z.boolean().optional(),
    maxReviewFixAttempts: z.number().int().min(0).max(10).optional(),
    squashMerge: z.boolean().optional(),
    deleteBranchOnMerge: z.boolean().optional(),
    releaseBump: ReleaseBumpSchema.optional(),
    tagPrefix: z.string().optional(),
    createGithubRelease: z.boolean().optional(),
    releaseBranch: z.string().min(1).optional(),
    releaseVersion: z.string().min(1).max(120).optional(),
    releaseTagStrategy: ReleaseTagStrategySchema.optional(),
    prTitle: z.string().min(1).max(300).optional(),
    prBody: z.string().max(20_000).optional(),
    title: z.string().min(1).max(300).optional(),
    body: z.string().max(20_000).optional(),
    commitMessage: z.string().min(1).max(500).optional(),
  })
  .default({});

export interface ShipRoutesDeps {
  shipRunner: ShipRunner;
  shipStore: ShipRunStore;
}

export function registerShipRoutes(app: FastifyInstance, deps: ShipRoutesDeps): void {
  app.post<{ Params: { id: string } }>('/api/sessions/:id/ship', async (request, reply) => {
    const raw = StartShipBodySchema.parse(request.body ?? {});
    const parsed = {
      ...raw,
      prTitle: raw.prTitle ?? raw.title,
      prBody: raw.prBody ?? raw.body,
    };
    try {
      const shipRun = await deps.shipRunner.startShip(request.params.id, {
        ...parsed,
        asyncDispatch: true,
      });
      return reply.code(201).send({ shipRun });
    } catch (err) {
      if (err instanceof SessionNotFoundError || err instanceof RepoNotFoundError) {
        return reply.code(404).send({ error: 'not_found', message: err.message });
      }
      if (err instanceof ShipValidationError) {
        return reply.code(400).send({ error: 'ship_validation_error', message: err.message });
      }
      if (err instanceof ShipRunAlreadyActiveError) {
        return reply.code(409).send({
          error: 'ship_already_active',
          message: err.message,
          shipRunId: err.shipRunId,
        });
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

  app.get<{ Params: { id: string } }>('/api/sessions/:id/ship', async (request) => {
    const [runs, effectivePolicy] = await Promise.all([
      deps.shipStore.listBySession(request.params.id),
      deps.shipRunner.getEffectiveRetryLimits(request.params.id),
    ]);
    return {
      shipRun: runs[0] ?? null,
      runs,
      history: runs,
      effectivePolicy,
    };
  });

  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/ship/cancel',
    async (request, reply) => {
      try {
        const shipRun = await deps.shipRunner.cancelShip(request.params.id);
        return { shipRun };
      } catch (err) {
        if (err instanceof ShipRunNotFoundError || err instanceof SessionNotFoundError) {
          return reply.code(404).send({ error: 'not_found', message: err.message });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/ship/retry',
    async (request, reply) => {
      const parsed = RetryShipInputSchema.parse(request.body ?? {});
      try {
        const shipRun = await deps.shipRunner.retryShip(request.params.id, {
          ...parsed,
          asyncDispatch: true,
        });
        return { shipRun };
      } catch (err) {
        if (
          err instanceof ShipRunNotFoundError ||
          err instanceof SessionNotFoundError ||
          err instanceof RepoNotFoundError
        ) {
          return reply.code(404).send({ error: 'not_found', message: err.message });
        }
        if (err instanceof ShipValidationError) {
          return reply.code(400).send({ error: 'ship_validation_error', message: err.message });
        }
        if (err instanceof ShipRunAlreadyActiveError) {
          return reply.code(409).send({
            error: 'ship_already_active',
            message: err.message,
            shipRunId: err.shipRunId,
          });
        }
        if (err instanceof DirtyWorktreeError || err instanceof BranchRolloverError) {
          return reply.code(409).send({
            error: 'branch_rollover_conflict',
            message: err.message,
          });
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

  app.post<{ Params: { id: string } }>(
    '/api/sessions/:id/ship/skip-review',
    async (request, reply) => {
      try {
        const shipRun = await deps.shipRunner.skipPrReview(request.params.id, {
          asyncDispatch: true,
        });
        return { shipRun };
      } catch (err) {
        if (
          err instanceof ShipRunNotFoundError ||
          err instanceof SessionNotFoundError ||
          err instanceof RepoNotFoundError
        ) {
          return reply.code(404).send({ error: 'not_found', message: err.message });
        }
        if (err instanceof ShipValidationError) {
          return reply.code(400).send({ error: 'ship_validation_error', message: err.message });
        }
        if (err instanceof ShipRunAlreadyActiveError) {
          return reply.code(409).send({
            error: 'ship_already_active',
            message: err.message,
            shipRunId: err.shipRunId,
          });
        }
        if (err instanceof DirtyWorktreeError || err instanceof BranchRolloverError) {
          return reply.code(409).send({
            error: 'branch_rollover_conflict',
            message: err.message,
          });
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
}
