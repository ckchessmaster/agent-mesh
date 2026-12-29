import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import { OpenRouterBalancePoller } from '../routing/quota-health.js';
import { InMemoryAttachmentStorage, type AttachmentStorage } from '../storage/s3.js';
import { isUniqueViolation } from './project-store.js';
import type {
  DispatchTurnOptions,
  RunnerCommandResultMessage,
  RunnerDiffResultMessage,
  RunnerDispatcher,
  RunnerTurnResultMessage,
  RunnerWorktreeGcResultMessage,
  ServerDispatchTurnInput,
} from '../runner/runner-hub.js';

class MockProjectRunnerDispatcher implements RunnerDispatcher {
  readonly dispatches: ServerDispatchTurnInput[] = [];

  listRunners() {
    return [];
  }
  hasOnlineRunner() {
    return true;
  }
  async dispatchTurn(
    input: ServerDispatchTurnInput,
    _options?: DispatchTurnOptions,
  ): Promise<RunnerTurnResultMessage> {
    this.dispatches.push(input);
    return {
      type: 'turn_result',
      requestId: 'req-mock',
      sessionId: input.sessionId,
      turnId: input.turnId,
      status: 'completed',
      finalText: 'Done',
      externalSessionId: null,
      usage: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estimatedCostUsd: 0.01,
      },
      durationMs: 120,
    };
  }
  async cancelTurn() {
    return true;
  }
  async requestDiff(input: { sessionId: string; baseBranch: string }): Promise<RunnerDiffResultMessage> {
    return {
      type: 'diff_result',
      requestId: 'diff-mock',
      sessionId: input.sessionId,
      baseBranch: input.baseBranch,
      files: [],
      patch: '',
      truncated: false,
    };
  }
  async requestShipAction(): Promise<RunnerCommandResultMessage> {
    return {
      type: 'command_result',
      requestId: 'ship-mock',
      command: 'ship',
      exitCode: 0,
      stdout: '{}',
      stderr: '',
      durationMs: 10,
    };
  }
  async requestWorktreeCleanup(): Promise<RunnerWorktreeGcResultMessage> {
    return {
      type: 'worktree_gc_result',
      requestId: 'gc-mock',
      removedPaths: [],
      keptPaths: [],
      errors: [],
    };
  }
}

/**
 * Attachment storage wrapper that delegates to an in-memory store but lets a test
 * inject per-key failures: `nullKey` makes the object disappear (stream -> null) and
 * `throwKey` makes the read throw, exercising the server's skipped-file paths.
 */
class ControllableAttachmentStorage implements AttachmentStorage {
  readonly mode = 'memory' as const;
  private readonly inner = new InMemoryAttachmentStorage();
  private readonly nullKeys = new Set<string>();
  private readonly throwKeys = new Set<string>();

  nullKey(storageKey: string): void {
    this.nullKeys.add(storageKey);
  }
  throwKey(storageKey: string): void {
    this.throwKeys.add(storageKey);
  }

  async uploadAttachment(input: Parameters<AttachmentStorage['uploadAttachment']>[0]) {
    return this.inner.uploadAttachment(input);
  }
  async getAttachmentStream(storageKey: string) {
    if (this.throwKeys.has(storageKey)) {
      throw new Error('simulated storage read failure');
    }
    if (this.nullKeys.has(storageKey)) {
      return null;
    }
    return this.inner.getAttachmentStream(storageKey);
  }
  async deleteAttachment(storageKey: string): Promise<void> {
    return this.inner.deleteAttachment(storageKey);
  }
  async healthCheck() {
    return this.inner.healthCheck();
  }
}

async function createTestApp(attachmentStorage?: AttachmentStorage) {
  const runner = new MockProjectRunnerDispatcher();
  const config = loadConfig({
    NODE_ENV: 'test',
    STATIC_API_KEY: 'test-key',
    MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  });
  const app = await buildApp({
    config,
    runnerDispatcher: runner,
    openRouterPoller: new OpenRouterBalancePoller({ fetchFn: async () => new Response('{}') }),
    startShipPoller: false,
    logger: false,
    ...(attachmentStorage ? { attachmentStorage } : {}),
  });

  await app.ctx.providerStore.create({
    id: 'provider-1',
    name: 'Test Claude',
    harnessType: 'claude',
    modelId: 'claude-sonnet-4-5',
    credentials: { apiKey: 'provider-secret-key' },
    enabled: true,
  });

  return { app, runner, headers: { authorization: 'Bearer test-key' } };
}

/** Builds a multipart/form-data body (as a Buffer, so binary payloads survive intact). */
function buildMultipartUpload(
  filename: string,
  contentType: string,
  content: Buffer | string,
  boundary: string,
): Buffer {
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    'utf8',
  );
  const body = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return Buffer.concat([head, body, tail]);
}

describe('Projects API, context delivery, and repo-less sessions', () => {
  it('supports project CRUD, many-to-many repo linking, and delete session handling', async () => {
    const { app, headers } = await createTestApp();
    try {
      const repo1Res = await app.inject({
        method: 'POST',
        url: '/api/repos',
        headers,
        payload: {
          name: 'Frontend Repo',
          cloneUrl: 'https://github.com/org/frontend.git',
          defaultRoutingPreset: 'workhorse',
          homelabNamespaces: ['web-ns'],
        },
      });
      expect(repo1Res.statusCode).toBe(201);
      const repo1 = repo1Res.json().repo;

      const repo2Res = await app.inject({
        method: 'POST',
        url: '/api/repos',
        headers,
        payload: {
          name: 'Backend Repo',
          cloneUrl: 'https://github.com/org/backend.git',
        },
      });
      const repo2 = repo2Res.json().repo;

      // Create Project 1 linking repo1
      const proj1Res = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: {
          name: 'Platform Core',
          description: 'Shared platform work',
          icon: 'cpu',
          color: '#10b981',
          instructions: 'Always run unit tests before committing.',
          homelabNamespaces: ['platform-ns'],
          defaultRoutingPreset: 'heavy',
          repoIds: [repo1.id],
        },
      });
      expect(proj1Res.statusCode).toBe(201);
      const proj1 = proj1Res.json().project;
      expect(proj1.repoIds).toEqual([repo1.id]);

      // Link repo1 to a second project too (many-to-many) & link repo2 to proj1
      const proj2Res = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: { name: 'Mobile App', repoIds: [repo1.id] },
      });
      expect(proj2Res.statusCode).toBe(201);
      const proj2 = proj2Res.json().project;

      const linkRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${proj1.id}/repos`,
        headers,
        payload: { repoId: repo2.id, isPrimary: false },
      });
      expect(linkRes.statusCode).toBe(201);
      expect(linkRes.json().repoIds).toEqual([repo1.id, repo2.id]);

      // Create two sessions in proj1 and one in proj2
      const sess1Res = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { projectId: proj1.id, repoId: repo1.id, title: 'Session A' },
      });
      expect(sess1Res.statusCode).toBe(201);
      const sess1 = sess1Res.json().session;
      // Routing preset inherits Project default over Repo default
      expect(sess1.routingOverride).toBe('heavy');

      // Delete proj1 with default deleteSessions=false -> moves sessions to Chats (projectId = null)
      const del1Res = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${proj1.id}`,
        headers,
      });
      expect(del1Res.statusCode).toBe(204);

      const sess1After = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sess1.id}`,
        headers,
      });
      expect(sess1After.statusCode).toBe(200);
      expect(sess1After.json().session.projectId).toBeNull();

      // Create session in proj2 and delete proj2 with deleteSessions=true
      const sess2Res = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { projectId: proj2.id, title: 'Session B' },
      });
      const sess2 = sess2Res.json().session;

      const del2Res = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${proj2.id}?deleteSessions=true`,
        headers,
      });
      expect(del2Res.statusCode).toBe(204);

      const sess2After = await app.inject({
        method: 'GET',
        url: `/api/sessions/${sess2.id}`,
        headers,
      });
      expect(sess2After.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('delivers auto instructions, manual opt-in files/artifacts/env, and handles repo-less sessions', async () => {
    const { app, runner, headers } = await createTestApp();
    try {
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: {
          name: 'Home Server',
          instructions: 'Use kustomize overlays for prod.',
          homelabNamespaces: ['kube-system'],
          links: [{ id: 'lnk-1', title: 'Grafana', url: 'https://grafana.local' }],
        },
      });
      const proj = projRes.json().project;

      // Upload a project file via multipart
      const boundary = '----AgentMeshTestBoundary';
      const multipartBody = [
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="cluster-notes.txt"',
        'Content-Type: text/plain',
        '',
        'Node 1 has 64GB RAM',
        `--${boundary}--`,
        '',
      ].join('\r\n');

      const uploadRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/files`,
        headers: {
          ...headers,
          'content-type': `multipart/form-data; boundary=${boundary}`,
        },
        payload: multipartBody,
      });
      expect(uploadRes.statusCode).toBe(201);
      const uploadedFile = uploadRes.json().file;
      expect(uploadedFile.filename).toBe('cluster-notes.txt');

      // Download file back
      const downloadRes = await app.inject({
        method: 'GET',
        url: `/api/projects/${proj.id}/files/${uploadedFile.id}/download`,
        headers,
      });
      expect(downloadRes.statusCode).toBe(200);
      expect(downloadRes.body).toBe('Node 1 has 64GB RAM');

      // Create a standalone project artifact
      const artRes = await app.inject({
        method: 'PUT',
        url: `/api/projects/${proj.id}/artifacts/architecture.md`,
        headers,
        payload: { kind: 'spec', content: '# Cluster Architecture\n3 nodes' },
      });
      expect(artRes.statusCode).toBe(200);
      const projArtifact = artRes.json().artifact;

      // Add a secret and a non-secret env var
      const secretEnvRes = await app.inject({
        method: 'PUT',
        url: `/api/projects/${proj.id}/env`,
        headers,
        payload: {
          key: 'CLOUDFLARE_TOKEN',
          value: 'super-secret-cf-token',
          isSecret: true,
          description: 'DNS API token',
        },
      });
      expect(secretEnvRes.statusCode).toBe(200);
      // Secret value must NEVER be returned in API response
      expect(secretEnvRes.json().envVar.valuePreview).toBeNull();
      expect(secretEnvRes.json().envVar.hasValue).toBe(true);

      const plainEnvRes = await app.inject({
        method: 'PUT',
        url: `/api/projects/${proj.id}/env`,
        headers,
        payload: {
          key: 'CLUSTER_NAME',
          value: 'homelab-prod',
          isSecret: false,
        },
      });
      expect(plainEnvRes.statusCode).toBe(200);
      expect(plainEnvRes.json().envVar.valuePreview).toBe('homelab-prod');

      // Create a repo-less session opting into ONLY the file and CLUSTER_NAME (NOT CLOUDFLARE_TOKEN)
      const sessRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          projectId: proj.id,
          repoId: null,
          title: 'Plan DNS migration',
          homelabContextEnabled: true,
          projectContextSelection: {
            fileIds: [uploadedFile.id],
            artifactIds: [projArtifact.id],
            envKeys: ['CLUSTER_NAME'],
          },
          initialMessage: 'Inspect cluster notes and architecture',
        },
      });
      expect(sessRes.statusCode).toBe(201);
      const session = sessRes.json().session;
      expect(session.repoId).toBeNull();
      expect(session.worktreePath).toBe(`/scratch/${session.id}`);

      await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);

      expect(runner.dispatches).toHaveLength(1);
      const dispatched = runner.dispatches[0]!;
      expect(dispatched.repoLocalPath).toBeNull();
      expect(dispatched.repoRemoteUrl).toBeNull();
      expect(dispatched.branchName).toBeNull();
      expect(dispatched.homelabNamespaces).toEqual(['kube-system']);
      expect(dispatched.projectContext?.instructions).toBe('Use kustomize overlays for prod.');
      expect(dispatched.projectContext?.files.map((f) => f.filename)).toEqual([
        'cluster-notes.txt',
        'architecture.md',
      ]);
      expect(dispatched.env?.CLUSTER_NAME).toBe('homelab-prod');
      // CLOUDFLARE_TOKEN was not opted-in so it must not be passed
      expect(dispatched.env?.CLOUDFLARE_TOKEN).toBeUndefined();
      // Provider creds must remain intact
      expect(dispatched.env?.ANTHROPIC_API_KEY).toBe('provider-secret-key');

      // Diff and Ship on repo-less session return 400
      const diffRes = await app.inject({
        method: 'GET',
        url: `/api/sessions/${session.id}/diff`,
        headers,
      });
      expect(diffRes.statusCode).toBe(400);

      const shipRes = await app.inject({
        method: 'POST',
        url: `/api/sessions/${session.id}/ship`,
        headers,
        payload: {},
      });
      expect(shipRes.statusCode).toBe(400);

      // Promote a session artifact into the project
      await app.inject({
        method: 'PUT',
        url: `/api/sessions/${session.id}/artifacts/spec.md`,
        headers,
        payload: { kind: 'spec', content: '# DNS Migration Spec\nStep 1' },
      });

      const promoteRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/artifacts/promote`,
        headers,
        payload: {
          sessionId: session.id,
          artifactName: 'spec.md',
          targetName: 'dns-spec.md',
        },
      });
      expect(promoteRes.statusCode).toBe(201);
      expect(promoteRes.json().artifact.sourceSessionId).toBe(session.id);

      // Project detail includes usage rollup from the completed turn
      const detailRes = await app.inject({
        method: 'GET',
        url: `/api/projects/${proj.id}`,
        headers,
      });
      expect(detailRes.statusCode).toBe(200);
      const detail = detailRes.json();
      expect(detail.usage.totals.turns).toBe(1);
      // Default CLI providers have costTier: 'subscription', so synthetic CLI $ estimates are zeroed out.
      expect(detail.usage.totals.costUsd).toBe(0);
      expect(detail.envVars).toHaveLength(2);
      const secretItem = detail.envVars.find((v: { key: string }) => v.key === 'CLOUDFLARE_TOKEN');
      expect(secretItem.valuePreview).toBeNull();
    } finally {
      await app.close();
    }
  });

  it('persists and updates project requiredLabels and useWorktrees with defaults', async () => {
    const { app, headers } = await createTestApp();
    try {
      const defaultProjRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: { name: 'Standard Web App' },
      });
      expect(defaultProjRes.statusCode).toBe(201);
      expect(defaultProjRes.json().project.requiredLabels).toEqual([]);
      expect(defaultProjRes.json().project.useWorktrees).toBe(true);

      const gameProjRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: {
          name: 'Godot RPG',
          requiredLabels: ['godot', 'windows', 'godot'],
          useWorktrees: false,
        },
      });
      expect(gameProjRes.statusCode).toBe(201);
      const gameProj = gameProjRes.json().project;
      expect(gameProj.requiredLabels).toEqual(['godot', 'windows']);
      expect(gameProj.useWorktrees).toBe(false);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${gameProj.id}`,
        headers,
        payload: {
          requiredLabels: ['godot', 'gpu:rtx'],
          useWorktrees: true,
        },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().project.requiredLabels).toEqual(['godot', 'gpu:rtx']);
      expect(patchRes.json().project.useWorktrees).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('returns the live maxAttachmentBytes on project detail and reflects settings changes', async () => {
    const { app, headers } = await createTestApp();
    try {
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: { name: 'Cap Probe' },
      });
      expect(projRes.statusCode).toBe(201);
      const proj = projRes.json().project;

      // Boots at the 25 MiB code default.
      const detailRes = await app.inject({
        method: 'GET',
        url: `/api/projects/${proj.id}`,
        headers,
      });
      expect(detailRes.statusCode).toBe(200);
      expect(detailRes.json().maxAttachmentBytes).toBe(26_214_400);

      // Lowering the cap live is reflected on the next detail fetch (no restart).
      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers,
        payload: { maxAttachmentBytes: 2_097_152 },
      });
      expect(patchRes.statusCode).toBe(200);

      const detailRes2 = await app.inject({
        method: 'GET',
        url: `/api/projects/${proj.id}`,
        headers,
      });
      expect(detailRes2.json().maxAttachmentBytes).toBe(2_097_152);
    } finally {
      await app.close();
    }
  });

  it('stages a project file larger than the old hardcoded 5 MiB cap when within maxAttachmentBytes', async () => {
    const { app, runner, headers } = await createTestApp();
    try {
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: { name: 'Big File Project' },
      });
      const proj = projRes.json().project;

      // 6 MiB PDF — between the old hardcoded 5 MiB staging cap and the 25 MiB default.
      const bigPdf = Buffer.alloc(6 * 1024 * 1024, 0x41);
      const boundary = '----BigPdfBoundary';
      const uploadRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/files`,
        headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: buildMultipartUpload('big-spec.pdf', 'application/pdf', bigPdf, boundary),
      });
      expect(uploadRes.statusCode).toBe(201);
      const uploaded = uploadRes.json().file;
      expect(uploaded.sizeBytes).toBe(6 * 1024 * 1024);

      const sessRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          projectId: proj.id,
          repoId: null,
          title: 'Stage big PDF',
          projectContextSelection: { fileIds: [uploaded.id], artifactIds: [], envKeys: [] },
          initialMessage: 'Summarize the spec',
        },
      });
      expect(sessRes.statusCode).toBe(201);
      const session = sessRes.json().session;
      await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);

      expect(runner.dispatches).toHaveLength(1);
      const dispatched = runner.dispatches[0]!;
      // The 6 MiB file stages cleanly now that the cap tracks maxAttachmentBytes.
      expect(dispatched.projectContext?.files.map((f) => f.filename)).toEqual(['big-spec.pdf']);
      expect(dispatched.projectContext?.skippedFiles).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('reports an oversize selected file in skippedFiles with the live cap and still builds projectContext when it is the only selection', async () => {
    const { app, runner, headers } = await createTestApp();
    try {
      // No instructions, so a skipped-only selection is the sole reason for projectContext.
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: { name: 'Skip Only', instructions: '' },
      });
      const proj = projRes.json().project;

      // Upload a 2 MiB file under the default 25 MiB cap, then lower the cap to 1 MiB.
      const boundary = '----OversizeBoundary';
      const uploadRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/files`,
        headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
        payload: buildMultipartUpload(
          'oversize.bin',
          'application/octet-stream',
          Buffer.alloc(2 * 1024 * 1024, 0x42),
          boundary,
        ),
      });
      expect(uploadRes.statusCode).toBe(201);
      const uploaded = uploadRes.json().file;
      expect(uploaded.sizeBytes).toBe(2 * 1024 * 1024);

      const patchRes = await app.inject({
        method: 'PATCH',
        url: '/api/settings',
        headers,
        payload: { maxAttachmentBytes: 1_048_576 },
      });
      expect(patchRes.statusCode).toBe(200);

      const sessRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: {
          projectId: proj.id,
          repoId: null,
          title: 'Only skipped selection',
          projectContextSelection: { fileIds: [uploaded.id], artifactIds: [], envKeys: [] },
          initialMessage: 'Inspect the selected file',
        },
      });
      expect(sessRes.statusCode).toBe(201);
      const session = sessRes.json().session;
      await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);

      expect(runner.dispatches).toHaveLength(1);
      const dispatched = runner.dispatches[0]!;
      // projectContext is still populated even though the only selected item was
      // skipped and the project has no instructions (warn & continue, never null).
      expect(dispatched.projectContext).not.toBeNull();
      expect(dispatched.projectContext?.instructions ?? '').toBe('');
      expect(dispatched.projectContext?.files).toEqual([]);
      expect(dispatched.projectContext?.skippedFiles).toEqual([
        {
          filename: 'oversize.bin',
          reason: 'exceeds max staging size (2097152 > 1048576 bytes)',
        },
      ]);
      // The reason cites the LIVE cap (1 MiB = 1048576), not the old hardcoded 5 MiB
      // (5242880), proving the staging cap tracks getMaxAttachmentBytes().
      expect(dispatched.projectContext?.skippedFiles[0]?.reason).toContain('1048576');
      expect(dispatched.projectContext?.skippedFiles[0]?.reason).not.toContain('5242880');
    } finally {
      await app.close();
    }
  });

  it('reports missing storage objects, read failures, and stale file ids in skippedFiles while still dispatching', async () => {
    const storage = new ControllableAttachmentStorage();
    const { app, runner, headers } = await createTestApp(storage);
    try {
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: { name: 'Skip Modes', instructions: '' },
      });
      const proj = projRes.json().project;

      const upload = async (filename: string, content: string) => {
        const boundary = `----${filename}Boundary`;
        const res = await app.inject({
          method: 'POST',
          url: `/api/projects/${proj.id}/files`,
          headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` },
          payload: buildMultipartUpload(filename, 'application/octet-stream', content, boundary),
        });
        expect(res.statusCode).toBe(201);
        return res.json().file;
      };

      const missing = await upload('missing.bin', 'missing-bytes');
      const throwing = await upload('throwing.bin', 'throw-bytes');
      const stale = await upload('stale.bin', 'stale-bytes');

      // Simulate a vanished object and a throwing read for two of the three files.
      storage.nullKey(missing.storageKey);
      storage.throwKey(throwing.storageKey);

      // Delete the third file's record entirely (selection will still reference it).
      const delRes = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${proj.id}/files/${stale.id}`,
        headers,
      });
      expect(delRes.statusCode).toBe(204);

      const dispatchFor = async (title: string, fileIds: string[]) => {
        const sessRes = await app.inject({
          method: 'POST',
          url: '/api/sessions',
          headers,
          payload: {
            projectId: proj.id,
            repoId: null,
            title,
            projectContextSelection: { fileIds, artifactIds: [], envKeys: [] },
            initialMessage: 'Inspect the selected project file',
          },
        });
        expect(sessRes.statusCode).toBe(201);
        const session = sessRes.json().session;
        await app.ctx.sessionOrchestrator.waitForSessionIdle(session.id);
        const dispatched = runner.dispatches.find((d) => d.sessionId === session.id);
        expect(dispatched).toBeDefined();
        return dispatched!;
      };

      const missingDispatch = await dispatchFor('Missing object', [missing.id]);
      expect(missingDispatch.projectContext?.files).toEqual([]);
      expect(missingDispatch.projectContext?.skippedFiles).toEqual([
        { filename: 'missing.bin', reason: 'file object not found in storage' },
      ]);

      const throwingDispatch = await dispatchFor('Read failure', [throwing.id]);
      expect(throwingDispatch.projectContext?.files).toEqual([]);
      expect(throwingDispatch.projectContext?.skippedFiles).toHaveLength(1);
      expect(throwingDispatch.projectContext?.skippedFiles[0]?.filename).toBe('throwing.bin');
      expect(throwingDispatch.projectContext?.skippedFiles[0]?.reason).toContain('storage read failed');
      expect(throwingDispatch.projectContext?.skippedFiles[0]?.reason).toContain(
        'simulated storage read failure',
      );

      const staleDispatch = await dispatchFor('Stale id', [stale.id]);
      expect(staleDispatch.projectContext?.files).toEqual([]);
      expect(staleDispatch.projectContext?.skippedFiles).toEqual([
        { filename: stale.id, reason: 'project file record no longer exists' },
      ]);

      // All three turns still dispatched (warn & continue, never a silent drop).
      expect(runner.dispatches).toHaveLength(3);
    } finally {
      await app.close();
    }
  });
});

describe('isUniqueViolation (drizzle-orm >= 0.44 error wrapping)', () => {
  it('detects a direct pg unique-violation code', () => {
    expect(isUniqueViolation(Object.assign(new Error('dup'), { code: '23505' }))).toBe(true);
  });

  it('detects a unique violation wrapped in DrizzleQueryError (err.cause.code)', () => {
    const pgErr = Object.assign(new Error('dup key'), { code: '23505' });
    const wrapped = new Error('query failed', { cause: pgErr });
    expect(isUniqueViolation(wrapped)).toBe(true);
  });

  it('ignores other error codes and non-object inputs', () => {
    expect(isUniqueViolation(Object.assign(new Error('x'), { code: '23503' }))).toBe(false);
    expect(isUniqueViolation(new Error('plain'))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
    expect(isUniqueViolation('23505')).toBe(false);
  });
});

describe('Preferred runner targeting on projects and sessions', () => {
  it('persists project preferredRunner on create/patch and inherits or overrides it at session creation', async () => {
    const { app, headers } = await createTestApp();
    try {
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers,
        payload: {
          name: 'Desktop Game',
          preferredRunner: 'runner:chris-desktop',
        },
      });
      expect(projRes.statusCode).toBe(201);
      const project = projRes.json().project;
      expect(project.preferredRunner).toBe('runner:chris-desktop');

      // Sessions created in the project inherit the default when unspecified.
      const inheritedRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { projectId: project.id, title: 'Inherited' },
      });
      expect(inheritedRes.statusCode).toBe(201);
      expect(inheritedRes.json().session.preferredRunner).toBe('runner:chris-desktop');

      // An explicit `null` forces Auto, overriding the project default.
      const explicitAutoRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { projectId: project.id, title: 'Explicit Auto', preferredRunner: null },
      });
      expect(explicitAutoRes.statusCode).toBe(201);
      expect(explicitAutoRes.json().session.preferredRunner).toBeNull();

      // An explicit different target is stored verbatim.
      const overrideRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { projectId: project.id, title: 'Pooled', preferredRunner: 'role:pooled' },
      });
      expect(overrideRes.statusCode).toBe(201);
      expect(overrideRes.json().session.preferredRunner).toBe('role:pooled');

      // Patching the project default persists and can be cleared back to Auto.
      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}`,
        headers,
        payload: { preferredRunner: 'role:pooled' },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().project.preferredRunner).toBe('role:pooled');

      const clearRes = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}`,
        headers,
        payload: { preferredRunner: null },
      });
      expect(clearRes.statusCode).toBe(200);
      expect(clearRes.json().project.preferredRunner).toBeNull();

      // Malformed targets are rejected rather than silently downgraded to Auto.
      const badRes = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${project.id}`,
        headers,
        payload: { preferredRunner: 'role:local' },
      });
      expect(badRes.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });

  it('updates session preferredRunner via PATCH and drops the hub worktree pin when it changes', async () => {
    const { app, headers } = await createTestApp();
    try {
      const sessRes = await app.inject({
        method: 'POST',
        url: '/api/sessions',
        headers,
        payload: { title: 'Target me' },
      });
      expect(sessRes.statusCode).toBe(201);
      const session = sessRes.json().session;
      expect(session.preferredRunner).toBeNull();

      const clearSpy = vi
        .spyOn(app.ctx.runnerHub, 'clearSessionRunner')
        .mockImplementation(() => {});

      const patchRes = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${session.id}`,
        headers,
        payload: { preferredRunner: 'runner:chris-desktop' },
      });
      expect(patchRes.statusCode).toBe(200);
      expect(patchRes.json().session.preferredRunner).toBe('runner:chris-desktop');
      expect(clearSpy).toHaveBeenCalledWith(session.id);

      // Same-value patch does not needlessly drop the pin.
      clearSpy.mockClear();
      const sameRes = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${session.id}`,
        headers,
        payload: { preferredRunner: 'runner:chris-desktop' },
      });
      expect(sameRes.statusCode).toBe(200);
      expect(clearSpy).not.toHaveBeenCalled();

      // Unrelated patches never touch the pin.
      clearSpy.mockClear();
      await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${session.id}`,
        headers,
        payload: { title: 'Renamed' },
      });
      expect(clearSpy).not.toHaveBeenCalled();

      // Malformed session targets are rejected.
      const badRes = await app.inject({
        method: 'PATCH',
        url: `/api/sessions/${session.id}`,
        headers,
        payload: { preferredRunner: 'runner:' },
      });
      expect(badRes.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
