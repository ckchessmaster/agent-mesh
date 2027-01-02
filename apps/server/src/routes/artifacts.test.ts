import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { createMemoryTurnToken } from '../memories/memory-token.js';
import { InMemoryProjectStore } from '../projects/project-store.js';
import { InMemorySessionStore } from '../sessions/session-store.js';
import { SessionEventBus } from '../sessions/event-bus.js';
import {
  MAX_ARTIFACT_CONTENT_BYTES,
  registerArtifactRunnerRoutes,
} from './artifacts.js';

const SECRET = Buffer.alloc(32, 11);

function makeToken(sessionId: string, projectId: string | null, turnId = 'turn-1'): string {
  return createMemoryTurnToken(SECRET, { sessionId, projectId, turnId });
}

describe('Runner artifact routes (/api/runner/artifacts)', () => {
  it('rejects missing and invalid turn tokens with 401', async () => {
    const app = Fastify();
    registerArtifactRunnerRoutes(app, {
      sessionStore: new InMemorySessionStore(),
      projectStore: new InMemoryProjectStore(),
      eventBus: new SessionEventBus(),
      turnTokenSecret: SECRET,
    });
    await app.ready();

    const unauth = await app.inject({ method: 'GET', url: '/api/runner/artifacts/session' });
    expect(unauth.statusCode).toBe(401);

    const bogus = await app.inject({
      method: 'GET',
      url: '/api/runner/artifacts/session',
      headers: { authorization: 'Bearer not-a-real-token' },
    });
    expect(bogus.statusCode).toBe(401);

    await app.close();
  });

  it('uploads, lists, and looks up session artifacts, enforcing token.sessionId', async () => {
    const sessionStore = new InMemorySessionStore();
    const projectStore = new InMemoryProjectStore();
    const eventBus = new SessionEventBus();
    const app = Fastify();
    registerArtifactRunnerRoutes(app, {
      sessionStore,
      projectStore,
      eventBus,
      turnTokenSecret: SECRET,
    });
    await app.ready();

    const tokenA = makeToken('sess-a', 'proj-a');
    const tokenB = makeToken('sess-b', 'proj-a');

    const events: { type: string; title?: string; version?: number }[] = [];
    const unsubscribe = eventBus.subscribe('sess-a', (envelope) => {
      const event = envelope.event as { type: string; title?: string; version?: number };
      events.push({ type: event.type, title: event.title, version: event.version });
    });

    // Upload (extra sessionId in body must be ignored; token wins)
    const upload = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/session',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: {
        name: 'qa-report.md',
        content: '# QA Report\nAll good.',
        sessionId: 'sess-b',
      },
    });
    expect(upload.statusCode).toBe(201);
    const artifact = upload.json() as { artifact: { id: string; sessionId: string; version: number } };
    expect(artifact.artifact.sessionId).toBe('sess-a');
    expect(artifact.artifact.version).toBe(1);

    // Re-upload bumps version
    const reupload = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/session',
      headers: { authorization: `Bearer ${tokenA}` },
      payload: { name: 'qa-report.md', content: '# QA Report\nEven better.' },
    });
    expect(reupload.statusCode).toBe(201);
    expect((reupload.json() as { artifact: { version: number } }).artifact.version).toBe(2);

    // artifact_updated published on the session bus (live SSE update)
    expect(events.some((e) => e.type === 'artifact_updated' && e.title === 'qa-report.md')).toBe(true);
    unsubscribe();

    // Session B sees no artifacts from Session A
    const listB = await app.inject({
      method: 'GET',
      url: '/api/runner/artifacts/session',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(listB.statusCode).toBe(200);
    expect((listB.json() as { artifacts: unknown[] }).artifacts).toEqual([]);

    // Session A lists its own artifact; includeContent=false strips bodies
    const listA = await app.inject({
      method: 'GET',
      url: '/api/runner/artifacts/session',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(listA.statusCode).toBe(200);
    const listAJson = listA.json() as { artifacts: { name: string; content: string }[] };
    expect(listAJson.artifacts).toHaveLength(1);
    expect(listAJson.artifacts[0]!.name).toBe('qa-report.md');

    const listANoContent = await app.inject({
      method: 'GET',
      url: '/api/runner/artifacts/session?includeContent=false',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(listANoContent.statusCode).toBe(200);
    expect((listANoContent.json() as { artifacts: Record<string, unknown>[] }).artifacts[0]).not.toHaveProperty('content');

    // Lookup by name and by id
    const byName = await app.inject({
      method: 'GET',
      url: '/api/runner/artifacts/session/lookup?name=qa-report.md',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(byName.statusCode).toBe(200);
    expect(
      (byName.json() as { artifact: { id: string } }).artifact.id,
    ).toBe(artifact.artifact.id);

    const byId = await app.inject({
      method: 'GET',
      url: `/api/runner/artifacts/session/lookup?artifactId=${artifact.artifact.id}`,
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(byId.statusCode).toBe(200);

    const lookupMissing = await app.inject({
      method: 'GET',
      url: '/api/runner/artifacts/session/lookup',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(lookupMissing.statusCode).toBe(400);

    const lookupNope = await app.inject({
      method: 'GET',
      url: '/api/runner/artifacts/session/lookup?name=missing.md',
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(lookupNope.statusCode).toBe(404);

    await app.close();
  });

  it('enforces project scoping and stores sourceSessionId on project uploads', async () => {
    const app = Fastify();
    const projectStore = new InMemoryProjectStore();
    registerArtifactRunnerRoutes(app, {
      sessionStore: new InMemorySessionStore(),
      projectStore,
      eventBus: new SessionEventBus(),
      turnTokenSecret: SECRET,
    });
    await app.ready();

    const withProject = makeToken('sess-a', 'proj-a');
    const withoutProject = makeToken('sess-c', null);

    const upload = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/project',
      headers: { authorization: `Bearer ${withProject}` },
      payload: { name: 'spec.md', content: '# Spec', kind: 'spec' },
    });
    expect(upload.statusCode).toBe(201);
    const uploaded = (upload.json() as { artifact: { projectId: string; sourceSessionId: string } }).artifact;
    expect(uploaded.projectId).toBe('proj-a');
    expect(uploaded.sourceSessionId).toBe('sess-a');

    const list = await app.inject({
      method: 'GET',
      url: '/api/runner/artifacts/project',
      headers: { authorization: `Bearer ${withProject}` },
    });
    expect(list.statusCode).toBe(200);
    expect((list.json() as { artifacts: unknown[]; projectId: string }).artifacts).toHaveLength(1);

    // Project-less sessions get 403 on all project endpoints
    for (const [method, url] of [
      ['GET', '/api/runner/artifacts/project'],
      ['GET', '/api/runner/artifacts/project/lookup?name=spec.md'],
      ['POST', '/api/runner/artifacts/project'],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${withoutProject}` },
        ...(method === 'POST' ? { payload: { name: 'x.md', content: 'x' } } : {}),
      });
      expect(res.statusCode).toBe(403);
      expect((res.json() as { error: string }).error).toBe('no_project');
    }

    // Session B (different session, same project) still reaches project artifacts
    const tokenB = makeToken('sess-b', 'proj-a');
    const listB = await app.inject({
      method: 'GET',
      url: '/api/runner/artifacts/project',
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(listB.statusCode).toBe(200);
    expect((listB.json() as { artifacts: unknown[] }).artifacts).toHaveLength(1);

    await app.close();
  });

  it('validates upload bodies (size, contentType, name, kind)', async () => {
    const app = Fastify();
    registerArtifactRunnerRoutes(app, {
      sessionStore: new InMemorySessionStore(),
      projectStore: new InMemoryProjectStore(),
      eventBus: new SessionEventBus(),
      turnTokenSecret: SECRET,
    });
    await app.ready();
    const token = makeToken('sess-a', null);
    const headers = { authorization: `Bearer ${token}` };

    const tooBig = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/session',
      headers,
      payload: { name: 'big.md', content: 'x'.repeat(MAX_ARTIFACT_CONTENT_BYTES + 1) },
    });
    expect(tooBig.statusCode).toBe(400);
    expect((tooBig.json() as { error: string }).error).toBe('content_too_large');

    const badContentType = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/session',
      headers,
      payload: { name: 'x.md', content: 'x', contentType: 'application/octet-stream' },
    });
    expect(badContentType.statusCode).toBe(400);

    const goodContentType = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/session',
      headers,
      payload: { name: 'x.json', content: '{}', contentType: 'application/json' },
    });
    expect(goodContentType.statusCode).toBe(201);

    for (const name of ['', '   ', 'a'.repeat(201), 'bad\u0000name.md', 'dir/../../escape.md']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/runner/artifacts/session',
        headers,
        payload: { name, content: 'x' },
      });
      expect(res.statusCode, `name "${name}" should be rejected`).toBe(400);
    }

    const badKind = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/session',
      headers,
      payload: { name: 'x.md', content: 'x', kind: 'not-a-kind' },
    });
    expect(badKind.statusCode).toBe(400);

    const nulSession = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/session',
      headers,
      payload: { name: 'x.md', content: 'hello\u0000world' },
    });
    expect(nulSession.statusCode).toBe(400);

    const nulProject = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/project',
      headers: { authorization: `Bearer ${makeToken('sess-a', 'proj-a')}` },
      payload: { name: 'x.md', content: 'hello\u0000world' },
    });
    expect(nulProject.statusCode).toBe(400);

    await app.close();
  });

  it('strips NUL bytes in ProjectStore.upsertArtifact (defense in depth for Postgres)', async () => {
    const projectStore = new InMemoryProjectStore();
    const saved = await projectStore.upsertArtifact('proj-1', 'bad\u0000name.md', {
      content: 'a\u0000b\u0000c',
    });
    expect(saved.name).toBe('badname.md');
    expect(saved.content).toBe('abc');
  });

  it('blocks pr_review sessions from uploading artifacts and blocks project uploads in Plan Mode', async () => {
    const sessionStore = new InMemorySessionStore();
    const projectStore = new InMemoryProjectStore();
    const app = Fastify();
    registerArtifactRunnerRoutes(app, {
      sessionStore,
      projectStore,
      eventBus: new SessionEventBus(),
      turnTokenSecret: SECRET,
    });
    await app.ready();

    const prReviewSession = await sessionStore.create({
      title: 'PR Review: test',
      sessionKind: 'pr_review',
      projectId: 'proj-a',
      mode: 'interactive',
      phase: 'pr_review',
    });
    const planSession = await sessionStore.create({
      title: 'Plan session',
      sessionKind: 'standard',
      projectId: 'proj-a',
      mode: 'interactive',
      phase: 'grill_me',
    });
    const autoSession = await sessionStore.create({
      title: 'Autopilot session',
      sessionKind: 'standard',
      projectId: 'proj-a',
      mode: 'autopilot',
      phase: 'implement',
    });

    const prReviewHeaders = { authorization: `Bearer ${makeToken(prReviewSession.id, 'proj-a')}` };
    const planHeaders = { authorization: `Bearer ${makeToken(planSession.id, 'proj-a')}` };
    const autoHeaders = { authorization: `Bearer ${makeToken(autoSession.id, 'proj-a')}` };

    // pr_review cannot write session or project artifacts
    for (const url of ['/api/runner/artifacts/session', '/api/runner/artifacts/project']) {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: prReviewHeaders,
        payload: { name: 'note.md', content: 'nope' },
      });
      expect(res.statusCode).toBe(403);
    }

    // Plan Mode can upload session artifacts and read project artifacts,
    // but cannot upload durable project artifacts.
    const planSessionUpload = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/session',
      headers: planHeaders,
      payload: { name: 'plan.md', content: '# Draft plan' },
    });
    expect(planSessionUpload.statusCode).toBe(201);

    const planProjectRead = await app.inject({
      method: 'GET',
      url: '/api/runner/artifacts/project',
      headers: planHeaders,
    });
    expect(planProjectRead.statusCode).toBe(200);

    const planProjectUpload = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/project',
      headers: planHeaders,
      payload: { name: 'spec.md', content: '# Spec' },
    });
    expect(planProjectUpload.statusCode).toBe(403);
    expect((planProjectUpload.json() as { error: string }).error).toBe('plan_mode_read_only');

    // Autopilot can upload project artifacts
    const autoProjectUpload = await app.inject({
      method: 'POST',
      url: '/api/runner/artifacts/project',
      headers: autoHeaders,
      payload: { name: 'spec.md', content: '# Spec' },
    });
    expect(autoProjectUpload.statusCode).toBe(201);

    await app.close();
  });
});