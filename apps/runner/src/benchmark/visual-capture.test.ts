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

  it('inlines relative local JS/CSS assets, preserves CDN refs, and blocks traversal', async () => {
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-inline-test-'));
    const tmpDir = path.join(rootDir, 'worktree');
    try {
      await fs.mkdir(tmpDir, { recursive: true });
      await fs.writeFile(path.join(rootDir, 'evil.js'), 'const EVIL_PWNED = 1;');
      await fs.writeFile(path.join(tmpDir, 'app.js'), 'console.log("local-app");');
      await fs.writeFile(path.join(tmpDir, 'mod.js'), 'export const ok = true;');
      await fs.writeFile(path.join(tmpDir, 'styles.css'), 'body { color: red; }');
      await fs.writeFile(path.join(tmpDir, 'rootrel.css'), 'html { background: black; }');
      await fs.writeFile(path.join(tmpDir, 'tricky.js'), 'document.write("</script><b>pwned</b>");');
      await fs.writeFile(
        path.join(tmpDir, 'index.html'),
        [
          '<!DOCTYPE html><html><head>',
          '<link rel="stylesheet" href="styles.css">',
          "<link rel='stylesheet' href='/rootrel.css'>",
          '<link rel="stylesheet" href="https://cdn.example.com/lib.css">',
          '</head><body>',
          '<script src="app.js"></script>',
          '<script type="module" src="./mod.js"></script>',
          '<script src="https://cdn.example.com/three.module.js" type="module"></script>',
          '<script src="../../evil.js"></script>',
          '<script src="tricky.js"></script>',
          '</body></html>',
        ].join('\n'),
      );

      const found = await findWorktreeHtmlArtifact(tmpDir);
      assert.ok(found);
      assert.equal(found.filePath, 'index.html');

      // Local stylesheet (double- and single-quoted, plus root-relative) is inlined
      assert.ok(found.htmlContent.includes('<style>body { color: red; }</style>'));
      assert.ok(found.htmlContent.includes('<style>html { background: black; }</style>'));
      // Local scripts are inlined; type="module" is preserved
      assert.ok(found.htmlContent.includes('<script>console.log("local-app");</script>'));
      assert.ok(found.htmlContent.includes('<script type="module">export const ok = true;</script>'));
      // A `</script>` sequence inside an inlined asset is escaped, not emitted
      // raw (the surrounding JS string content itself is preserved as-is).
      assert.ok(found.htmlContent.includes('<\\/script>'));
      assert.ok(!found.htmlContent.includes('write("</script>'));

      // External CDN references are preserved untouched
      assert.ok(found.htmlContent.includes('href="https://cdn.example.com/lib.css"'));
      assert.ok(found.htmlContent.includes('src="https://cdn.example.com/three.module.js"'));

      // Traversal outside the worktree is never inlined
      assert.ok(found.htmlContent.includes('src="../../evil.js"'));
      assert.ok(!found.htmlContent.includes('EVIL_PWNED'));
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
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
