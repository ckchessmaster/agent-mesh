import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { HarvestedSkillCandidate, SkillAssetSyncPackage } from '@agentmesh/shared';
import { InMemoryCustomSkillStore } from '../skills/custom-skill-store.js';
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
    expect(syncedEvents.at(-1)?.removeSlugs).toEqual(['modern-web-guidance']);
    expect(await customSkillStore.list({ packageId: pkgId })).toHaveLength(0);

    await app.close();
  });
});
