import { BUILTIN_AGENTMESH_SKILLS, type SkillInfo } from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import type { RunnerDispatcher } from '../runner/runner-hub.js';

export interface SkillRoutesDeps {
  runnerDispatcher?: RunnerDispatcher;
}

export function registerSkillRoutes(app: FastifyInstance, deps: SkillRoutesDeps): void {
  app.get('/api/skills', async () => {
    const builtins: SkillInfo[] = [...BUILTIN_AGENTMESH_SKILLS];
    const dispatcher = deps.runnerDispatcher;

    if (!dispatcher || !dispatcher.hasOnlineRunner() || !dispatcher.listSkills) {
      return {
        runnerOnline: Boolean(dispatcher?.hasOnlineRunner()),
        runnerError: dispatcher?.hasOnlineRunner() ? null : 'No online runner connected',
        skills: builtins,
      };
    }

    try {
      const result = await dispatcher.listSkills();
      return {
        runnerOnline: true,
        runnerError: result.error ?? null,
        skills: [...builtins, ...result.skills],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to list runner skills';
      return {
        runnerOnline: dispatcher.hasOnlineRunner(),
        runnerError: message,
        skills: builtins,
      };
    }
  });
}
