import type { FastifyInstance } from 'fastify';
import {
  PatchSystemSettingsInputSchema,
  ResetSystemSettingsInputSchema,
  type SystemSettingsResponse,
} from '@agentmesh/shared';
import type { SystemSettingsService } from '../settings/system-settings-store.js';

export interface SystemSettingsRoutesDeps {
  settingsService: SystemSettingsService;
}

function resolveUpdatedBy(user: { email?: string; subject?: string } | undefined): string {
  return user?.email ?? user?.subject ?? 'unknown';
}

export function registerSettingsRoutes(
  app: FastifyInstance,
  deps: SystemSettingsRoutesDeps,
): void {
  const { settingsService } = deps;

  app.get('/api/settings', async (): Promise<SystemSettingsResponse> => {
    return settingsService.getSnapshot();
  });

  app.patch('/api/settings', async (request, reply) => {
    // .strict() rejects unknown/Helm-locked keys with a ZodError -> 400 via the
    // global error handler.
    const patch = PatchSystemSettingsInputSchema.parse(request.body);
    const updatedBy = resolveUpdatedBy(request.user);
    const response = await settingsService.patch(patch, updatedBy);
    request.log.info(
      {
        audit: 'system_settings_updated',
        updatedBy,
        changedKeys: Object.keys(patch).filter(
          (key) => (patch as Record<string, unknown>)[key] !== undefined,
        ),
      },
      'system settings updated',
    );
    return reply.code(200).send(response);
  });

  app.post('/api/settings/reset', async (request, reply) => {
    const input = ResetSystemSettingsInputSchema.parse(request.body ?? {});
    const updatedBy = resolveUpdatedBy(request.user);
    const response = await settingsService.reset(input, updatedBy);
    request.log.info(
      {
        audit: 'system_settings_reset',
        updatedBy,
        section: input.section ?? null,
        keys: input.keys ?? null,
      },
      'system settings reset',
    );
    return reply.code(200).send(response);
  });
}