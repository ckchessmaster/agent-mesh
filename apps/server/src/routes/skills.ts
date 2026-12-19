import { randomUUID } from 'node:crypto';
import {
  BUILTIN_AGENTMESH_SKILLS,
  buildSkillAssetDirKey,
  CreateCustomSkillSchema,
  MAX_NPX_SKILL_COMMIT_BODY_BYTES,
  NpxCommandParseError,
  NpxSkillCommitRequestSchema,
  NpxSkillPreviewRequestSchema,
  parseNpxSkillCommand,
  UpdateCustomSkillSchema,
  UpdateSkillPackageOptionsSchema,
  type CustomSkill,
  type SkillAssetSyncPackage,
  type SkillInfo,
  type SkillPackage,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import type { ProjectStore } from '../projects/project-store.js';
import {
  RunnerUnavailableError,
  type RunnerDispatcher,
  type RunnerHub,
} from '../runner/runner-hub.js';
import {
  customSkillToSkillInfo,
  type CustomSkillStore,
} from '../skills/custom-skill-store.js';
import type { SkillPackageStore } from '../skills/skill-package-store.js';

const WS_OPEN = 1;

export interface SkillRoutesDeps {
  runnerDispatcher?: RunnerDispatcher;
  runnerHub?: RunnerHub;
  customSkillStore?: CustomSkillStore;
  skillPackageStore?: SkillPackageStore;
  projectStore?: ProjectStore;
}

function parsePositiveInt(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function buildAssetSyncPackages(skills: readonly CustomSkill[]): SkillAssetSyncPackage[] {
  const out: SkillAssetSyncPackage[] = [];
  for (const s of skills) {
    if (s.companionFiles && s.companionFiles.length > 0) {
      out.push({
        slug: buildSkillAssetDirKey(s),
        files: s.companionFiles,
      });
    }
  }
  return out;
}

export function registerSkillRoutes(app: FastifyInstance, deps: SkillRoutesDeps): void {
  const hasPooledNpxRunner = (): boolean =>
    Boolean(deps.runnerDispatcher?.hasPooledNpxRunner?.());

  const broadcastSkillAssets = (
    skills: readonly CustomSkill[],
    removeSlugs: string[] = [],
  ): void => {
    const syncFn = deps.runnerDispatcher?.syncSkillAssets;
    if (!syncFn) return;
    const packages = buildAssetSyncPackages(skills);
    if (packages.length === 0 && removeSlugs.length === 0) return;
    try {
      syncFn.call(deps.runnerDispatcher, { packages, removeSlugs });
    } catch {
      // Non-fatal: companion asset sync is best-effort
    }
  };

  const enrichPackagesWithCounts = (
    packages: readonly SkillPackage[],
    skills: readonly CustomSkill[],
  ): SkillPackage[] => {
    const counts = new Map<string, number>();
    for (const s of skills) {
      if (s.packageId) {
        counts.set(s.packageId, (counts.get(s.packageId) ?? 0) + 1);
      }
    }
    return packages.map((p) => ({
      ...p,
      skillCount: counts.get(p.id) ?? 0,
    }));
  };

  app.get<{ Querystring: { projectId?: string } }>('/api/skills', async (request) => {
    const projectId = request.query.projectId?.trim() || undefined;
    const customSkills = deps.customSkillStore
      ? await deps.customSkillStore.list(
          projectId ? { projectId, includeGlobal: true } : undefined,
        )
      : [];
    const rawPackages = deps.skillPackageStore
      ? await deps.skillPackageStore.list(
          projectId ? { projectId, includeGlobal: true } : undefined,
        )
      : [];
    const packages = enrichPackagesWithCounts(rawPackages, customSkills);
    const packageNameById = new Map(packages.map((p) => [p.id, p.name]));
    const customInfos = customSkills.map((s) =>
      customSkillToSkillInfo(s, s.packageId ? packageNameById.get(s.packageId) ?? null : null),
    );
    const baseSkills: SkillInfo[] = [...BUILTIN_AGENTMESH_SKILLS, ...customInfos];
    const dispatcher = deps.runnerDispatcher;
    const npxSkillInstallAvailable = hasPooledNpxRunner();

    if (!dispatcher || !dispatcher.hasOnlineRunner() || !dispatcher.listSkills) {
      return {
        runnerOnline: Boolean(dispatcher?.hasOnlineRunner()),
        runnerError: dispatcher?.hasOnlineRunner() ? null : 'No online runner connected',
        npxSkillInstallAvailable,
        packages,
        skills: baseSkills,
      };
    }

    try {
      const result = await dispatcher.listSkills();
      return {
        runnerOnline: true,
        runnerError: result.error ?? null,
        npxSkillInstallAvailable,
        packages,
        skills: [...baseSkills, ...result.skills],
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to list runner skills';
      return {
        runnerOnline: dispatcher.hasOnlineRunner(),
        runnerError: message,
        npxSkillInstallAvailable,
        packages,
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

    const existing = await deps.customSkillStore.getById(request.params.id);
    const skill = await deps.customSkillStore.update(request.params.id, parsed);
    if (!skill) {
      return reply.code(404).send({ error: 'not_found', message: 'Custom skill not found' });
    }
    if (existing?.companionFiles && existing.companionFiles.length > 0) {
      const oldKey = buildSkillAssetDirKey(existing);
      const newKey = buildSkillAssetDirKey(skill);
      if (oldKey !== newKey) {
        broadcastSkillAssets([skill], [oldKey]);
      }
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
    const existing = await deps.customSkillStore.getById(request.params.id);
    const deleted = await deps.customSkillStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'Custom skill not found' });
    }
    if (existing?.companionFiles && existing.companionFiles.length > 0) {
      broadcastSkillAssets([], [buildSkillAssetDirKey(existing)]);
    }
    return { deleted: true };
  });

  // ---------------------------------------------------------------------------
  // npx Skill Packages (Preview, Commit, Update, Uninstall, Interactive PTY)
  // ---------------------------------------------------------------------------

  app.get<{ Querystring: { projectId?: string; includeGlobal?: string } }>(
    '/api/skills/packages',
    async (request) => {
      if (!deps.skillPackageStore) {
        return { packages: [], npxSkillInstallAvailable: hasPooledNpxRunner() };
      }
      const projectId = request.query.projectId?.trim() || undefined;
      const includeGlobal = request.query.includeGlobal !== 'false';
      const rawPackages = await deps.skillPackageStore.list(
        projectId !== undefined ? { projectId, includeGlobal } : undefined,
      );
      const customSkills = deps.customSkillStore
        ? await deps.customSkillStore.list(
            projectId !== undefined ? { projectId, includeGlobal } : undefined,
          )
        : [];
      return {
        packages: enrichPackagesWithCounts(rawPackages, customSkills),
        npxSkillInstallAvailable: hasPooledNpxRunner(),
      };
    },
  );

  app.post('/api/skills/npx/preview', async (request, reply) => {
    const body = NpxSkillPreviewRequestSchema.parse(request.body);
    let parsedCmd;
    try {
      parsedCmd = parseNpxSkillCommand(body.command);
    } catch (err) {
      if (err instanceof NpxCommandParseError) {
        return reply.code(400).send({ error: err.code, message: err.message });
      }
      throw err;
    }

    const installFn = deps.runnerDispatcher?.installNpxSkill;
    if (!installFn) {
      return reply.code(503).send({
        error: 'npx_runner_unavailable',
        message: 'No online pooled runner with npx available.',
      });
    }

    try {
      const result = await installFn.call(deps.runnerDispatcher, {
        args: parsedCmd.args,
      });
      return {
        command: parsedCmd.command,
        packageName: parsedCmd.packageName,
        args: parsedCmd.args,
        ok: result.ok,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        skills: result.skills,
        error: result.error ?? null,
      };
    } catch (err) {
      if (err instanceof RunnerUnavailableError) {
        return reply.code(503).send({ error: 'npx_runner_unavailable', message: err.message });
      }
      throw err;
    }
  });

  app.post(
    '/api/skills/npx/commit',
    { bodyLimit: MAX_NPX_SKILL_COMMIT_BODY_BYTES },
    async (request, reply) => {
    if (!deps.skillPackageStore || !deps.customSkillStore) {
      return reply
        .code(501)
        .send({ error: 'not_implemented', message: 'Skill package store unavailable' });
    }
    const body = NpxSkillCommitRequestSchema.parse(request.body);
    let parsedCmd;
    try {
      parsedCmd = parseNpxSkillCommand(body.command);
    } catch (err) {
      if (err instanceof NpxCommandParseError) {
        return reply.code(400).send({ error: err.code, message: err.message });
      }
      throw err;
    }

    if (body.projectId && deps.projectStore) {
      const proj = await deps.projectStore.getById(body.projectId);
      if (!proj) {
        return reply
          .code(404)
          .send({ error: 'not_found', message: `Project "${body.projectId}" not found` });
      }
    }

    const pkg = await deps.skillPackageStore.create({
      name: body.packageName?.trim() || parsedCmd.packageName,
      command: parsedCmd.command,
      projectId: body.projectId,
      defaultTriggerMode: body.defaultTriggerMode,
    });

    try {
      const upsertResult = await deps.customSkillStore.upsertPackageSkills({
        packageId: pkg.id,
        projectId: pkg.projectId,
        defaultTriggerMode: pkg.defaultTriggerMode,
        candidates: body.selectedSkills,
      });

      broadcastSkillAssets(upsertResult.skills, upsertResult.removedSlugs);

      return reply.code(201).send({
        package: { ...pkg, skillCount: upsertResult.skills.length },
        skills: upsertResult.skills,
        skillInfos: upsertResult.skills.map((s) => customSkillToSkillInfo(s, pkg.name)),
        addedCount: upsertResult.added.length,
        updatedCount: upsertResult.updated.length,
        removedCount: upsertResult.removed.length,
      });
    } catch (err) {
      // Roll back the package record if inserting its skills failed (e.g. name conflict)
      await deps.skillPackageStore.delete(pkg.id).catch(() => undefined);
      throw err;
    }
  });

  app.post<{ Params: { id: string } }>('/api/skills/packages/:id/update', async (request, reply) => {
    if (!deps.skillPackageStore || !deps.customSkillStore) {
      return reply
        .code(501)
        .send({ error: 'not_implemented', message: 'Skill package store unavailable' });
    }
    const pkg = await deps.skillPackageStore.getById(request.params.id);
    if (!pkg) {
      return reply.code(404).send({ error: 'not_found', message: 'Skill package not found' });
    }

    const opts = UpdateSkillPackageOptionsSchema.parse(request.body ?? {});
    const parsedCmd = parseNpxSkillCommand(pkg.command);

    const installFn = deps.runnerDispatcher?.installNpxSkill;
    if (!installFn) {
      return reply.code(503).send({
        error: 'npx_runner_unavailable',
        message: 'No online pooled runner with npx available.',
      });
    }

    let result;
    try {
      result = await installFn.call(deps.runnerDispatcher, {
        args: parsedCmd.args,
      });
    } catch (err) {
      if (err instanceof RunnerUnavailableError) {
        return reply.code(503).send({ error: 'npx_runner_unavailable', message: err.message });
      }
      throw err;
    }

    if (!result.ok) {
      return reply.code(422).send({
        error: 'npx_update_failed',
        message: result.error || `npx command exited with code ${result.exitCode}`,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }

    if (result.skills.length === 0) {
      return reply.code(422).send({
        error: 'no_skills_found',
        message: 'The npx command succeeded, but no SKILL.md files were found to update.',
        stdout: result.stdout,
        stderr: result.stderr,
      });
    }

    const upsertResult = await deps.customSkillStore.upsertPackageSkills({
      packageId: pkg.id,
      projectId: pkg.projectId,
      defaultTriggerMode: pkg.defaultTriggerMode,
      candidates: result.skills,
      pruneStale: opts.pruneStale,
    });

    const updatedPkg = await deps.skillPackageStore.update(pkg.id, {
      lastInstalledAt: new Date(),
    });

    const remainingSkills = await deps.customSkillStore.list({ packageId: pkg.id });
    broadcastSkillAssets(remainingSkills, upsertResult.removedSlugs);

    return {
      package: { ...(updatedPkg ?? pkg), skillCount: remainingSkills.length },
      addedCount: upsertResult.added.length,
      updatedCount: upsertResult.updated.length,
      removedCount: upsertResult.removed.length,
      skills: remainingSkills,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  });

  app.delete<{ Params: { id: string } }>('/api/skills/packages/:id', async (request, reply) => {
    if (!deps.skillPackageStore || !deps.customSkillStore) {
      return reply
        .code(501)
        .send({ error: 'not_implemented', message: 'Skill package store unavailable' });
    }
    const pkg = await deps.skillPackageStore.getById(request.params.id);
    if (!pkg) {
      return reply.code(404).send({ error: 'not_found', message: 'Skill package not found' });
    }

    const removedSkills = await deps.customSkillStore.deleteByPackageId(pkg.id);
    await deps.skillPackageStore.delete(pkg.id);

    const removeSlugs = removedSkills
      .filter((s) => s.companionFiles && s.companionFiles.length > 0)
      .map((s) => buildSkillAssetDirKey(s));
    if (removeSlugs.length > 0) {
      broadcastSkillAssets([], removeSlugs);
    }

    return {
      deleted: true,
      removedSkillCount: removedSkills.length,
    };
  });

  app.get('/ws/npx-skill-install', { websocket: true }, (socket, request) => {
    const query = request.query as Record<string, unknown> | undefined;
    const sendJson = (payload: Record<string, unknown>) => {
      if (socket.readyState === WS_OPEN) {
        try {
          socket.send(JSON.stringify(payload));
        } catch {
          // ignore write errors on closing sockets
        }
      }
    };

    const rawCommand = typeof query?.['command'] === 'string' ? query['command'] : '';
    let parsedCmd;
    try {
      parsedCmd = parseNpxSkillCommand(rawCommand);
    } catch (err) {
      sendJson({
        type: 'error',
        message: err instanceof Error ? err.message : 'Invalid npx command',
      });
      socket.close(1008, 'Invalid npx command');
      return;
    }

    const runnerHub = deps.runnerHub;
    if (!runnerHub || !runnerHub.hasPooledNpxRunner()) {
      sendJson({
        type: 'error',
        message:
          'No online pooled runner with npx available. Interactive npx skill installation requires a pooled runner with npx installed.',
      });
      socket.close(1013, 'No pooled npx runner available');
      return;
    }

    const cols = parsePositiveInt(query?.['cols']);
    const rows = parsePositiveInt(query?.['rows']);
    const terminalId = `npx-skill-${randomUUID()}`;
    const stagingId = `npx-stage-${randomUUID()}`;

    let cleanedUp = false;
    let harvestInFlight = false;
    let harvestSucceeded = false;
    let stagingCleaned = false;
    let ptyExited = false;
    let activeHarvestPromise: Promise<void> | null = null;
    let assignedRunnerId: string | null = null;
    let unsubscribe = () => {};

    const cleanup = (closeRemote: boolean) => {
      if (cleanedUp) return;
      cleanedUp = true;
      unsubscribe();
      if (closeRemote) {
        runnerHub.closeTerminal(terminalId);
      }
    };

    const runHarvest = (
      cleanupStaging: boolean,
      source: 'manual' | 'exit',
    ): Promise<void> => {
      if (!assignedRunnerId) return Promise.resolve();
      if (harvestInFlight || harvestSucceeded) return activeHarvestPromise ?? Promise.resolve();

      harvestInFlight = true;
      const task = (async () => {
        try {
          const result = await runnerHub.harvestNpxSkills({
            runnerId: assignedRunnerId!,
            stagingId,
            cleanup: cleanupStaging,
          });
          if (cleanupStaging) {
            stagingCleaned = true;
          }
          if (result.ok && result.skills.length > 0) {
            harvestSucceeded = true;
          }
          sendJson({
            type: 'harvested',
            source,
            command: parsedCmd.command,
            packageName: parsedCmd.packageName,
            ok: result.ok,
            skills: result.skills,
            error: result.error ?? null,
          });
        } catch (err) {
          if (cleanupStaging) {
            stagingCleaned = true;
          }
          sendJson({
            type: 'harvested',
            source,
            command: parsedCmd.command,
            packageName: parsedCmd.packageName,
            ok: false,
            skills: [],
            error: err instanceof Error ? err.message : 'Failed to harvest skills from staging',
          });
        } finally {
          harvestInFlight = false;
          activeHarvestPromise = null;
        }
      })();
      activeHarvestPromise = task;
      return task;
    };

    unsubscribe = runnerHub.subscribeTerminal(terminalId, (event) => {
      if (event.type === 'output') {
        sendJson({ type: 'output', data: event.data });
      } else {
        ptyExited = true;
        const exitCode = event.exitCode ?? null;
        const finish = async () => {
          if (activeHarvestPromise) {
            await activeHarvestPromise;
          }
          if (exitCode === 0 && !harvestSucceeded) {
            await runHarvest(true, 'exit');
          }
          sendJson({
            type: 'exit',
            exitCode,
            signal: event.signal ?? null,
          });
          cleanup(!stagingCleaned);
          if (socket.readyState === WS_OPEN) {
            socket.close(1000, 'Terminal exited');
          }
        };
        void finish();
      }
    });

    try {
      assignedRunnerId = runnerHub.openTerminal({
        terminalId,
        sessionId: terminalId,
        target: 'npx_skill_install',
        npxArgs: parsedCmd.args,
        npxStagingId: stagingId,
        pty: true,
        ...(cols ? { cols } : {}),
        ...(rows ? { rows } : {}),
      });
      sendJson({
        type: 'meta',
        command: parsedCmd.command,
        packageName: parsedCmd.packageName,
        runnerId: assignedRunnerId,
        stagingId,
      });
    } catch (err) {
      cleanup(false);
      sendJson({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to start interactive npx install',
      });
      socket.close(1013, 'Runner unavailable');
      return;
    }

    socket.on('message', (rawData) => {
      let frame: unknown;
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        frame = JSON.parse(text);
      } catch {
        return;
      }

      if (!frame || typeof frame !== 'object') return;
      const msg = frame as Record<string, unknown>;

      if (msg['type'] === 'input' && typeof msg['data'] === 'string') {
        runnerHub.sendTerminalInput({
          terminalId,
          sessionId: terminalId,
          data: msg['data'],
          cols: typeof msg['cols'] === 'number' ? msg['cols'] : undefined,
          rows: typeof msg['rows'] === 'number' ? msg['rows'] : undefined,
        });
      } else if (msg['type'] === 'resize') {
        runnerHub.sendTerminalInput({
          terminalId,
          sessionId: terminalId,
          data: '',
          cols: typeof msg['cols'] === 'number' ? msg['cols'] : undefined,
          rows: typeof msg['rows'] === 'number' ? msg['rows'] : undefined,
        });
      } else if (msg['type'] === 'harvest') {
        void runHarvest(ptyExited, ptyExited ? 'exit' : 'manual');
      }
    });

    socket.on('close', () => {
      cleanup(true);
    });
  });
}
