import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'vitest';
import {
  detectVisualCaptureAvailable,
  findWorktreeHtmlArtifact,
  runVisualCapture,
} from './visual-capture.js';

describe('Runner benchmark visual capture', () => {
  it('resolves HTML and SVG artifacts from worktrees and guards against path traversal', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-vis-test-'));
    try {
      assert.equal(await findWorktreeHtmlArtifact(tmpDir), null);

      await fs.mkdir(path.join(tmpDir, 'dist'), { recursive: true });
      await fs.writeFile(path.join(tmpDir, 'dist', 'index.html'), '<html><body>dist</body></html>');
      const distFound = await findWorktreeHtmlArtifact(tmpDir);
      assert.equal(distFound?.filePath, 'dist/index.html');
      assert.ok(distFound?.htmlContent.includes('dist'));

      await fs.writeFile(path.join(tmpDir, 'index.html'), '<html><body>root</body></html>');
      const rootFound = await findWorktreeHtmlArtifact(tmpDir);
      assert.equal(rootFound?.filePath, 'index.html');

      await fs.writeFile(path.join(tmpDir, 'art.svg'), '<svg><rect width="10" height="10"/></svg>');
      const svgPreferred = await findWorktreeHtmlArtifact(tmpDir, 'art.svg');
      assert.equal(svgPreferred?.filePath, 'art.svg');
      assert.ok(svgPreferred?.htmlContent.includes('<!DOCTYPE html>'));
      assert.ok(svgPreferred?.htmlContent.includes('<rect'));

      // Traversal outside worktree must be ignored and fall back cleanly
      const traversal = await findWorktreeHtmlArtifact(tmpDir, '../../etc/passwd');
      assert.equal(traversal?.filePath, 'index.html');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('degrades gracefully when Playwright visual capture is disabled or absent', async () => {
    const prev = process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE;
    process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE = '1';
    try {
      assert.equal(detectVisualCaptureAvailable(), false);
      const res = await runVisualCapture({
        htmlContent: '<html><body><canvas></canvas></body></html>',
      });
      assert.equal(res.ok, false);
      assert.equal(res.screenshots.length, 0);
      assert.ok(res.extractedHtml?.includes('<canvas>'));
      assert.ok(res.error?.includes('not available'));
    } finally {
      if (prev === undefined) delete process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE;
      else process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE = prev;
    }
  });
});
