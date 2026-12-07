import {
  BUILTIN_AGENTMESH_SKILLS,
  CreateCustomSkillSchema,
  UpdateCustomSkillSchema,
  type SkillInfo,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import type { ProjectStore } from '../projects/project-store.js';
import type { RunnerDispatcher } from '../runner/runner-hub.js';
import {
  customSkillToSkillInfo,
  type CustomSkillStore,
} from '../skills/custom-skill-store.js';

export interface SkillRoutesDeps {
  runnerDispatcher?: RunnerDispatcher;
  customSkillStore?: CustomSkillStore;
  projectStore?: ProjectStore;
}

export function registerSkillRoutes(app: FastifyInstance, deps: SkillRoutesDeps): void {
  app.get<{ Querystring: { projectId?: string } }>('/api/skills', async (request) => {
    const projectId = request.query.projectId?.trim() || undefined;
    const customSkills = deps.customSkillStore
      ? await deps.customSkillStore.list(
          projectId ? { projectId, includeGlobal: true } : undefined,
        )
      : [];
    const customInfos = customSkills.map(customSkillToSkillInfo);
    const baseSkills: SkillInfo[] = [...BUILTIN_AGENTMESH_SKILLS, ...customInfos];
    const dispatcher = deps.runnerDispatcher;

    if (!dispatcher || !dispatcher.hasOnlineRunner() || !dispatcher.listSkills) {
      return {
        runnerOnline: Boolean(dispatcher?.hasOnlineRunner()),
        runnerError: dispatcher?.hasOnlineRunner() ? null : 'No online runner connected',
        skills: baseSkills,
      };
    }

    try {
      const result = await dispatcher.listSkills();
      return {
        runnerOnline: true,
        runnerError: result.error ?? null,
        skills: [...baseSkills, ...result.skills],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to list runner skills';
      return {
        runnerOnline: dispatcher.hasOnlineRunner(),
        runnerError: message,
        skills: baseSkills,
      };
    }
  });

  app.get<{ Querystring: { projectId?: string; includeGlobal?: string } }>(
    '/api/skills/custom',
    async (request) => {
      if (!deps.customSkillStore) {
        return { skills: [] };
      }
      const projectId = request.query.projectId?.trim() || undefined;
      const includeGlobal = request.query.includeGlobal !== 'false';
      const skills = await deps.customSkillStore.list(
        projectId !== undefined ? { projectId, includeGlobal } : undefined,
      );
      return { skills };
    },
  );

  app.post('/api/skills/custom', async (request, reply) => {
    if (!deps.customSkillStore) {
      return reply
        .code(501)
        .send({ error: 'not_implemented', message: 'Custom skills store unavailable' });
    }
    const parsed = CreateCustomSkillSchema.parse(request.body);
    if (parsed.projectId && deps.projectStore) {
      const proj = await deps.projectStore.getById(parsed.projectId);
      if (!proj) {
        return reply
          .code(404)
          .send({ error: 'not_found', message: `Project "${parsed.projectId}" not found` });
      }
    }

    const skill = await deps.customSkillStore.create(parsed);
    return reply.code(201).send({
      skill,
      skillInfo: customSkillToSkillInfo(skill),
    });
  });

  app.patch<{ Params: { id: string } }>('/api/skills/custom/:id', async (request, reply) => {
    if (!deps.customSkillStore) {
      return reply
        .code(501)
        .send({ error: 'not_implemented', message: 'Custom skills store unavailable' });
    }
    const parsed = UpdateCustomSkillSchema.parse(request.body);
    if (parsed.projectId && deps.projectStore) {
      const proj = await deps.projectStore.getById(parsed.projectId);
      if (!proj) {
        return reply
          .code(404)
          .send({ error: 'not_found', message: `Project "${parsed.projectId}" not found` });
      }
    }

    const skill = await deps.customSkillStore.update(request.params.id, parsed);
    if (!skill) {
      return reply.code(404).send({ error: 'not_found', message: 'Custom skill not found' });
    }
    return {
      skill,
      skillInfo: customSkillToSkillInfo(skill),
    };
  });

  app.delete<{ Params: { id: string } }>('/api/skills/custom/:id', async (request, reply) => {
    if (!deps.customSkillStore) {
      return reply
        .code(501)
        .send({ error: 'not_implemented', message: 'Custom skills store unavailable' });
    }
    const deleted = await deps.customSkillStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'Custom skill not found' });
    }
    return { deleted: true };
  });
}
