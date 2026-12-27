import {
  SecurityFindingCategorySchema,
  SecurityFindingSeveritySchema,
  SecurityFindingStatusSchema,
  TriggerSecurityFixInputSchema,
  UpdateSecurityFindingStatusInputSchema,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  SecurityScanError,
  type SecurityAuditService,
} from '../security/security-audit-service.js';
import type { SecurityAuditStore } from '../security/security-audit-store.js';

const SecurityQuerySchema = z.object({
  repoId: z.string().min(1).optional(),
  category: SecurityFindingCategorySchema.optional(),
  severity: SecurityFindingSeveritySchema.optional(),
  status: SecurityFindingStatusSchema.optional(),
});

export interface SecurityRoutesDeps {
  securityStore: SecurityAuditStore;
  securityService: SecurityAuditService;
}

export function registerSecurityRoutes(
  app: FastifyInstance,
  deps: SecurityRoutesDeps,
): void {
  app.post('/api/security/scan-all', async (_request, reply) => {
    const result = await deps.securityService.scanAllProjects('manual');
    return reply.code(202).send(result);
  });

  app.get<{ Params: { id: string } }>(
    '/api/projects/:id/security',
    async (request, reply) => {
      const query = SecurityQuerySchema.parse(request.query);
      try {
        return await deps.securityService.getProjectSecurityOverview(
          request.params.id,
          query,
        );
      } catch (err) {
        if (err instanceof SecurityScanError) {
          return reply.code(err.statusCode).send({ error: err.code, message: err.message });
        }
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/projects/:id/security/scan',
    async (request, reply) => {
      try {
        const scans = await deps.securityService.triggerProjectScan(
          request.params.id,
          'manual',
        );
        return reply.code(202).send({ scans });
      } catch (err) {
        if (err instanceof SecurityScanError) {
          return reply.code(err.statusCode).send({ error: err.code, message: err.message });
        }
        throw err;
      }
    },
  );

  app.patch<{ Params: { id: string; findingId: string } }>(
    '/api/projects/:id/security/findings/:findingId',
    async (request, reply) => {
      const parsed = UpdateSecurityFindingStatusInputSchema.parse(request.body);
      const updated = await deps.securityStore.updateFindingStatus(
        request.params.id,
        request.params.findingId,
        parsed.status,
        {
          resolvedReason: parsed.status === 'resolved' ? 'manual' : null,
          clearSessionId: parsed.status === 'open',
        },
      );
      if (!updated) {
        return reply
          .code(404)
          .send({ error: 'not_found', message: 'Security finding not found' });
      }
      return { finding: updated };
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/projects/:id/security/fix',
    async (request, reply) => {
      const parsed = TriggerSecurityFixInputSchema.parse(request.body);
      try {
        const result = await deps.securityService.fixFindings(
          request.params.id,
          parsed.findingIds,
        );
        return reply.code(201).send(result);
      } catch (err) {
        if (err instanceof SecurityScanError) {
          return reply.code(err.statusCode).send({ error: err.code, message: err.message });
        }
        throw err;
      }
    },
  );
}
