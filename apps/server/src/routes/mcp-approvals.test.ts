import { randomBytes } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { createMemoryTurnToken } from '../memories/memory-token.js';
import { canonicalizeMcpArgsJson } from '@agentmesh/shared';
import { createHash } from 'node:crypto';
import {
  InMemoryMcpApprovalStore,
  computeMcpArgsHash,
} from '../mcp/mcp-approval-store.js';
import { McpApprovalService } from '../mcp/mcp-approval-service.js';
import { registerMcpApprovalRoutes } from './mcp-approvals.js';

const TOKEN_SECRET = randomBytes(32);

function hashArgs(args: unknown): string {
  return createHash('sha256').update(canonicalizeMcpArgsJson(args), 'utf8').digest('hex');
}

function makeToken(sessionId: string, turnId: string): string {
  return createMemoryTurnToken(TOKEN_SECRET, {
    sessionId,
    projectId: null,
    turnId,
  });
}

function makeApp(): {
  app: FastifyInstance;
  service: McpApprovalService;
  store: InMemoryMcpApprovalStore;
} {
  const store = new InMemoryMcpApprovalStore();
  const service = new McpApprovalService({ store });
  const app = Fastify();
  registerMcpApprovalRoutes(app, {
    approvalService: service,
    memoryTokenSecret: TOKEN_SECRET,
  });
  return { app, service, store };
}

describe('MCP approval routes (runner-facing)', () => {
  it('creates a pending approval request bound to the turn token session', async () => {
    const { app } = makeApp();
    const args = { title: 'Hello', api_key: 'sk-secret' };
    const res = await app.inject({
      method: 'POST',
      url: '/api/runner/mcp-approvals',
      headers: { authorization: `Bearer ${makeToken('sess-1', 'turn-1')}` },
      payload: {
        serverId: 'srv-1',
        serverName: 'github-mcp',
        toolName: 'create_issue',
        args,
        argsHash: hashArgs(args),
      },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.approval.status).toBe('pending');
    expect(body.approval.id).toBeTruthy();
    // The stored record carries redacted args only.
    const listed = await app.inject({
      method: 'GET',
      url: '/api/mcp-approvals?sessionId=sess-1',
    });
    const approvals = listed.json().approvals;
    expect(approvals).toHaveLength(1);
    expect(JSON.stringify(approvals)).not.toContain('sk-secret');
    expect(approvals[0].redactedArgs.api_key).toBe('***redacted***');
  });

  it('rejects requests without a valid turn token', async () => {
    const { app } = makeApp();
    const noToken = await app.inject({
      method: 'POST',
      url: '/api/runner/mcp-approvals',
      payload: { serverId: 's', serverName: 'n', toolName: 't', argsHash: 'a'.repeat(64) },
    });
    expect(noToken.statusCode).toBe(401);

    const badToken = await app.inject({
      method: 'POST',
      url: '/api/runner/mcp-approvals',
      headers: { authorization: 'Bearer nope.nope.nope' },
      payload: { serverId: 's', serverName: 'n', toolName: 't', argsHash: 'a'.repeat(64) },
    });
    expect(badToken.statusCode).toBe(401);
  });

  it('rejects an argsHash that does not bind the supplied arguments', async () => {
    const { app } = makeApp();
    const res = await app.inject({
      method: 'POST',
      url: '/api/runner/mcp-approvals',
      headers: { authorization: `Bearer ${makeToken('sess-1', 'turn-1')}` },
      payload: {
        serverId: 'srv-1',
        serverName: 'github-mcp',
        toolName: 'create_issue',
        args: { title: 'Hello' },
        argsHash: 'f'.repeat(64),
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('args_hash_mismatch');
  });

  it('long-polls wait and returns terminal statuses; outcomes are recorded', async () => {
    const { app, store } = makeApp();
    const token = makeToken('sess-2', 'turn-2');
    const args = { path: '/tmp/x' };
    const created = await app.inject({
      method: 'POST',
      url: '/api/runner/mcp-approvals',
      headers: { authorization: `Bearer ${token}` },
      payload: {
        serverId: 'srv-1',
        serverName: 'github-mcp',
        toolName: 'write_file',
        args,
        argsHash: hashArgs(args),
      },
    });
    const id = created.json().approval.id as string;

    // Pending wait within budget returns pending.
    const pendingWait = await app.inject({
      method: 'GET',
      url: `/api/runner/mcp-approvals/${id}/wait?timeoutMs=1000`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(pendingWait.statusCode).toBe(200);
    expect(pendingWait.json().approval.status).toBe('pending');

    // Decide via the user-facing endpoint; the wait poll then sees approved.
    const decided = await app.inject({
      method: 'POST',
      url: `/api/mcp-approvals/${id}/decide`,
      payload: { decision: 'approve_once' },
    });
    expect(decided.statusCode).toBe(200);
    expect(decided.json().approval.status).toBe('approved');

    const finalWait = await app.inject({
      method: 'GET',
      url: `/api/runner/mcp-approvals/${id}/wait?timeoutMs=1000`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(finalWait.json().approval.status).toBe('approved');
    expect(finalWait.json().approval.argsHash).toBe(hashArgs(args));

    const outcome = await app.inject({
      method: 'POST',
      url: `/api/runner/mcp-approvals/${id}/outcome`,
      headers: { authorization: `Bearer ${token}` },
      payload: { outcome: 'ok' },
    });
    expect(outcome.statusCode).toBe(200);
    const record = await store.getById(id);
    expect(record?.outcome).toBe('ok');
  });

  it('scopes runner routes to the token session (cross-session reads 404)', async () => {
    const { app } = makeApp();
    const created = await app.inject({
      method: 'POST',
      url: '/api/runner/mcp-approvals',
      headers: { authorization: `Bearer ${makeToken('sess-a', 'turn-a')}` },
      payload: {
        serverId: 'srv-1',
        serverName: 'github-mcp',
        toolName: 'create_issue',
        args: {},
        argsHash: hashArgs({}),
      },
    });
    const id = created.json().approval.id as string;

    const foreign = await app.inject({
      method: 'GET',
      url: `/api/runner/mcp-approvals/${id}/wait?timeoutMs=1000`,
      headers: { authorization: `Bearer ${makeToken('sess-b', 'turn-b')}` },
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('expires overdue pending requests through the wait endpoint', async () => {
    const { app, store } = makeApp();
    const token = makeToken('sess-3', 'turn-3');
    // Create directly with a 1s budget in the past-ish window.
    await store.createRequest({
      sessionId: 'sess-3',
      turnId: 'turn-3',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'write_file',
      args: { x: 1 },
      argsHash: computeMcpArgsHash({ x: 1 }),
      timeoutMs: 1,
      now: new Date(Date.now() - 5_000),
    });
    const [pending] = await store.listPendingBySession('sess-3');
    expect(pending).toBeDefined();

    const waited = await app.inject({
      method: 'GET',
      url: `/api/runner/mcp-approvals/${pending!.id}/wait?timeoutMs=1000`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(waited.json().approval.status).toBe('expired');
  });
});

describe('MCP approval routes (user-facing)', () => {
  it('decide rejects invalid bodies and unknown ids', async () => {
    const { app } = makeApp();
    const bad = await app.inject({
      method: 'POST',
      url: '/api/mcp-approvals/req-x/decide',
      payload: { decision: 'approve_forever' },
    });
    expect(bad.statusCode).toBe(400);

    const missing = await app.inject({
      method: 'POST',
      url: '/api/mcp-approvals/req-x/decide',
      payload: { decision: 'deny' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('lists recent approvals across sessions for the audit tab', async () => {
    const { app } = makeApp();
    for (const sessionId of ['sess-a', 'sess-b']) {
      await app.inject({
        method: 'POST',
        url: '/api/runner/mcp-approvals',
        headers: { authorization: `Bearer ${makeToken(sessionId, `turn-${sessionId}`)}` },
        payload: {
          serverId: 'srv-1',
          serverName: 'github-mcp',
          toolName: 'create_issue',
          args: { sessionId },
          argsHash: hashArgs({ sessionId }),
        },
      });
    }
    const res = await app.inject({ method: 'GET', url: '/api/mcp-approvals?limit=10' });
    expect(res.statusCode).toBe(200);
    expect(res.json().approvals).toHaveLength(2);
  });
});