import { describe, expect, it } from 'vitest';
import {
  InMemoryMcpApprovalStore,
  computeMcpArgsHash,
} from './mcp-approval-store.js';
import { McpApprovalService } from './mcp-approval-service.js';
import { canonicalizeMcpArgsJson } from '@agentmesh/shared';

function makeInput(overrides: Partial<Parameters<InMemoryMcpApprovalStore['createRequest']>[0]> = {}) {
  return {
    sessionId: 'sess-1',
    turnId: 'turn-1',
    serverId: 'srv-1',
    serverName: 'github-mcp',
    toolName: 'create_issue',
    args: { title: 'Hello', repo: 'a/b' },
    argsHash: computeMcpArgsHash({ title: 'Hello', repo: 'a/b' }),
    timeoutMs: 600_000,
    ...overrides,
  };
}

describe('InMemoryMcpApprovalStore', () => {
  it('computes a stable canonical args hash', () => {
    const a = computeMcpArgsHash({ b: 1, a: 2 });
    const b = computeMcpArgsHash({ a: 2, b: 1 });
    expect(a).toBe(b);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(a).not.toBe(computeMcpArgsHash({ a: 2, b: 3 }));
  });

  it('creates pending requests with redacted args', async () => {
    const store = new InMemoryMcpApprovalStore();
    const { request } = await store.createRequest(
      makeInput({ args: { title: 'x', api_key: 'sk-secret' } }),
    );
    expect(request.status).toBe('pending');
    expect(request.decision).toBeNull();
    expect(request.redactedArgs).toEqual({ title: 'x', api_key: '***redacted***' });
    // Raw secrets never persist.
    expect(JSON.stringify(request)).not.toContain('sk-secret');
  });

  it('dedupes identical pending requests (same session/server/tool/hash)', async () => {
    const store = new InMemoryMcpApprovalStore();
    const first = await store.createRequest(makeInput());
    const second = await store.createRequest(makeInput());
    expect(second.deduped).toBe(true);
    expect(second.request.id).toBe(first.request.id);

    // Different args => different hash => new request.
    const third = await store.createRequest(
      makeInput({ args: { title: 'different' }, argsHash: computeMcpArgsHash({ title: 'different' }) }),
    );
    expect(third.deduped).toBe(false);
    expect(third.request.id).not.toBe(first.request.id);
  });

  it('auto-approves when a session grant exists and records the audit row', async () => {
    const store = new InMemoryMcpApprovalStore();
    await store.grantSessionAccess('sess-1', 'srv-1', 'create_issue');
    const { request, autoApproved } = await store.createRequest(makeInput());
    expect(autoApproved).toBe(true);
    expect(request.status).toBe('approved');
    expect(request.decision).toBe('approve_session');

    // Grants are tool-scoped: another tool still gates.
    const other = await store.createRequest(makeInput({ toolName: 'delete_repo' }));
    expect(other.autoApproved).toBe(false);
    expect(other.request.status).toBe('pending');

    // Grants are session-scoped.
    const otherSession = await store.createRequest(makeInput({ sessionId: 'sess-2' }));
    expect(otherSession.autoApproved).toBe(false);
  });

  it('decides pending requests atomically (only once)', async () => {
    const store = new InMemoryMcpApprovalStore();
    const { request } = await store.createRequest(makeInput());
    const decided = await store.decide(request.id, { decision: 'deny', reason: 'nope' });
    expect(decided?.status).toBe('denied');
    expect(decided?.decision).toBe('deny');
    expect(decided?.reason).toBe('nope');
    // Second decide is a no-op.
    const again = await store.decide(request.id, { decision: 'approve_once' });
    expect(again).toBeNull();
  });

  it('expires overdue pending requests', async () => {
    const store = new InMemoryMcpApprovalStore();
    const now = new Date('2026-12-30T00:00:00.000Z');
    // 2-minute budget => expiresAt 00:02:00.
    const { request } = await store.createRequest(makeInput({ timeoutMs: 120_000, now }));
    expect(request.status).toBe('pending');

    const notYet = await store.expireOverduePending(new Date('2026-12-30T00:00:30.000Z'));
    expect(notYet).toEqual([]);

    const expired = await store.expireOverduePending(new Date('2026-12-30T00:02:30.000Z'));
    expect(expired).toEqual([request.id]);
    const reloaded = await store.getById(request.id);
    expect(reloaded?.status).toBe('expired');
  });

  it('records outcomes and lists per session', async () => {
    const store = new InMemoryMcpApprovalStore();
    const { request } = await store.createRequest(makeInput());
    await store.decide(request.id, { decision: 'approve_once' });
    expect(await store.recordOutcome(request.id, 'ok')).toBe(true);
    expect(await store.recordOutcome('missing', 'ok')).toBe(false);

    const listed = await store.listBySession('sess-1');
    expect(listed).toHaveLength(1);
    expect(listed[0]?.outcome).toBe('ok');
    expect(await store.listBySession('sess-2')).toHaveLength(0);
    expect(await store.listRecent()).toHaveLength(1);
  });

  it('waits for a decision made concurrently', async () => {
    const store = new InMemoryMcpApprovalStore();
    const { request } = await store.createRequest(makeInput());
    const waitPromise = store.waitForDecision(request.id, { timeoutMs: 5_000, pollMs: 20 });
    setTimeout(() => {
      void store.decide(request.id, { decision: 'approve_once' });
    }, 60);
    const result = await waitPromise;
    expect(result?.status).toBe('approved');
    expect(result?.decision).toBe('approve_once');
  });
});

describe('McpApprovalService', () => {
  function makeService(overrides: Partial<ConstructorParameters<typeof McpApprovalService>[0]> = {}) {
    const store = new InMemoryMcpApprovalStore();
    const published: { sessionId: string; event: { type: string } }[] = [];
    const statusUpdates: { sessionId: string; status: string }[] = [];
    // Fake session store that tracks status transitions like the real one.
    const sessionStatus = new Map<string, string>([['sess-1', 'running']]);
    const service = new McpApprovalService({
      store,
      eventBus: {
        publish: (sessionId: string, event: { type: string }) => {
          published.push({ sessionId, event });
        },
      } as never,
      sessionStore: {
        getById: async (id: string) =>
          sessionStatus.has(id)
            ? { id, status: sessionStatus.get(id), title: 'Test' }
            : null,
        update: async (id: string, input: { status?: string }) => {
          if (input.status) sessionStatus.set(id, input.status);
          statusUpdates.push({ sessionId: id, status: String(input.status) });
          return { id, status: input.status };
        },
      } as never,
      getApprovalTimeoutMs: () => 600_000,
      ...overrides,
    });
    return { store, service, published, statusUpdates };
  }

  it('broadcasts mcp_approval_requested and parks the session in waiting_user', async () => {
    const { service, published, statusUpdates } = makeService();
    const { request } = await service.createRequest({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      args: { title: 'x' },
      argsHash: computeMcpArgsHash({ title: 'x' }),
    });
    expect(request.status).toBe('pending');
    expect(published.map((p) => p.event.type)).toContain('mcp_approval_requested');
    expect(statusUpdates).toContainEqual({ sessionId: 'sess-1', status: 'waiting_user' });
  });

  it('approve_session persists a grant that auto-approves later calls', async () => {
    const { service, published, statusUpdates } = makeService();
    const first = await service.createRequest({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      args: { title: 'x' },
      argsHash: computeMcpArgsHash({ title: 'x' }),
    });
    await service.decide(first.request.id, 'approve_session');
    expect(published.map((p) => p.event.type)).toContain('mcp_approval_resolved');
    // Session restored to running once the queue drains.
    expect(statusUpdates).toContainEqual({ sessionId: 'sess-1', status: 'running' });

    const second = await service.createRequest({
      sessionId: 'sess-1',
      turnId: 'turn-2',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      args: { title: 'y' },
      argsHash: computeMcpArgsHash({ title: 'y' }),
    });
    expect(second.autoApproved).toBe(true);
    expect(second.request.status).toBe('approved');
    expect(second.request.decision).toBe('approve_session');
  });

  it('approve_always invokes the tool-policy callback', async () => {
    const calls: Array<{ serverId: string; toolName: string }> = [];
    const { service } = makeService({
      applyAlwaysApproval: async (serverId, toolName) => {
        calls.push({ serverId, toolName });
      },
    });
    const { request } = await service.createRequest({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      args: { title: 'x' },
      argsHash: computeMcpArgsHash({ title: 'x' }),
    });
    await service.decide(request.id, 'approve_always');
    expect(calls).toEqual([{ serverId: 'srv-1', toolName: 'create_issue' }]);
  });

  it('approve_always auto-approves a second call to the same tool in the current turn', async () => {
    // The persisted `always` tool policy only reaches the runner proxy on the
    // NEXT turn (it loads toolPolicies from --config-file at startup), so the
    // decision must also persist a session grant: without it a second gated
    // call to the same tool before the next turn re-prompts the user.
    const { service, published } = makeService({
      applyAlwaysApproval: async () => {},
    });
    const first = await service.createRequest({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      args: { title: 'x' },
      argsHash: computeMcpArgsHash({ title: 'x' }),
    });
    await service.decide(first.request.id, 'approve_always');

    // Second call, SAME turn, different args: auto-approved silently.
    const second = await service.createRequest({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      args: { title: 'y' },
      argsHash: computeMcpArgsHash({ title: 'y' }),
    });
    expect(second.autoApproved).toBe(true);
    expect(second.request.status).toBe('approved');
    expect(second.deduped).toBe(false);
    // No second approval card is broadcast for the auto-approved call.
    const requestedEvents = published.filter((p) => p.event.type === 'mcp_approval_requested');
    expect(requestedEvents).toHaveLength(1);

    // The grant is tool-scoped: a different tool in the same turn still gates.
    const other = await service.createRequest({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'delete_repo',
      args: { repo: 'a/b' },
      argsHash: computeMcpArgsHash({ repo: 'a/b' }),
    });
    expect(other.autoApproved).toBe(false);
    expect(other.request.status).toBe('pending');
  });

  it('refuses to decide a request whose deadline already passed (lazy expiry)', async () => {
    const store = new InMemoryMcpApprovalStore();
    const past = new Date('2026-12-30T00:00:00.000Z');
    const { request } = await store.createRequest(
      makeInput({ timeoutMs: 1_000, now: past }),
    );
    const service = new McpApprovalService({
      store,
      now: () => new Date('2026-12-30T00:05:00.000Z'),
    });
    const decided = await service.decide(request.id, 'approve_once');
    expect(decided?.status).toBe('expired');
    const reloaded = await store.getById(request.id);
    expect(reloaded?.status).toBe('expired');
  });

  it('deny broadcasts resolution with the reason', async () => {
    const { service, published } = makeService();
    const { request } = await service.createRequest({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      args: { title: 'x' },
      argsHash: computeMcpArgsHash({ title: 'x' }),
    });
    const decided = await service.decide(request.id, 'deny', 'too risky');
    expect(decided?.status).toBe('denied');
    const resolved = published.find((p) => p.event.type === 'mcp_approval_resolved');
    expect(resolved).toBeDefined();
  });

  it('listRecent exposes the audit trail with redacted args only', async () => {
    const { service } = makeService();
    await service.createRequest({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      args: { title: 'x', password: 'hunter2' },
      argsHash: computeMcpArgsHash({ title: 'x', password: 'hunter2' }),
    });
    const recent = await service.listRecent();
    expect(recent).toHaveLength(1);
    expect(JSON.stringify(recent)).not.toContain('hunter2');
    expect((recent[0]?.redactedArgs as Record<string, unknown>)?.password).toBe(
      '***redacted***',
    );
    expect(canonicalizeMcpArgsJson({ title: 'x', password: 'hunter2' })).toContain('password');
  });
});