import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_WATCHED_ARTIFACTS,
  detectChangedArtifacts,
  snapshotArtifacts,
} from './artifacts.js';

describe('Artifact watcher screenshot directory support', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('snapshots and detects new or updated screenshots as data URLs while ignoring non-images', async () => {
    const worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'am-art-'));
    tempDirs.push(worktree);

    const screenshotsDir = path.join(worktree, '.agentmesh', 'screenshots');
    await fs.mkdir(screenshotsDir, { recursive: true });
    await fs.writeFile(path.join(screenshotsDir, 'existing.png'), Buffer.from('png-v1'));
    await fs.writeFile(path.join(screenshotsDir, 'notes.txt'), 'ignore me', 'utf8');

    const before = await snapshotArtifacts(worktree, DEFAULT_WATCHED_ARTIFACTS);
    expect(before.has('.agentmesh/screenshots/existing.png')).toBe(true);
    expect(before.has('.agentmesh/screenshots/notes.txt')).toBe(false);

    // No changes yet -> empty
    const none = await detectChangedArtifacts(worktree, before, DEFAULT_WATCHED_ARTIFACTS);
    expect(none).toEqual([]);

    // Add new webp + modify existing png
    await fs.writeFile(path.join(screenshotsDir, 'existing.png'), Buffer.from('png-v2'));
    await fs.writeFile(path.join(screenshotsDir, 'after-click.webp'), Buffer.from('webp-v1'));

    const changed = await detectChangedArtifacts(worktree, before, DEFAULT_WATCHED_ARTIFACTS);
    expect(changed).toHaveLength(2);
    expect(changed.find((c) => c.title === 'screenshots/existing.png')).toMatchObject({
      kind: 'screenshot',
      content: `data:image/png;base64,${Buffer.from('png-v2').toString('base64')}`,
    });
    expect(changed.find((c) => c.title === 'screenshots/after-click.webp')).toMatchObject({
      kind: 'screenshot',
      content: `data:image/webp;base64,${Buffer.from('webp-v1').toString('base64')}`,
    });
  });
});
