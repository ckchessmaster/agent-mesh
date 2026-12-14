import type { FastifyInstance } from 'fastify';
import { HarnessTypeSchema } from '@agentmesh/shared';
import type { Pool } from 'pg';
import { checkDbHealth } from '../db/index.js';
import type { AttachmentStorage } from '../storage/s3.js';

export interface HealthRouteDeps {
  pool?: Pool;
  attachmentStorage: AttachmentStorage;
}

export function registerHealthRoutes(app: FastifyInstance, deps: HealthRouteDeps): void {
  const startedAt = Date.now();

  const livenessHandler = async () => ({
    status: 'ok',
    service: '@agentmesh/server',
    harnesses: HarnessTypeSchema.options,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
  });

  app.get('/healthz', { logLevel: 'silent' }, livenessHandler);
  app.get('/health', { logLevel: 'silent' }, livenessHandler);

  app.get('/readyz', { logLevel: 'silent' }, async (_request, reply) => {
    const dbOk = deps.pool ? await checkDbHealth(deps.pool) : true;
    const storageHealth = await deps.attachmentStorage.healthCheck();

    const ready = dbOk && storageHealth.ok;
    const payload = {
      status: ready ? 'ready' : 'not_ready',
      checks: {
        database: deps.pool
          ? { ok: dbOk }
          : { ok: true, mode: 'in_memory' },
        storage: storageHealth,
      },
    };

    return reply.code(ready ? 200 : 503).send(payload);
  });
}
