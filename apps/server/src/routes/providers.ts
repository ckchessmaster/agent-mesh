import { randomUUID } from 'node:crypto';
import {
  DEFAULT_OPENROUTER_OPENAI_BASE_URL,
  getDefaultOpenRouterBaseUrl,
  HarnessTypeSchema,
  ProviderKindSchema,
  type DiscoveredModel,
} from '@agentmesh/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  companionDtoToProbeSpec,
  parseSafeCommandTokens,
  type CliCompanionStore,
} from '../routing/companion-store.js';
import type { RoutingPolicyStore } from '../routing/policy-store.js';
import type { ProviderConcurrencyLimiter } from '../routing/provider-concurrency.js';
import {
  CreateProviderBodySchema,
  ProviderConflictError,
  ProviderValidationError,
  UpdateProviderBodySchema,
} from '../routing/provider-store.js';
import type { ProviderAccountStore } from '../routing/provider-store.js';
import {
  buildProviderHealthProbeTargets,
  collectProviderProbeApiKeys,
  evaluateQuotaStatus,
  getEffectiveHealthState,
  isProviderInCooldown,
} from '../routing/quota-health.js';
import type { OpenRouterBalanceInfo, OpenRouterBalancePoller, QuotaHealthTracker } from '../routing/quota-health.js';
import { ProviderQuotaService } from '../routing/provider-quota.js';
import { isWithinScheduleWindow } from '../routing/schedule.js';
import type { UsageLedgerStore } from '../routing/usage-store.js';
import type { RunnerHub } from '../runner/runner-hub.js';

export interface ProviderRoutesDeps {
  providerStore: ProviderAccountStore;
  companionStore?: CliCompanionStore;
  policyStore: RoutingPolicyStore;
  usageStore: UsageLedgerStore;
  quotaHealth: QuotaHealthTracker;
  providerConcurrency?: ProviderConcurrencyLimiter;
  openRouterPoller: OpenRouterBalancePoller;
  providerQuotaService?: ProviderQuotaService;
  runnerHub?: RunnerHub;
  now?: () => Date;
}

const DiscoverModelsBodySchema = z.object({
  kind: ProviderKindSchema.optional(),
  harnessType: HarnessTypeSchema,
  baseUrl: z.string().url().nullable().optional(),
  apiKey: z.string().min(1).optional(),
  cliProfile: z.string().min(1).optional(),
  accountId: z.string().min(1).optional(),
  companionId: z.string().min(1).nullable().optional(),
  strataRunnerId: z.string().min(1).nullable().optional(),
  strataInstanceId: z.string().min(1).nullable().optional(),
});

const WS_OPEN = 1;

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function parseNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function registerProviderRoutes(app: FastifyInstance, deps: ProviderRoutesDeps): void {
  const getNow = deps.now ?? (() => new Date());
  const providerQuotaService = deps.providerQuotaService ?? new ProviderQuotaService();
  const syncProviderProbesBestEffort = async () => {
    if (!deps.runnerHub) return;
    try {
      const [all, companions] = await Promise.all([
        deps.providerStore.list(),
        deps.companionStore ? deps.companionStore.list() : Promise.resolve([]),
      ]);
      const apiKeys = await collectProviderProbeApiKeys(all, deps.providerStore);
      deps.runnerHub.syncProviderProbes(buildProviderHealthProbeTargets(all, companions, apiKeys));
    } catch {
      // Best-effort sync to connected runners
    }
  };

  app.get('/api/providers', async () => {
    const providers = await deps.providerStore.list();
    return { providers };
  });

  app.get('/api/providers/status', async (request) => {
    const now = getNow();
    const query = request.query as { refreshBalance?: string; refreshQuota?: string } | undefined;
    const forceRefresh =
      query?.refreshBalance === 'true' ||
      query?.refreshBalance === '1' ||
      query?.refreshQuota === 'true' ||
      query?.refreshQuota === '1';

    const [providers, policy, usageMap] = await Promise.all([
      deps.providerStore.list(),
      deps.policyStore.getDefault(),
      deps.usageStore.getProviderRollingUsage(now),
    ]);

    const openRouterBalances = new Map<string, OpenRouterBalanceInfo | null>();
    await Promise.all(
      providers.map(async (provider) => {
        try {
          const balance = await deps.openRouterPoller.getAccountBalance(
            provider,
            deps.providerStore,
            { now, forceRefresh },
          );
          openRouterBalances.set(provider.id, balance);
        } catch (err) {
          request.log.warn(
            { err, providerId: provider.id },
            'Failed to fetch OpenRouter balance',
          );
          openRouterBalances.set(provider.id, null);
        }
      }),
    );

    const providerQuotaMap = await providerQuotaService
      .resolveQuotas({
        providers,
        openRouterBalances,
        providerStore: deps.providerStore,
        companionStore: deps.companionStore,
        runnerHub: deps.runnerHub,
        now,
        forceRefresh,
      })
      .catch((err) => {
        request.log.warn({ err }, 'Failed to resolve provider quotas');
        return new Map<string, null>();
      });

    const statuses = providers.map((provider) => {
      const usage = usageMap.get(provider.id);
      const defaultUsage = usage ?? {
        providerId: provider.id,
        dailyTurns: 0,
        weeklyTurns: 0,
        dailyInputTokens: 0,
        dailyOutputTokens: 0,
        weeklyInputTokens: 0,
        weeklyOutputTokens: 0,
        dailyCostUsd: 0,
        weeklyCostUsd: 0,
        dailyFailovers: 0,
        weeklyFailovers: 0,
      };
      const openRouterBalance = openRouterBalances.get(provider.id) ?? null;
      const providerQuota = providerQuotaMap.get(provider.id) ?? null;

      try {
        const schedule = isWithinScheduleWindow(
          provider.scheduleJson,
          now,
          policy.workHoursOverride,
        );
        const quota = evaluateQuotaStatus(provider, usage);
        const effectiveHealth = getEffectiveHealthState(provider, now);
        const inCooldown = isProviderInCooldown(provider, now);

        const eligible =
          provider.enabled &&
          effectiveHealth !== 'disabled' &&
          !inCooldown &&
          schedule.eligible;

        return {
          provider,
          effectiveHealthState: effectiveHealth,
          inCooldown,
          consecutive503Count: deps.quotaHealth.getConsecutive503Count(provider.id),
          eligible,
          schedule: {
            eligible: schedule.eligible,
            reason: schedule.reason,
            nextChangeAt: schedule.nextChangeAt?.toISOString() ?? null,
          },
          quota,
          usage: defaultUsage,
          openRouterBalance,
          providerQuota,
          concurrency: deps.providerConcurrency?.getSnapshot(
            provider.id,
            provider.maxConcurrentTurns ?? null,
          ) ?? {
            activeTurns: 0,
            maxConcurrentTurns: provider.maxConcurrentTurns ?? null,
            queuedTurns: 0,
          },
        };
      } catch (err) {
        request.log.error(
          { err, providerId: provider.id },
          'Failed to evaluate provider status',
        );
        const fallbackMessage =
          err instanceof Error ? err.message : 'Failed to evaluate provider status';
        return {
          provider: {
            ...provider,
            lastError: provider.lastError ?? fallbackMessage,
          },
          effectiveHealthState: 'degraded' as const,
          inCooldown: false,
          consecutive503Count: deps.quotaHealth.getConsecutive503Count(provider.id),
          eligible: false,
          schedule: {
            eligible: true,
            reason: `Status evaluation failed: ${fallbackMessage}`,
            nextChangeAt: null,
          },
          quota: evaluateQuotaStatus(provider, usage),
          usage: defaultUsage,
          openRouterBalance: null,
          providerQuota,
          concurrency: deps.providerConcurrency?.getSnapshot(
            provider.id,
            provider.maxConcurrentTurns ?? null,
          ) ?? {
            activeTurns: 0,
            maxConcurrentTurns: provider.maxConcurrentTurns ?? null,
            queuedTurns: 0,
          },
        };
      }
    });

    return {
      evaluatedAt: now.toISOString(),
      workHoursOverride: policy.workHoursOverride,
      providers: statuses,
    };
  });

  app.get('/api/providers/cli-auth-status', async (request) => {
    const query = request.query as Record<string, unknown> | undefined;
    const cliProfile = parseNonEmptyString(query?.['cliProfile']);

    if (!deps.runnerHub || !deps.runnerHub.hasOnlineRunner()) {
      return {
        runnerOnline: false,
        statuses: [],
        companions: [],
        error: 'No online runner connected',
      };
    }

    try {
      const dbCompanions = deps.companionStore
        ? (await deps.companionStore.list())
            .filter((c) => c.enabled)
            .map(companionDtoToProbeSpec)
        : undefined;
      const result = await deps.runnerHub.requestCliAuthStatus({
        cliProfile,
        ...(dbCompanions ? { companions: dbCompanions } : {}),
      });
      return {
        runnerOnline: true,
        statuses: result.statuses,
        ...(result.companion ? { companion: result.companion } : {}),
        companions: result.companions,
        error: result.error ?? null,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to check CLI auth status';
      return {
        runnerOnline: deps.runnerHub.hasOnlineRunner(),
        statuses: [],
        companions: [],
        error: message,
      };
    }
  });

  app.post('/api/providers/discover-models', async (request) => {
    const body = DiscoverModelsBodySchema.parse(request.body);

    let kind = body.kind;
    let baseUrl = body.baseUrl;
    let apiKey = body.apiKey;
    let cliProfile = body.cliProfile;
    let companionId = body.companionId;
    let strataRunnerId = body.strataRunnerId;
    let strataInstanceId = body.strataInstanceId;

    if (body.accountId) {
      const [existing, creds] = await Promise.all([
        deps.providerStore.getById(body.accountId),
        deps.providerStore.getDecryptedCredentials(body.accountId).catch((err) => {
          request.log.warn(
            { err, providerId: body.accountId },
            'Failed to decrypt provider credentials for model discovery',
          );
          return null;
        }),
      ]);
      if (existing && kind === undefined) {
        kind = existing.kind;
      }
      if (existing && baseUrl === undefined) {
        baseUrl = existing.baseUrl;
      }
      if (existing && companionId === undefined) {
        companionId = existing.companionId;
      }
      if (existing && strataRunnerId === undefined) {
        strataRunnerId = existing.strataRunnerId;
      }
      if (existing && strataInstanceId === undefined) {
        strataInstanceId = existing.strataInstanceId;
      }
      if (creds) {
        if (!apiKey) {
          apiKey =
            creds.apiKey ??
            creds.env?.['OPENROUTER_API_KEY'] ??
            creds.env?.['OPENAI_API_KEY'] ??
            creds.env?.['ANTHROPIC_API_KEY'] ??
            undefined;
        }
        if (!cliProfile && creds.cliProfile) {
          cliProfile = creds.cliProfile;
        }
      }
    }

    if (kind === 'openrouter' && !baseUrl?.trim()) {
      baseUrl =
        getDefaultOpenRouterBaseUrl(body.harnessType) || DEFAULT_OPENROUTER_OPENAI_BASE_URL;
    }

    if (!deps.runnerHub || !deps.runnerHub.hasOnlineRunner()) {
      return {
        runnerOnline: false,
        harness: body.harnessType,
        models: [],
        requiresAuth: false,
        detail: 'No online runner connected',
      };
    }

    if (kind === 'strata') {
      const instances = deps.runnerHub.listStrataInstances?.() ?? [];
      const targetRunnerId =
        strataRunnerId ??
        (baseUrl ? deps.runnerHub.findStrataRunnerForBaseUrl?.(baseUrl)?.runnerId : undefined);
      const targetInstanceId = strataInstanceId ?? 'default';
      const matchedInstance =
        (targetRunnerId
          ? instances.find(
              (inst) => inst.runnerId === targetRunnerId && inst.instanceId === targetInstanceId,
            ) ?? instances.find((inst) => inst.runnerId === targetRunnerId)
          : undefined) ?? (instances.length === 1 ? instances[0] : undefined);

      const seenIds = new Set<string>();
      const models: DiscoveredModel[] = [];
      const addModelId = (rawId: string | null | undefined, description?: string | null) => {
        const trimmed = rawId?.trim();
        if (!trimmed || seenIds.has(trimmed)) return;
        seenIds.add(trimmed);
        const ctxTokens =
          matchedInstance &&
          trimmed === matchedInstance.modelId &&
          (matchedInstance.contextTokens ?? matchedInstance.expectedContextTokens)
            ? (matchedInstance.contextTokens ?? matchedInstance.expectedContextTokens)
            : null;
        models.push({
          id: trimmed,
          displayName: null,
          description: description ?? null,
          source: 'api',
          ...(ctxTokens ? { contextWindowTokens: ctxTokens } : {}),
        });
      };

      if (matchedInstance) {
        for (const modelId of matchedInstance.availableModels ?? []) {
          addModelId(modelId);
        }
        addModelId(matchedInstance.configuredModel, 'Configured Strata model');
        addModelId(matchedInstance.modelId, 'Loaded Strata model');
      }

      return {
        runnerOnline: true,
        harness: body.harnessType,
        models,
        requiresAuth: false,
        detail: matchedInstance
          ? models.length > 0
            ? `Strata models from ${matchedInstance.hostname} (${matchedInstance.instanceId})`
            : `No models reported for Strata instance "${matchedInstance.instanceId}"`
          : 'Select a Strata runner and instance to discover models',
        error: null,
      };
    }

    let companionLinked: boolean | undefined;
    let companionName: string | undefined;
    let modelsCommand: string[] | undefined;

    if (!baseUrl?.trim() && companionId && deps.companionStore) {
      const companion = await deps.companionStore.getById(companionId);
      if (companion) {
        companionLinked = true;
        companionName = companion.name;
        modelsCommand = parseSafeCommandTokens(companion.modelsCommand);
      }
    }

    try {
      const result = await deps.runnerHub.discoverModels({
        harness: body.harnessType,
        cliProfile,
        baseUrl,
        apiKey,
        ...(modelsCommand ? { modelsCommand } : {}),
        ...(companionName ? { companionName } : {}),
        ...(companionLinked !== undefined ? { companionLinked } : {}),
      });
      return {
        runnerOnline: true,
        ...result,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to discover models';
      return {
        runnerOnline: deps.runnerHub.hasOnlineRunner(),
        harness: body.harnessType,
        models: [],
        requiresAuth: false,
        detail: null,
        error: message,
      };
    }
  });

  app.get('/ws/cli-login', { websocket: true }, (socket, request) => {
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

    const isCompanionTarget = query?.['target'] === 'companion';
    const harnessParsed = isCompanionTarget
      ? null
      : HarnessTypeSchema.safeParse(query?.['harness']);
    if (!isCompanionTarget && !harnessParsed?.success) {
      sendJson({
        type: 'error',
        message: 'Invalid or missing harness parameter (or target=companion)',
      });
      socket.close(1008, 'Invalid harness');
      return;
    }

    const runnerHub = deps.runnerHub;
    if (!runnerHub || !runnerHub.hasOnlineRunner()) {
      sendJson({ type: 'error', message: 'No online runner connected' });
      socket.close(1013, 'No online runner connected');
      return;
    }

    const harness = harnessParsed?.success ? harnessParsed.data : undefined;
    const companionId = isCompanionTarget ? parseNonEmptyString(query?.['companionId']) : undefined;
    const cliProfile = isCompanionTarget ? undefined : parseNonEmptyString(query?.['cliProfile']);
    const reauthenticate =
      query?.['reauthenticate'] === 'true' || query?.['reauthenticate'] === '1';
    const cols = parsePositiveInt(query?.['cols']);
    const rows = parsePositiveInt(query?.['rows']);
    const terminalId = `cli-login-${randomUUID()}`;

    let cleanedUp = false;
    let unsubscribe = () => {};

    const cleanup = (closeRemote: boolean) => {
      if (cleanedUp) return;
      cleanedUp = true;
      unsubscribe();
      if (closeRemote) {
        runnerHub.closeTerminal(terminalId);
      }
    };

    const startTerminal = async () => {
      let companionLoginCommand: string[] | undefined;
      let companionStateDirs: string[] | undefined;
      let resolvedCompanionId: string | undefined;

      if (isCompanionTarget && companionId && companionId !== 'helm') {
        if (!deps.companionStore) {
          sendJson({ type: 'error', message: 'Companion store is not configured on server' });
          socket.close(1011, 'Companion store unavailable');
          return;
        }
        const companion = await deps.companionStore.getById(companionId);
        if (!companion) {
          sendJson({ type: 'error', message: `CLI companion "${companionId}" not found` });
          socket.close(1008, 'Companion not found');
          return;
        }
        const loginTokens = parseSafeCommandTokens(companion.loginCommand);
        if (!loginTokens || loginTokens.length === 0) {
          sendJson({
            type: 'error',
            message: `CLI companion "${companion.name}" has no login command configured`,
          });
          socket.close(1008, 'Companion loginCommand missing');
          return;
        }
        resolvedCompanionId = companion.id;
        companionLoginCommand = loginTokens;
        companionStateDirs = companion.stateDirs;
      }

      if (cleanedUp || socket.readyState !== WS_OPEN) return;

      unsubscribe = runnerHub.subscribeTerminal(terminalId, (event) => {
        if (event.type === 'output') {
          sendJson({ type: 'output', data: event.data });
        } else {
          sendJson({
            type: 'exit',
            exitCode: event.exitCode ?? null,
            signal: event.signal ?? null,
          });
          cleanup(false);
          if (socket.readyState === WS_OPEN) {
            socket.close(1000, 'Terminal exited');
          }
        }
      });

      try {
        runnerHub.openTerminal({
          terminalId,
          sessionId: terminalId,
          pty: true,
          ...(isCompanionTarget ? { cliLoginCompanion: true } : { cliLoginHarness: harness }),
          ...(resolvedCompanionId ? { cliLoginCompanionId: resolvedCompanionId } : {}),
          ...(companionLoginCommand ? { cliLoginCommand: companionLoginCommand } : {}),
          ...(companionStateDirs && companionStateDirs.length > 0
            ? { companionStateDirs }
            : {}),
          ...(cliProfile ? { cliProfile } : {}),
          ...(reauthenticate ? { reauthenticate: true } : {}),
          ...(cols ? { cols } : {}),
          ...(rows ? { rows } : {}),
        });
      } catch (err) {
        cleanup(false);
        sendJson({
          type: 'error',
          message: err instanceof Error ? err.message : 'Failed to start CLI login terminal',
        });
        socket.close(1013, 'Runner unavailable');
      }
    };

    void startTerminal().catch((err) => {
      cleanup(false);
      sendJson({
        type: 'error',
        message: err instanceof Error ? err.message : 'Failed to start CLI login terminal',
      });
      if (socket.readyState === WS_OPEN) {
        socket.close(1011, 'Terminal start error');
      }
    });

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
          cols: parsePositiveInt(msg['cols']),
          rows: parsePositiveInt(msg['rows']),
        });
      } else if (msg['type'] === 'resize') {
        const nextCols = parsePositiveInt(msg['cols']);
        const nextRows = parsePositiveInt(msg['rows']);
        if (nextCols && nextRows) {
          runnerHub.sendTerminalInput({
            terminalId,
            sessionId: terminalId,
            data: '',
            cols: nextCols,
            rows: nextRows,
          });
        }
      } else if (msg['type'] === 'close') {
        cleanup(true);
        if (socket.readyState === WS_OPEN) {
          socket.close(1000, 'Closed by client');
        }
      }
    });

    socket.on('close', () => cleanup(true));
    socket.on('error', () => cleanup(true));
  });

  app.get<{ Params: { id: string } }>('/api/providers/:id', async (request, reply) => {
    const provider = await deps.providerStore.getById(request.params.id);
    if (!provider) {
      return reply.code(404).send({ error: 'not_found', message: 'Provider account not found' });
    }
    return { provider };
  });

  app.post('/api/providers', async (request, reply) => {
    const parsed = CreateProviderBodySchema.parse(request.body);
    try {
      const provider = await deps.providerStore.create(parsed);
      await syncProviderProbesBestEffort();
      return reply.code(201).send({ provider });
    } catch (err) {
      if (err instanceof ProviderConflictError) {
        return reply.code(409).send({ error: 'conflict', message: err.message });
      }
      if (err instanceof ProviderValidationError) {
        return reply.code(400).send({
          error: 'validation_error',
          code: err.code,
          message: err.message,
        });
      }
      throw err;
    }
  });

  app.patch<{ Params: { id: string } }>('/api/providers/:id', async (request, reply) => {
    const parsed = UpdateProviderBodySchema.parse(request.body);
    let provider;
    try {
      provider = await deps.providerStore.update(request.params.id, parsed);
    } catch (err) {
      if (err instanceof ProviderValidationError) {
        return reply.code(400).send({
          error: 'validation_error',
          code: err.code,
          message: err.message,
        });
      }
      throw err;
    }
    if (!provider) {
      return reply.code(404).send({ error: 'not_found', message: 'Provider account not found' });
    }
    if (parsed.credentials !== undefined) {
      deps.openRouterPoller.clearCache(provider.id);
    }
    // Raising or clearing the concurrency cap immediately wakes queued turns
    deps.providerConcurrency?.onLimitUpdated(
      provider.id,
      provider.maxConcurrentTurns ?? null,
    );
    providerQuotaService.clearCache(provider.id);
    await syncProviderProbesBestEffort();
    return { provider };
  });

  app.delete<{ Params: { id: string } }>('/api/providers/:id', async (request, reply) => {
    const deleted = await deps.providerStore.delete(request.params.id);
    if (!deleted) {
      return reply.code(404).send({ error: 'not_found', message: 'Provider account not found' });
    }
    await deps.policyStore.removeProviderReferences(request.params.id);
    deps.openRouterPoller.clearCache(request.params.id);
    providerQuotaService.clearCache(request.params.id);
    await syncProviderProbesBestEffort();
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/providers/:id/reset-health', async (request, reply) => {
    const provider = await deps.quotaHealth.resetHealth(request.params.id);
    if (!provider) {
      return reply.code(404).send({ error: 'not_found', message: 'Provider account not found' });
    }
    return { provider };
  });
}
