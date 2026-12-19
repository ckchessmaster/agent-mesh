import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import {
  buildSkillAssetDirKey,
  type HarvestedSkillCandidate,
  type SkillAssetSyncPackage,
} from '@agentmesh/shared';
import {
  DrizzleCustomSkillStore,
  InMemoryCustomSkillStore,
} from '../skills/custom-skill-store.js';
import { InMemorySkillPackageStore } from '../skills/skill-package-store.js';
import { RunnerUnavailableError } from '../runner/runner-hub.js';
import { registerSkillRoutes } from './skills.js';

function makeCandidate(overrides: Partial<HarvestedSkillCandidate> = {}): HarvestedSkillCandidate {
  return {
    name: 'Modern Web Guidance',
    description: 'Use modern web platform APIs.',
    content: '# Guidance\nUse Baseline features.',
    sourcePath: 'workspace/.agents/skills/modern-web/SKILL.md',
    slug: 'modern-web-guidance',
    companionFiles: [
      {
        relativePath: 'references/apis.md',
        contentBase64: Buffer.from('api notes', 'utf8').toString('base64'),
        sizeBytes: 9,
      },
    ],
    ...overrides,
  };
}

describe('npx skill package routes', () => {
  it('returns 400 on invalid command and 503 when no pooled npx runner is online', async () => {
    const app = Fastify();
    registerSkillRoutes(app, {
      customSkillStore: new InMemoryCustomSkillStore(),
      skillPackageStore: new InMemorySkillPackageStore(),
      runnerDispatcher: {
        hasOnlineRunner: () => true,
        hasPooledNpxRunner: () => false,
        dispatchTurn: vi.fn(),
        cancelTurn: vi.fn(),
        requestDiff: vi.fn(),
        requestWorktreeCleanup: vi.fn(),
        requestShipAction: vi.fn(),
        listRunners: () => [],
        installNpxSkill: async () => {
          throw new RunnerUnavailableError('No pooled runner with npx available');
        },
      } as never,
    });

    const badRes = await app.inject({
      method: 'POST',
      url: '/api/skills/npx/preview',
      payload: { command: 'npx foo; rm -rf /' },
    });
    expect(badRes.statusCode).toBe(400);

    const noRunnerRes = await app.inject({
      method: 'POST',
      url: '/api/skills/npx/preview',
      payload: { command: 'npx modern-web-guidance@latest install' },
    });
    expect(noRunnerRes.statusCode).toBe(503);

    const listRes = await app.inject({ method: 'GET', url: '/api/skills' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().npxSkillInstallAvailable).toBe(false);
    await app.close();
  });

  it('supports preview -> commit -> update (preserving overrides) -> uninstall and asset sync', async () => {
    const app = Fastify();
    const customSkillStore = new InMemoryCustomSkillStore();
    const skillPackageStore = new InMemorySkillPackageStore();
    const syncedEvents: Array<{ packages: SkillAssetSyncPackage[]; removeSlugs?: string[] }> = [];

    let currentCandidates: HarvestedSkillCandidate[] = [makeCandidate()];

    registerSkillRoutes(app, {
      customSkillStore,
      skillPackageStore,
      runnerDispatcher: {
        hasOnlineRunner: () => true,
        hasPooledNpxRunner: () => true,
        listSkills: async () => ({ skills: [], error: null }),
        installNpxSkill: async () => ({
          type: 'npx_skill_install_result',
          requestId: 'req-1',
          ok: true,
          exitCode: 0,
          stdout: 'installed',
          stderr: '',
          skills: currentCandidates,
        }),
        syncSkillAssets: (params: {
          packages: SkillAssetSyncPackage[];
          removeSlugs?: string[];
        }) => {
          syncedEvents.push(params);
          return 1;
        },
      } as never,
    });

    // 1. Preview
    const previewRes = await app.inject({
      method: 'POST',
      url: '/api/skills/npx/preview',
      payload: { command: 'npx modern-web-guidance@latest install' },
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.json().packageName).toBe('modern-web-guidance');
    expect(previewRes.json().skills).toHaveLength(1);

    // 2. Commit
    const commitRes = await app.inject({
      method: 'POST',
      url: '/api/skills/npx/commit',
      payload: {
        command: 'npx modern-web-guidance@latest install',
        defaultTriggerMode: 'auto',
        selectedSkills: previewRes.json().skills,
      },
    });
    expect(commitRes.statusCode).toBe(201);
    const pkgId: string = commitRes.json().package.id;
    const skillId: string = commitRes.json().skills[0].id;
    expect(commitRes.json().addedCount).toBe(1);
    expect(syncedEvents).toHaveLength(1);

    // 3. User customizes triggerMode, slashCommand, modeHint, and enabled
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/skills/custom/${skillId}`,
      payload: {
        triggerMode: 'manual',
        slashCommand: '/mwg',
        modeHint: 'autopilot',
        enabled: false,
      },
    });
    expect(patchRes.statusCode).toBe(200);

    // 4. Update package with updated content + a new skill
    currentCandidates = [
      makeCandidate({ content: '# Guidance v2\nUpdated instructions.' }),
      makeCandidate({
        name: 'CSS Subgrid',
        sourcePath: 'workspace/.agents/skills/css-subgrid/SKILL.md',
        slug: 'css-subgrid',
        companionFiles: [],
      }),
    ];

    const updateRes = await app.inject({
      method: 'POST',
      url: `/api/skills/packages/${pkgId}/update`,
      payload: { pruneStale: true },
    });
    expect(updateRes.statusCode).toBe(200);
    expect(updateRes.json().updatedCount).toBe(1);
    expect(updateRes.json().addedCount).toBe(1);

    const updatedSkill = await customSkillStore.getById(skillId);
    expect(updatedSkill?.content).toContain('Guidance v2');
    // Overrides must be preserved
    expect(updatedSkill?.triggerMode).toBe('manual');
    expect(updatedSkill?.slashCommand).toBe('/mwg');
    expect(updatedSkill?.modeHint).toBe('autopilot');
    expect(updatedSkill?.enabled).toBe(false);

    // 5. GET /api/skills reflects package metadata
    const listRes = await app.inject({ method: 'GET', url: '/api/skills' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().npxSkillInstallAvailable).toBe(true);
    expect(listRes.json().packages).toHaveLength(1);
    expect(listRes.json().packages[0].skillCount).toBe(2);

    // 6. Uninstall package
    const delRes = await app.inject({
      method: 'DELETE',
      url: `/api/skills/packages/${pkgId}`,
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().removedSkillCount).toBe(2);
    expect(syncedEvents.at(-1)?.removeSlugs).toEqual([
      buildSkillAssetDirKey({ id: skillId, name: 'Modern Web Guidance' }),
    ]);
    expect(await customSkillStore.list({ packageId: pkgId })).toHaveLength(0);

    await app.close();
  });

  it('isolates companion asset keys across projects and rolls back partial package updates atomically', async () => {
    const app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
      if (err && typeof err === 'object' && 'statusCode' in err && typeof err.statusCode === 'number') {
        return reply.code(err.statusCode).send({ error: 'error', message: String(err) });
      }
      throw err;
    });

    const customSkillStore = new InMemoryCustomSkillStore();
    const skillPackageStore = new InMemorySkillPackageStore();
    const syncedEvents: Array<{ packages: SkillAssetSyncPackage[]; removeSlugs?: string[] }> = [];
    let currentCandidates: HarvestedSkillCandidate[] = [];

    registerSkillRoutes(app, {
      customSkillStore,
      skillPackageStore,
      runnerDispatcher: {
        hasOnlineRunner: () => true,
        hasPooledNpxRunner: () => true,
        installNpxSkill: async () => ({
          type: 'npx_skill_install_result',
          requestId: 'req-atomic',
          ok: true,
          exitCode: 0,
          stdout: '',
          stderr: '',
          skills: currentCandidates,
        }),
        syncSkillAssets: (params: {
          packages: SkillAssetSyncPackage[];
          removeSlugs?: string[];
        }) => {
          syncedEvents.push(params);
          return 1;
        },
      } as never,
    });

    // Install identically named skill into two different projects
    const commitA = await app.inject({
      method: 'POST',
      url: '/api/skills/npx/commit',
      payload: {
        command: 'npx modern-web-guidance@latest install',
        projectId: 'proj-a',
        selectedSkills: [makeCandidate()],
      },
    });
    const commitB = await app.inject({
      method: 'POST',
      url: '/api/skills/npx/commit',
      payload: {
        command: 'npx modern-web-guidance@latest install',
        projectId: 'proj-b',
        selectedSkills: [makeCandidate()],
      },
    });
    expect(commitA.statusCode).toBe(201);
    expect(commitB.statusCode).toBe(201);

    const skillA = commitA.json().skills[0];
    const skillB = commitB.json().skills[0];
    const keyA = buildSkillAssetDirKey(skillA);
    const keyB = buildSkillAssetDirKey(skillB);
    expect(keyA).not.toBe(keyB);
    expect(syncedEvents[0]!.packages[0]!.slug).toBe(keyA);
    expect(syncedEvents[1]!.packages[0]!.slug).toBe(keyB);

    // Deleting project A's package only removes keyA, leaving project B's key untouched
    const pkgAId: string = commitA.json().package.id;
    const delA = await app.inject({
      method: 'DELETE',
      url: `/api/skills/packages/${pkgAId}`,
    });
    expect(delA.statusCode).toBe(200);
    expect(syncedEvents.at(-1)?.removeSlugs).toEqual([keyA]);

    // Add a conflicting manual skill in proj-b, then try updating pkgB with skill #1 modified + skill #2 conflicting
    await customSkillStore.create({
      name: 'Conflicting Skill',
      projectId: 'proj-b',
      content: 'manual skill',
    });
    const pkgBId: string = commitB.json().package.id;
    const originalContent = (await customSkillStore.getById(skillB.id))!.content;
    const originalLastInstalledAt = (await skillPackageStore.getById(pkgBId))!.lastInstalledAt;

    currentCandidates = [
      makeCandidate({ content: '# Should Be Rolled Back' }),
      makeCandidate({
        name: 'Conflicting Skill',
        sourcePath: 'workspace/.agents/skills/conflicting/SKILL.md',
        slug: 'conflicting-skill',
        companionFiles: [],
      }),
    ];

    const failUpdate = await app.inject({
      method: 'POST',
      url: `/api/skills/packages/${pkgBId}/update`,
      payload: { pruneStale: true },
    });
    expect(failUpdate.statusCode).toBe(409);

    // Verify atomicity: skill #1 must NOT have been modified and lastInstalledAt unchanged
    expect((await customSkillStore.getById(skillB.id))!.content).toBe(originalContent);
    expect((await skillPackageStore.getById(pkgBId))!.lastInstalledAt).toBe(
      originalLastInstalledAt,
    );

    // Verify DrizzleCustomSkillStore wraps upsertPackageSkills inside db.transaction
    let txCalls = 0;
    const fakeDb = {
      transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
        txCalls += 1;
        const fakeTx = {
          select: () => ({
            from: () => ({
              where: () => ({
                orderBy: async () => [],
              }),
            }),
          }),
          insert: () => ({
            values: () => ({
              returning: async () => {
                throw new Error('simulated db failure');
              },
            }),
          }),
        };
        return fn(fakeTx);
      },
    };
    const drizzleStore = new DrizzleCustomSkillStore(fakeDb as never);
    await expect(
      drizzleStore.upsertPackageSkills({
        packageId: 'pkg-tx',
        projectId: null,
        defaultTriggerMode: 'auto',
        candidates: [makeCandidate()],
      }),
    ).rejects.toThrow('simulated db failure');
    expect(txCalls).toBe(1);

    await app.close();
  });

  it('accepts valid companion-file commits above 1 MiB and rejects invalid/oversized payloads', async () => {
    const app = Fastify();
    app.setErrorHandler((err, _req, reply) => {
      if (err && typeof err === 'object' && 'name' in err && err.name === 'ZodError') {
        return reply.code(400).send({ error: 'validation_error', message: String(err) });
      }
      throw err;
    });

    registerSkillRoutes(app, {
      customSkillStore: new InMemoryCustomSkillStore(),
      skillPackageStore: new InMemorySkillPackageStore(),
      runnerDispatcher: {
        hasOnlineRunner: () => true,
        hasPooledNpxRunner: () => true,
        syncSkillAssets: () => 1,
      } as never,
    });

    // 4 x 450 KB = 1.8 MB raw (~2.4 MB base64) -> well over Fastify's default 1 MiB body limit
    const chunk = Buffer.alloc(450 * 1024, 0x61);
    const chunkB64 = chunk.toString('base64');
    const largeValidCandidate = makeCandidate({
      name: 'Large Valid Skill',
      companionFiles: Array.from({ length: 4 }, (_, i) => ({
        relativePath: `references/part-${i}.bin`,
        contentBase64: chunkB64,
        sizeBytes: chunk.length,
      })),
    });

    const okRes = await app.inject({
      method: 'POST',
      url: '/api/skills/npx/commit',
      payload: {
        command: 'npx modern-web-guidance@latest install',
        defaultTriggerMode: 'auto',
        selectedSkills: [largeValidCandidate],
      },
    });
    expect(okRes.statusCode).toBe(201);

    // Mismatched sizeBytes rejected with 400
    const badSizeRes = await app.inject({
      method: 'POST',
      url: '/api/skills/npx/commit',
      payload: {
        command: 'npx modern-web-guidance@latest install',
        selectedSkills: [
          makeCandidate({
            name: 'Bad Size Skill',
            companionFiles: [
              {
                relativePath: 'a.txt',
                contentBase64: Buffer.from('abc', 'utf8').toString('base64'),
                sizeBytes: 999,
              },
            ],
          }),
        ],
      },
    });
    expect(badSizeRes.statusCode).toBe(400);

    // Total companion size > 2 MB rejected with 400
    const bigChunk = Buffer.alloc(500 * 1024, 0x62);
    const bigChunkB64 = bigChunk.toString('base64');
    const overTotalRes = await app.inject({
      method: 'POST',
      url: '/api/skills/npx/commit',
      payload: {
        command: 'npx modern-web-guidance@latest install',
        selectedSkills: [
          makeCandidate({
            name: 'Over Total Skill',
            companionFiles: Array.from({ length: 5 }, (_, i) => ({
              relativePath: `references/big-${i}.bin`,
              contentBase64: bigChunkB64,
              sizeBytes: bigChunk.length,
            })),
          }),
        ],
      },
    });
    expect(overTotalRes.statusCode).toBe(400);

    // Dangerous flags & single-quoted metacharacters rejected with 400 on preview
    for (const cmd of [
      'npx --call "echo pwn"',
      'npx --node-options=--require=./x.js foo',
      "npx foo '; rm -rf /'",
    ]) {
      const badPreview = await app.inject({
        method: 'POST',
        url: '/api/skills/npx/preview',
        payload: { command: cmd },
      });
      expect(badPreview.statusCode, `expected 400 for: ${cmd}`).toBe(400);
    }

    await app.close();
  });

  it('removes old asset directory and syncs new one when PATCH /api/skills/custom/:id renames a skill with companionFiles', async () => {
    const app = Fastify();
    const customSkillStore = new InMemoryCustomSkillStore();
    const skillPackageStore = new InMemorySkillPackageStore();
    const syncedEvents: Array<{ packages: SkillAssetSyncPackage[]; removeSlugs?: string[] }> = [];

    registerSkillRoutes(app, {
      customSkillStore,
      skillPackageStore,
      runnerDispatcher: {
        hasOnlineRunner: () => true,
        hasPooledNpxRunner: () => true,
        syncSkillAssets: (params: {
          packages: SkillAssetSyncPackage[];
          removeSlugs?: string[];
        }) => {
          syncedEvents.push(params);
          return 1;
        },
      } as never,
    });

    const commitRes = await app.inject({
      method: 'POST',
      url: '/api/skills/npx/commit',
      payload: {
        command: 'npx modern-web-guidance@latest install',
        selectedSkills: [makeCandidate({ name: 'Original Name' })],
      },
    });
    expect(commitRes.statusCode).toBe(201);
    const skill = commitRes.json().skills[0];
    const oldKey = buildSkillAssetDirKey(skill);
    syncedEvents.length = 0;

    // Description-only patch should NOT emit a rename asset sync
    const descRes = await app.inject({
      method: 'PATCH',
      url: `/api/skills/custom/${skill.id}`,
      payload: { description: 'Updated description only' },
    });
    expect(descRes.statusCode).toBe(200);
    expect(syncedEvents).toHaveLength(0);

    // Rename patch MUST delete old key and sync new key
    const renameRes = await app.inject({
      method: 'PATCH',
      url: `/api/skills/custom/${skill.id}`,
      payload: { name: 'Renamed Skill' },
    });
    expect(renameRes.statusCode).toBe(200);
    const renamed = renameRes.json().skill;
    const newKey = buildSkillAssetDirKey(renamed);
    expect(newKey).not.toBe(oldKey);
    expect(syncedEvents).toHaveLength(1);
    expect(syncedEvents[0]!.removeSlugs).toEqual([oldKey]);
    expect(syncedEvents[0]!.packages[0]!.slug).toBe(newKey);

    await app.close();
  });
});
