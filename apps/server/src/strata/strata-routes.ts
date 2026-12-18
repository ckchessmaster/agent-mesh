import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServerResponse } from 'node:http';
import {
  StrataControlInputSchema,
  UpdateRunnerStrataConfigInputSchema,
} from '@agentmesh/shared';
import { z } from 'zod';
import type { ProviderAccountStore } from '../routing/provider-store.js';
import {
  syncStrataProvidersForAutoStart,
  syncStrataProvidersForInstanceStart,
  syncStrataProvidersForModelRemoval,
  type ProviderSyncDeps,
} from '../routing/provider-sync.js';
import type { QuotaHealthTracker } from '../routing/quota-health.js';
import type { RunnerHub } from '../runner/runner-hub.js';
import { verifyStrataProxyToken } from './strata-proxy-token.js';
import { normalizeThinkingLevelInBody } from './thinking-normalize.js';
import type { StrataTelemetryStore } from './strata-telemetry-store.js';

const InstallModelBodySchema = z.object({
  family: z.string().trim().min(1).max(128),
  model: z.string().trim().min(1).max(256),
  contextTokens: z.number().int().min(1024).max(2_097_152).optional(),
  vision: z.enum(['yes', 'no', 'gpu', 'cpu']).optional(),
  kv: z.string().trim().min(1).max(32).optional(),
  dataDir: z.string().trim().min(1).max(512).optional(),
  gpu: z.number().int().nonnegative().optional(),
  gpus: z.string().trim().min(1).max(128).optional(),
});

const SwitchModelBodySchema = z.object({
  model: z.string().trim().min(1).max(256),
});

const PullModelBodySchema = z.object({
  sourceRunnerId: z.string().trim().min(1).max(128),
  sourceInstanceId: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(256),
  targetDataDir: z.string().trim().min(1).max(512).optional(),
});

const CancelJobBodySchema = z.object({
  jobId: z.string().min(1).optional(),
});

export const RUNNER_STRATA_PROXY_PUBLIC_PATH = '/api/strata/proxy';
export const STRATA_STREAM_PATH = '/api/strata/stream';

const PROXY_BODY_LIMIT_BYTES = 64 * 1024 * 1024;
const TELEMETRY_RECONCILE_INTERVAL_MS = 5_000;
const SSE_HEADERS = {
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
} as const;

export interface StrataRoutesDeps {
  runnerHub: RunnerHub;
  telemetryStore: StrataTelemetryStore;
  /** HMAC secret for scoped per-turn proxy tokens (server master key by default). */
  proxyTokenSecret: string | Buffer;
  /** Auto-disables Strata providers when their backing instance config/model changes. */
  providerStore?: ProviderAccountStore;
  /** Clears stale provider cooldowns when backing resources become available again. */
  quotaHealth?: QuotaHealthTracker;
  now?: () => Date;
}

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
]);

function sanitizeProxyResponseHeaders(headers: Record<string, string>): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
    clean[key] = value;
  }
  return clean;
}

function extractProxyToken(request: FastifyRequest): string | null {
  const headerToken = request.headers['x-strata-proxy-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const auth = request.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) return match[1].trim();
  }
  return null;
}

export function registerStrataRoutes(app: FastifyInstance, deps: StrataRoutesDeps): void {
  const getNow = deps.now ?? (() => new Date());

  const providerSyncDeps: ProviderSyncDeps | null = deps.providerStore
    ? {
        providerStore: deps.providerStore,
        ...(deps.quotaHealth ? { quotaHealth: deps.quotaHealth } : {}),
        logger: app.log,
      }
    : null;

  // ---------------------------------------------------------------------
  // Fleet REST (UI): instances, control, config, metrics
  // ---------------------------------------------------------------------

  app.get('/api/strata/instances', async () => {
    return { instances: deps.runnerHub.listStrataInstances() };
  });

  app.post<{ Params: { runnerId: string; instanceId: string } }>(
    '/api/strata/:runnerId/:instanceId/control',
    async (request, reply) => {
      const parsed = StrataControlInputSchema.parse(request.body ?? {});
      try {
        const result = await deps.runnerHub.controlStrata({
          runnerId: request.params.runnerId,
          instanceId: request.params.instanceId,
          action: parsed.action,
          preset: parsed.preset,
          model: parsed.model,
          reason: 'manual',
          ...(parsed.force !== undefined ? { force: parsed.force } : {}),
        });
        // A manually started / restarted instance can serve inference again:
        // re-enable Strata providers on this instance that were left disabled
        // (e.g. while auto-start was off) and clear stale cooldown state.
        if (
          providerSyncDeps &&
          result.ok &&
          (parsed.action === 'start' || parsed.action === 'restart')
        ) {
          await syncStrataProvidersForInstanceStart(providerSyncDeps, {
            runnerId: request.params.runnerId,
            instanceId: request.params.instanceId,
          }).catch((err) => {
            app.log.warn(
              {
                event: 'provider_sync_failed',
                trigger: 'strata_instance_started',
                error: err instanceof Error ? err.message : String(err),
              },
              'Strata instance-start provider sync failed',
            );
          });
        }
        return {
          ok: result.ok,
          runner: result.runner,
          strata: result.strata,
          ...(result.error ? { error: result.error } : {}),
        };
      } catch (err) {
        const statusCode =
          typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
            ? (err as { httpStatus: number }).httpStatus
            : 500;
        return reply.code(statusCode).send({
          error: (err as { code?: string }).code ?? 'strata_control_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.put<{ Params: { runnerId: string; instanceId: string } }>(
    '/api/strata/:runnerId/:instanceId/config',
    async (request, reply) => {
      const parsed = UpdateRunnerStrataConfigInputSchema.parse(request.body ?? {});
      try {
        const result = await deps.runnerHub.updateStrataConfig({
          runnerId: request.params.runnerId,
          instanceId: request.params.instanceId,
          autoStartEnabled: parsed.autoStartEnabled,
          idleStopMinutes: parsed.idleStopMinutes,
          preset: parsed.preset,
          model: parsed.model,
          contextTokens: parsed.contextTokens,
          dataDir: parsed.dataDir,
          switchOnRequest: parsed.switchOnRequest,
        });
        if (!result.ok) {
          return reply.code(400).send({
            error: 'invalid_strata_config',
            message: result.error ?? 'Failed to update Strata configuration',
          });
        }
        // Re-enable Strata providers bound to this instance when on-demand
        // auto-start is toggled back ON (repair path for providers left
        // disabled while it was off). Toggling auto-start OFF deliberately
        // does NOT persistently disable providers: instance runtime state is
        // transient, the model router skips stopped instances dynamically via
        // `unavailableProviderReasons`, and manually started instances must
        // keep serving turns.
        if (providerSyncDeps && parsed.autoStartEnabled === true) {
          await syncStrataProvidersForAutoStart(providerSyncDeps, {
            runnerId: request.params.runnerId,
            instanceId: request.params.instanceId,
          }).catch((err) => {
            app.log.warn(
              {
                event: 'provider_sync_failed',
                trigger: 'strata_auto_start_toggle',
                error: err instanceof Error ? err.message : String(err),
              },
              'Strata auto-start provider sync failed',
            );
          });
        }
        return { runner: result.runner, strata: result.strata };
      } catch (err) {
        const statusCode =
          typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
            ? (err as { httpStatus: number }).httpStatus
            : 500;
        return reply.code(statusCode).send({
          error: (err as { code?: string }).code ?? 'strata_config_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.get<{ Params: { runnerId: string; instanceId: string } }>(
    '/api/strata/:runnerId/:instanceId/metrics',
    async (request) => {
      return deps.telemetryStore.getSnapshot(request.params.runnerId, request.params.instanceId);
    },
  );

  app.get<{ Params: { runnerId: string; instanceId: string } }>(
    '/api/strata/:runnerId/:instanceId/catalog',
    async (request, reply) => {
      try {
        const res = await deps.runnerHub.requestStrataCatalog({
          runnerId: request.params.runnerId,
          instanceId: request.params.instanceId,
        });
        return {
          ok: res.ok,
          families: res.families,
          defaultDataDir: res.defaultDataDir ?? null,
          diskFreeByPath: res.diskFreeByPath,
          gpus: res.gpus,
          ...(res.error ? { error: res.error } : {}),
        };
      } catch (err) {
        const statusCode =
          typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
            ? (err as { httpStatus: number }).httpStatus
            : 500;
        return reply.code(statusCode).send({
          error: (err as { code?: string }).code ?? 'strata_catalog_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.get<{
    Params: { runnerId: string; instanceId: string };
    Querystring: { lines?: string };
  }>(
    '/api/strata/:runnerId/:instanceId/logs',
    async (request, reply) => {
      const parsedLines = request.query.lines ? Number(request.query.lines) : undefined;
      const maxLines =
        parsedLines !== undefined && Number.isFinite(parsedLines)
          ? Math.max(1, Math.min(1000, Math.floor(parsedLines)))
          : undefined;
      try {
        const res = await deps.runnerHub.requestStrataLogs({
          runnerId: request.params.runnerId,
          instanceId: request.params.instanceId,
          ...(maxLines !== undefined ? { maxLines } : {}),
        });
        return {
          ok: res.ok,
          instanceId: res.instanceId,
          logPath: res.logPath ?? null,
          content: res.content,
          truncated: res.truncated,
          ...(res.error ? { error: res.error } : {}),
        };
      } catch (err) {
        const statusCode =
          typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
            ? (err as { httpStatus: number }).httpStatus
            : 500;
        return reply.code(statusCode).send({
          error: (err as { code?: string }).code ?? 'strata_logs_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.post<{ Params: { runnerId: string; instanceId: string } }>(
    '/api/strata/:runnerId/:instanceId/models/install',
    async (request, reply) => {
      const parsed = InstallModelBodySchema.parse(request.body ?? {});
      try {
        const res = await deps.runnerHub.installStrataModel({
          runnerId: request.params.runnerId,
          instanceId: request.params.instanceId,
          ...parsed,
        });
        if (!res.ok) {
          return reply.code(400).send({
            error: 'strata_install_failed',
            message: res.error ?? 'Failed to start PolyStrata model install',
            ...(res.job ? { job: res.job } : {}),
          });
        }
        return {
          ok: true,
          job: res.job ?? null,
          ...(res.strata ? { strata: res.strata } : {}),
        };
      } catch (err) {
        const statusCode =
          typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
            ? (err as { httpStatus: number }).httpStatus
            : 500;
        return reply.code(statusCode).send({
          error: (err as { code?: string }).code ?? 'strata_install_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.post<{ Params: { runnerId: string; instanceId: string } }>(
    '/api/strata/:runnerId/:instanceId/models/pull',
    async (request, reply) => {
      const parsed = PullModelBodySchema.parse(request.body ?? {});
      try {
        const res = await deps.runnerHub.pullStrataModel({
          runnerId: request.params.runnerId,
          instanceId: request.params.instanceId,
          sourceRunnerId: parsed.sourceRunnerId,
          ...(parsed.sourceInstanceId ? { sourceInstanceId: parsed.sourceInstanceId } : {}),
          model: parsed.model,
          ...(parsed.targetDataDir ? { targetDataDir: parsed.targetDataDir } : {}),
        });
        if (!res.ok) {
          return reply.code(400).send({
            error: 'strata_pull_failed',
            message: res.error ?? 'Failed to start PolyStrata model transfer',
            ...(res.job ? { job: res.job } : {}),
          });
        }
        return {
          ok: true,
          job: res.job ?? null,
          ...(res.strata ? { strata: res.strata } : {}),
        };
      } catch (err) {
        const statusCode =
          typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
            ? (err as { httpStatus: number }).httpStatus
            : 500;
        return reply.code(statusCode).send({
          error: (err as { code?: string }).code ?? 'strata_pull_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.delete<{
    Params: { runnerId: string; instanceId: string; model: string };
    Querystring: { deleteFiles?: string };
  }>(
    '/api/strata/:runnerId/:instanceId/models/:model',
    async (request, reply) => {
      const deleteFiles =
        request.query?.deleteFiles === 'true' || request.query?.deleteFiles === '1';
      try {
        const res = await deps.runnerHub.removeStrataModel({
          runnerId: request.params.runnerId,
          instanceId: request.params.instanceId,
          model: request.params.model,
          deleteFiles,
        });
        if (!res.ok) {
          return reply.code(400).send({
            error: 'strata_remove_failed',
            message: res.error ?? 'Failed to remove PolyStrata model',
          });
        }
        // Providers pinned to the removed model on this instance would fail
        // every turn until updated or re-installed — disable them.
        if (providerSyncDeps) {
          await syncStrataProvidersForModelRemoval(providerSyncDeps, {
            runnerId: request.params.runnerId,
            instanceId: request.params.instanceId,
            model: request.params.model,
          }).catch((err) => {
            app.log.warn(
              {
                event: 'provider_sync_failed',
                trigger: 'strata_model_removed',
                error: err instanceof Error ? err.message : String(err),
              },
              'Strata model-removal provider sync failed',
            );
          });
        }
        return {
          ok: true,
          ...(res.strata ? { strata: res.strata } : {}),
        };
      } catch (err) {
        const statusCode =
          typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
            ? (err as { httpStatus: number }).httpStatus
            : 500;
        return reply.code(statusCode).send({
          error: (err as { code?: string }).code ?? 'strata_remove_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.post<{ Params: { runnerId: string; instanceId: string } }>(
    '/api/strata/:runnerId/:instanceId/models/switch',
    async (request, reply) => {
      const parsed = SwitchModelBodySchema.parse(request.body ?? {});
      try {
        const result = await deps.runnerHub.controlStrata({
          runnerId: request.params.runnerId,
          instanceId: request.params.instanceId,
          action: 'switch_model',
          model: parsed.model,
          reason: 'manual',
        });
        return {
          ok: result.ok,
          runner: result.runner,
          strata: result.strata,
          ...(result.error ? { error: result.error } : {}),
        };
      } catch (err) {
        const statusCode =
          typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
            ? (err as { httpStatus: number }).httpStatus
            : 500;
        return reply.code(statusCode).send({
          error: (err as { code?: string }).code ?? 'strata_switch_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.post<{ Params: { runnerId: string; instanceId: string } }>(
    '/api/strata/:runnerId/:instanceId/jobs/cancel',
    async (request, reply) => {
      const parsed = CancelJobBodySchema.parse(request.body ?? {});
      try {
        const res = await deps.runnerHub.cancelStrataJob({
          runnerId: request.params.runnerId,
          instanceId: request.params.instanceId,
          jobId: parsed.jobId,
        });
        return {
          ok: res.ok,
          job: res.job ?? null,
          ...(res.strata ? { strata: res.strata } : {}),
          ...(res.error ? { error: res.error } : {}),
        };
      } catch (err) {
        const statusCode =
          typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
            ? (err as { httpStatus: number }).httpStatus
            : 500;
        return reply.code(statusCode).send({
          error: (err as { code?: string }).code ?? 'strata_cancel_failed',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  // ---------------------------------------------------------------------
  // SSE live stream (UI viewers): samples + request records for all
  // running instances. High-frequency runner telemetry only runs while at
  // least one viewer is connected.
  // ---------------------------------------------------------------------

  let sseViewerCount = 0;
  let reconcileTimer: NodeJS.Timeout | null = null;

  const reconcileTelemetrySubscriptions = () => {
    const instances = deps.runnerHub.listStrataInstances();
    const running = instances.filter((instance) => instance.state === 'running');
    for (const instance of running) {
      deps.runnerHub.setStrataTelemetryViewers(
        instance.runnerId,
        instance.instanceId,
        sseViewerCount,
      );
    }
    if (sseViewerCount === 0) {
      // Best-effort: viewers dropped to zero; runner-side unsubscribes happen
      // on the next reconcile after instances stop or servers restart.
      for (const instance of instances) {
        deps.runnerHub.setStrataTelemetryViewers(
          instance.runnerId,
          instance.instanceId,
          0,
        );
      }
    }
  };

  app.get(STRATA_STREAM_PATH, async (request, reply) => {
    const raw = reply.raw;
    reply.hijack();
    raw.writeHead(200, SSE_HEADERS);
    raw.write(`retry: 3000\n\n`);

    sseViewerCount += 1;
    reconcileTelemetrySubscriptions();
    if (!reconcileTimer) {
      reconcileTimer = setInterval(reconcileTelemetrySubscriptions, TELEMETRY_RECONCILE_INTERVAL_MS);
      reconcileTimer.unref?.();
    }

    const unsubscribe = deps.telemetryStore.subscribe((event) => {
      if (raw.writableEnded || raw.destroyed) return;
      raw.write(`event: ${event.type}\n`);
      raw.write(`data: ${JSON.stringify(event)}\n\n`);
    });

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      raw.off('close', cleanup);
      request.raw.off('aborted', cleanup);
      unsubscribe();
      sseViewerCount = Math.max(0, sseViewerCount - 1);
      if (sseViewerCount === 0 && reconcileTimer) {
        clearInterval(reconcileTimer);
        reconcileTimer = null;
        reconcileTelemetrySubscriptions();
      }
      if (!raw.writableEnded) {
        raw.end();
      }
    };
    raw.on('close', cleanup);
    request.raw.on('aborted', cleanup);
  });

  // ---------------------------------------------------------------------
  // Inference proxy: agent CLIs on any runner tunnel HTTP through the
  // control plane to a loopback-only Strata instance over the runner WS.
  // Authenticated by short-lived scoped HMAC proxy tokens (public path).
  // ---------------------------------------------------------------------

  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'],
    url: '/api/strata/proxy/:runnerId/:instanceId/*',
    bodyLimit: PROXY_BODY_LIMIT_BYTES,
    handler: async (request, reply) => {
      const { runnerId, instanceId } = request.params as {
        runnerId: string;
        instanceId: string;
      };
      const wildcard = (request.params as Record<string, string | undefined>)['*'] ?? '';
      const search = request.url.includes('?') ? request.url.slice(request.url.indexOf('?')) : '';

      const token = extractProxyToken(request);
      const payload = token
        ? verifyStrataProxyToken(deps.proxyTokenSecret, token, {
            nowMs: getNow().getTime(),
          })
        : null;
      if (!payload || payload.runnerId !== runnerId || payload.instanceId !== instanceId) {
        return reply.code(401).send({
          error: 'unauthorized',
          message: 'Invalid or expired Strata proxy token.',
        });
      }

      const method = request.method.toUpperCase();
      const hasBody = method !== 'GET' && method !== 'HEAD' && request.body !== undefined;

      // Apply the provider's configured thinking level to tunneled inference
      // requests so local Strata models honor it even when the CLI cannot
      // express it (e.g. Claude CLI has no `off` value). Non-inference paths,
      // non-JSON bodies, and unset levels pass through byte-for-byte.
      let forwardedBody: unknown = request.body;
      if (hasBody && method === 'POST' && payload.thinkingLevel) {
        const contentType = String(request.headers['content-type'] ?? '');
        if (contentType.toLowerCase().includes('application/json')) {
          const normalized = normalizeThinkingLevelInBody(
            request.body,
            `/${wildcard}`,
            payload.thinkingLevel,
          );
          if (normalized) {
            forwardedBody = normalized;
          }
        }
      }

      const bodyBuffer = hasBody
        ? Buffer.from(
            typeof forwardedBody === 'string' ? forwardedBody : JSON.stringify(forwardedBody),
            'utf8',
          )
        : undefined;

      // Forwardable request headers (drop hop-by-hop + auth; the runner
      // injects the local Strata API key itself).
      const forwardHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(request.headers)) {
        const lower = key.toLowerCase();
        if (
          lower.startsWith('cf-') ||
          ['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'authorization', 'proxy-authorization', 'proxy-connection', 'content-length', 'cookie'].includes(
            lower,
          )
        ) {
          continue;
        }
        if (typeof value === 'string') {
          forwardHeaders[key] = value;
        } else if (Array.isArray(value)) {
          forwardHeaders[key] = value.join(', ');
        }
      }

      reply.hijack();
      const raw: ServerResponse = reply.raw;
      let headWritten = false;
      let upstreamStatus: number | null = null;
      let finished = false;
      let tunnel: { abort: () => void } | null = null;

      const abortIfDisconnected = () => {
        if (!finished && !raw.writableEnded) {
          tunnel?.abort();
        }
      };
      raw.on('close', abortIfDisconnected);
      request.raw.on('aborted', abortIfDisconnected);

      tunnel = deps.runnerHub.strataHttpRequest({
        runnerId,
        instanceId,
        method,
        path: `/${wildcard}${search}`,
        headers: forwardHeaders,
        ...(bodyBuffer ? { bodyBase64: bodyBuffer.toString('base64') } : {}),
        onHead: (status, headers) => {
          if (status >= 500) {
            upstreamStatus = status;
          }
          if (headWritten || raw.writableEnded || raw.destroyed) return;
          headWritten = true;
          try {
            raw.writeHead(status, sanitizeProxyResponseHeaders(headers));
          } catch {
            // socket may already be gone
          }
        },
        onChunk: (chunk) => {
          if (!headWritten) return;
          if (raw.writableEnded || raw.destroyed) return;
          raw.write(chunk);
        },
        onEnd: (result) => {
          if (finished) return;
          finished = true;
          raw.off('close', abortIfDisconnected);
          request.raw.off('aborted', abortIfDisconnected);
          // Surface the real upstream failure (e.g. ECONNREFUSED on the
          // runner's loopback) instead of hiding it behind a bare HTTP 502.
          if (result.error || upstreamStatus !== null) {
            app.log.warn(
              {
                event: 'strata_proxy_upstream_error',
                runnerId,
                instanceId,
                method,
                path: `/${wildcard}${search}`,
                ...(upstreamStatus !== null ? { upstreamStatus } : {}),
                error: result.error ?? `Strata upstream returned HTTP ${upstreamStatus}`,
              },
              'Strata proxy upstream error',
            );
          }
          if (!headWritten && !raw.writableEnded && !raw.destroyed) {
            try {
              raw.writeHead(502, { 'Content-Type': 'application/json' });
              raw.write(
                JSON.stringify({
                  error: {
                    message: result.error ?? 'Strata proxy upstream error',
                    type: 'strata_proxy_error',
                  },
                }),
              );
            } catch {
              // socket may already be gone
            }
          }
          if (!raw.writableEnded && !raw.destroyed) {
            raw.end();
          }
        },
      });
    },
  });
}
