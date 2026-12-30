import {
  DecideMcpApprovalBodySchema,
  ListMcpApprovalsQuerySchema,
  McpApprovalWaitResponseSchema,
  RunnerMcpApprovalCreateBodySchema,
  RunnerMcpApprovalOutcomeBodySchema,
} from '@agentmesh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { McpApprovalService } from '../mcp/mcp-approval-service.js';
import { computeMcpArgsHash } from '../mcp/mcp-approval-store.js';
import {
  extractBearerTokenFromHeader,
  verifyMemoryTurnToken,
  type MemoryTurnTokenPayload,
} from '../memories/memory-token.js';

/** Public (user-auth bypassing) path prefix guarded by the runner turn token. */
export const RUNNER_MCP_APPROVALS_PUBLIC_PATH = '/api/runner/mcp-approvals';

/** Per-call cap for the runner long-poll so proxies re-poll within HTTP budgets. */
const MAX_WAIT_POLL_MS = 30_000;
const MIN_WAIT_POLL_MS = 1_000;

declare module 'fastify' {
  interface FastifyRequest {
    mcpApprovalTurnToken?: MemoryTurnTokenPayload;
  }
}

export interface McpApprovalRoutesDeps {
  approvalService: McpApprovalService;
  /** HMAC secret shared with the memory turn token (scoped per turn). */
  memoryTokenSecret: string | Buffer;
  now?: () => Date;
}

function toWaitResponse(request: {
  id: string;
  status: string;
  decision: string | null;
  reason: string | null;
  argsHash: string;
  expiresAt: string;
}) {
  return McpApprovalWaitResponseSchema.parse({
    id: request.id,
    status: request.status,
    decision: request.decision,
    reason: request.reason,
    argsHash: request.argsHash,
    expiresAt: request.expiresAt,
  });
}

/**
 * MCP tool-call approval gate endpoints.
 *
 * Runner-facing routes (`/api/runner/mcp-approvals/*`) authenticate with the
 * scoped per-turn HMAC token issued on `dispatch_turn` (same secret as the
 * memory MCP routes) and are registered on the public auth path. User-facing
 * routes (`/api/mcp-approvals*`) go through the standard global auth hook.
 */
export function registerMcpApprovalRoutes(app: FastifyInstance, deps: McpApprovalRoutesDeps): void {
  // -------------------------------------------------------------------------
  // User-facing routes (standard auth)
  // -------------------------------------------------------------------------

  app.post<{ Params: { id: string } }>('/api/mcp-approvals/:id/decide', async (request, reply) => {
    const parsed = DecideMcpApprovalBodySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'bad_request',
        message: parsed.error.issues.map((i) => i.message).join('; ') || 'Invalid decision body.',
      });
    }
    const approval = await deps.approvalService.decide(
      request.params.id,
      parsed.data.decision,
      parsed.data.reason,
    );
    if (!approval) {
      return reply.code(404).send({ error: 'not_found', message: 'Approval request not found.' });
    }
    return { approval };
  });

  app.get<{ Querystring: { sessionId?: string; limit?: string } }>(
    '/api/mcp-approvals',
    async (request, reply) => {
      const parsed = ListMcpApprovalsQuerySchema.safeParse(request.query ?? {});
      if (!parsed.success) {
        return reply.code(400).send({
          error: 'bad_request',
          message: 'Invalid query parameters.',
        });
      }
      const { sessionId, limit } = parsed.data;
      const approvals = sessionId
        ? await deps.approvalService.listBySession(sessionId, limit ?? 50)
        : await deps.approvalService.listRecent(limit ?? 100);
      return { approvals };
    },
  );

  // -------------------------------------------------------------------------
  // Runner-facing routes (scoped turn-token auth; public path prefix)
  // -------------------------------------------------------------------------

  app.register(
    async (runnerApp) => {
      runnerApp.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
        const token = extractBearerTokenFromHeader(request.headers.authorization);
        if (!token) {
          return reply.code(401).send({
            error: 'unauthorized',
            message: 'A scoped turn token is required (Authorization: Bearer <token>).',
          });
        }
        const payload = verifyMemoryTurnToken(deps.memoryTokenSecret, token, {
          nowMs: (deps.now ?? (() => new Date()))().getTime(),
        });
        if (!payload) {
          return reply.code(401).send({
            error: 'unauthorized',
            message: 'Invalid or expired turn token.',
          });
        }
        request.mcpApprovalTurnToken = payload;
      });

      // Create (or dedupe against) a pending approval request for a gated
      // tool call. The server recomputes the canonical args hash and binds
      // the request to the token's session/turn.
      runnerApp.post('/', async (request, reply) => {
        const token = request.mcpApprovalTurnToken!;
        const parsed = RunnerMcpApprovalCreateBodySchema.safeParse(request.body ?? {});
        if (!parsed.success) {
          return reply.code(400).send({
            error: 'bad_request',
            message:
              parsed.error.issues.map((i) => i.message).join('; ') ||
              'Invalid approval request body.',
          });
        }
        const body = parsed.data;
        const serverHash = computeMcpArgsHash(body.args ?? null);
        if (serverHash !== body.argsHash) {
          // Fail closed: the client's hash must bind the exact args the
          // server stores; a mismatch means tampering or a bug.
          return reply.code(400).send({
            error: 'args_hash_mismatch',
            message: 'Provided argsHash does not match the canonical hash of the arguments.',
          });
        }

        const { request: created, autoApproved } = await deps.approvalService.createRequest({
          sessionId: token.sessionId,
          turnId: token.turnId,
          serverId: body.serverId,
          serverName: body.serverName,
          toolName: body.toolName,
          args: body.args ?? null,
          argsHash: body.argsHash,
        });
        void autoApproved;
        return { approval: toWaitResponse(created) };
      });

      // Long-poll a request until it leaves `pending` (capped per call; the
      // proxy re-polls within its overall wait budget).
      runnerApp.get<{ Params: { id: string }; Querystring: { timeoutMs?: string } }>(
        '/:id/wait',
        async (request, reply) => {
          const token = request.mcpApprovalTurnToken!;
          const existing = await deps.approvalService.getById(request.params.id);
          if (!existing || existing.sessionId !== token.sessionId) {
            return reply
              .code(404)
              .send({ error: 'not_found', message: 'Approval request not found.' });
          }
          const rawTimeout = Number(request.query.timeoutMs);
          const timeoutMs = Number.isFinite(rawTimeout)
            ? Math.min(Math.max(rawTimeout, MIN_WAIT_POLL_MS), MAX_WAIT_POLL_MS)
            : 25_000;
          const record = await deps.approvalService.waitForDecision(request.params.id, {
            timeoutMs,
          });
          if (!record) {
            return reply
              .code(404)
              .send({ error: 'not_found', message: 'Approval request not found.' });
          }
          return { approval: toWaitResponse(record) };
        },
      );

      // Record the post-execution outcome of an approved call (audit trail).
      runnerApp.post<{ Params: { id: string } }>('/:id/outcome', async (request, reply) => {
        const token = request.mcpApprovalTurnToken!;
        const existing = await deps.approvalService.getById(request.params.id);
        if (!existing || existing.sessionId !== token.sessionId) {
          return reply
            .code(404)
            .send({ error: 'not_found', message: 'Approval request not found.' });
        }
        const parsed = RunnerMcpApprovalOutcomeBodySchema.safeParse(request.body ?? {});
        if (!parsed.success) {
          return reply.code(400).send({
            error: 'bad_request',
            message: 'Invalid outcome body.',
          });
        }
        const recorded = await deps.approvalService.recordOutcome(
          request.params.id,
          parsed.data.outcome,
        );
        return { recorded };
      });
    },
    { prefix: RUNNER_MCP_APPROVALS_PUBLIC_PATH },
  );
}