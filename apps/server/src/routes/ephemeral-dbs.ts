import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  EphemeralDbError,
  type EphemeralDbService,
} from '../ephemeral-db/ephemeral-db-service.js';
import {
  extractBearerTokenFromHeader,
  verifyMemoryTurnToken,
  type MemoryTurnTokenPayload,
} from '../memories/memory-token.js';

/** Public (user-auth bypassing) path prefix guarded by the turn token middleware. */
export const RUNNER_EPHEMERAL_DB_PUBLIC_PATH = '/api/runner/ephemeral-dbs';

declare module 'fastify' {
  interface FastifyRequest {
    ephemeralDbTurnToken?: MemoryTurnTokenPayload;
  }
}

export interface EphemeralDbRunnerRoutesDeps {
  ephemeralDbService: EphemeralDbService;
  /** HMAC secret used to verify runner turn tokens (same subkey as memory turn tokens). */
  turnTokenSecret: string | Buffer;
  /** Optional runnerId lookup for selecting in-cluster vs LAN endpoint automatically. */
  getSessionLastRunnerId?: (sessionId: string) => Promise<string | null>;
  now?: () => Date;
}

const CreateRunnerDbBodySchema = z.object({
  runnerId: z.string().trim().min(1).max(200).optional(),
  forceNew: z.boolean().optional(),
});

function toLeaseSummary(lease: {
  id: string;
  dbName: string;
  roleName: string;
  sessionId: string | null;
  projectId: string | null;
  runnerId: string | null;
  endpointType: string;
  status: string;
  createdAt: string;
  lastUsedAt: string;
  expiresAt: string;
  droppedAt: string | null;
  dropAttempts: number;
  lastError: string | null;
}) {
  return {
    leaseId: lease.id,
    dbName: lease.dbName,
    roleName: lease.roleName,
    sessionId: lease.sessionId,
    projectId: lease.projectId,
    runnerId: lease.runnerId,
    endpointType: lease.endpointType,
    status: lease.status,
    createdAt: lease.createdAt,
    lastUsedAt: lease.lastUsedAt,
    expiresAt: lease.expiresAt,
    droppedAt: lease.droppedAt,
    dropAttempts: lease.dropAttempts,
    lastError: lease.lastError,
  };
}

export function registerEphemeralDbRunnerRoutes(
  app: FastifyInstance,
  deps: EphemeralDbRunnerRoutesDeps,
): void {
  void app.register(
    async (runnerApp) => {
      runnerApp.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        const token = extractBearerTokenFromHeader(request.headers.authorization);
        if (!token) {
          return reply.code(401).send({
            error: 'unauthorized',
            message: 'A turn token is required (Authorization: Bearer <token>).',
          });
        }
        const payload = verifyMemoryTurnToken(deps.turnTokenSecret, token, {
          nowMs: (deps.now ?? (() => new Date()))().getTime(),
        });
        if (!payload) {
          return reply.code(401).send({
            error: 'unauthorized',
            message: 'Invalid or expired turn token.',
          });
        }
        request.ephemeralDbTurnToken = payload;
      });

      runnerApp.get('/', async (request) => {
        const token = request.ephemeralDbTurnToken!;
        const leases = await deps.ephemeralDbService.store.listActiveBySession(token.sessionId);
        return {
          leases: leases.map(toLeaseSummary),
        };
      });

      runnerApp.post('/', async (request, reply) => {
        const token = request.ephemeralDbTurnToken!;
        const body = CreateRunnerDbBodySchema.parse(request.body ?? {});
        const runnerId =
          body.runnerId ??
          (deps.getSessionLastRunnerId
            ? await deps.getSessionLastRunnerId(token.sessionId).catch(() => null)
            : null);

        try {
          const created = await deps.ephemeralDbService.create({
            sessionId: token.sessionId,
            projectId: token.projectId ?? null,
            runnerId,
            forceNew: body.forceNew,
          });
          return reply.code(201).send(created);
        } catch (err) {
          if (err instanceof EphemeralDbError) {
            return reply.code(err.statusCode).send({
              error: err.code,
              message: err.message,
            });
          }
          throw err;
        }
      });

      runnerApp.delete<{ Params: { idOrName: string } }>(
        '/:idOrName',
        async (request, reply) => {
          const token = request.ephemeralDbTurnToken!;
          const key = request.params.idOrName.trim();
          const lease =
            (await deps.ephemeralDbService.store.getById(key)) ??
            (await deps.ephemeralDbService.store.getByDbName(key));
          if (!lease) {
            return reply.code(404).send({
              error: 'not_found',
              message: `Ephemeral database "${key}" not found.`,
            });
          }
          // Strict session isolation: a turn can only drop its own session's DBs
          if (lease.sessionId !== token.sessionId) {
            return reply.code(403).send({
              error: 'forbidden',
              message: 'Cannot drop an ephemeral database belonging to another session.',
            });
          }
          try {
            const result = await deps.ephemeralDbService.dropLease(lease);
            return reply.code(200).send(result);
          } catch (err) {
            if (err instanceof EphemeralDbError) {
              return reply.code(err.statusCode).send({
                error: err.code,
                message: err.message,
              });
            }
            throw err;
          }
        },
      );
    },
    { prefix: RUNNER_EPHEMERAL_DB_PUBLIC_PATH },
  );
}
