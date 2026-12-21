import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InMemorySessionStore } from '../sessions/session-store.js';
import type { SessionOrchestrator } from '../sessions/session-orchestrator.js';
import type { SessionEventBus } from '../sessions/event-bus.js';
import { registerSessionRoutes } from './sessions.js';

interface CloseCall {
  sessionId: string;
}

async function buildTestApp(options: {
  sessionStore: InMemorySessionStore;
  closeSpy: (sessionId: string) => { sent: boolean; runnerId?: string; reason?: string };
}) {
  const app: FastifyInstance = Fastify();
  registerSessionRoutes(app, {
    sessionStore: options.sessionStore,
    orchestrator: {} as SessionOrchestrator,
    eventBus: {} as SessionEventBus,
    runnerHub: { sendCloseBrowserSession: options.closeSpy },
  });
  await app.ready();
  return app;
}

describe('session browser-close lifecycle', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      await app?.close();
    }
  });

  it('POST /api/sessions/:id/browser/close returns 404 for unknown sessions', async () => {
    const sessionStore = new InMemorySessionStore();
    const closeSpy = vi.fn(() => ({ sent: true }));
    const app = await buildTestApp({ sessionStore, closeSpy });
    apps.push(app);

    const res = await app.inject({
      method: 'POST',
      url: '/api/sessions/sess-missing/browser/close',
    });
    expect(res.statusCode).toBe(404);
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('POST /api/sessions/:id/browser/close dispatches close_browser_session to the owning runner', async () => {
    const sessionStore = new InMemorySessionStore();
    const session = await sessionStore.create({ title: 'CU session', computerUse: true });
    const calls: CloseCall[] = [];
    const app = await buildTestApp({
      sessionStore,
      closeSpy: (sessionId) => {
        calls.push({ sessionId });
        return { sent: true, runnerId: 'runner-1' };
      },
    });
    apps.push(app);

    const res = await app.inject({
      method: 'POST',
      url: `/api/sessions/${session.id}/browser/close`,
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ closed: true });
    expect(calls).toEqual([{ sessionId: session.id }]);
  });

  it('DELETE /api/sessions/:id tears down the persistent browser', async () => {
    const sessionStore = new InMemorySessionStore();
    const session = await sessionStore.create({ title: 'CU session', computerUse: true });
    const calls: CloseCall[] = [];
    const app = await buildTestApp({
      sessionStore,
      closeSpy: (sessionId) => {
        calls.push({ sessionId });
        return { sent: false, reason: 'runner_offline' };
      },
    });
    apps.push(app);

    const res = await app.inject({ method: 'DELETE', url: `/api/sessions/${session.id}` });
    expect(res.statusCode).toBe(204);
    expect(calls).toEqual([{ sessionId: session.id }]);
  });

  it('archiving via PATCH tears down the persistent browser', async () => {
    const sessionStore = new InMemorySessionStore();
    const session = await sessionStore.create({ title: 'CU session', computerUse: true });
    const calls: CloseCall[] = [];
    const app = await buildTestApp({
      sessionStore,
      closeSpy: (sessionId) => {
        calls.push({ sessionId });
        return { sent: true };
      },
    });
    apps.push(app);

    const res = await app.inject({
      method: 'PATCH',
      url: `/api/sessions/${session.id}`,
      payload: { archivedAt: new Date().toISOString() },
    });
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual([{ sessionId: session.id }]);
  });
});