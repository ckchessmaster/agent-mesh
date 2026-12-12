import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_BENCHMARK_ARTIFACT_BYTES,
  wrapSvgInHtmlShell,
  type BenchmarkCaptureConfig,
  type BenchmarkConsoleEntry,
  type RunnerBenchmarkScreenshotPayload,
} from '@agentmesh/shared';
import { execInProcessGroup } from '../process/kill-tree.js';

export interface VisualCaptureInput {
  htmlContent?: string;
  worktreePath?: string;
  artifactFilePath?: string;
  probe?: BenchmarkCaptureConfig;
  timeoutMs?: number;
}

export interface VisualCaptureOutput {
  ok: boolean;
  extractedHtml?: string;
  extractedFilePath?: string;
  screenshots: RunnerBenchmarkScreenshotPayload[];
  consoleLogs: BenchmarkConsoleEntry[];
  runtimeErrorCount: number;
  nonEmptyRender: boolean | null;
  animationDeltaPct: number | null;
  durationMs: number;
  error?: string | null;
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', '.turbo', '.vite', 'coverage']);

function resolvePlaywrightModulePath(): string | null {
  if (process.env.AGENTMESH_DISABLE_VISUAL_CAPTURE === '1') {
    return null;
  }

  const configuredDir = process.env.AGENTMESH_PLAYWRIGHT_DIR || '/opt/playwright';
  const candidatePaths = [
    path.join(configuredDir, 'node_modules', 'playwright-core', 'index.mjs'),
    path.join(configuredDir, 'node_modules', 'playwright-core', 'index.js'),
  ];
  for (const p of candidatePaths) {
    if (fsSync.existsSync(p)) {
      return p;
    }
  }

  try {
    const req = createRequire(import.meta.url);
    return req.resolve('playwright-core');
  } catch {
    return null;
  }
}

function hasChromiumExecutable(): boolean {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (explicit) {
    return fsSync.existsSync(explicit);
  }

  const configuredDir = process.env.AGENTMESH_PLAYWRIGHT_DIR || '/opt/playwright';
  const browserDirs = [
    process.env.PLAYWRIGHT_BROWSERS_PATH,
    path.join(configuredDir, 'browsers'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ].filter((d): d is string => Boolean(d));

  for (const dir of browserDirs) {
    try {
      const entries = fsSync.readdirSync(dir);
      if (entries.some((entry) => entry.startsWith('chromium'))) {
        return true;
      }
    } catch {
      // ignore missing browser dir
    }
  }

  return false;
}

/**
 * Checks whether `playwright-core` and a Chromium browser binary are installed
 * on this runner host without spawning a browser process.
 */
export function detectVisualCaptureAvailable(): boolean {
  const pwModule = resolvePlaywrightModulePath();
  if (!pwModule) return false;
  return hasChromiumExecutable();
}

function isRenderableExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.html' || ext === '.htm' || ext === '.svg';
}

function clampUtf8(content: string): string {
  const buf = Buffer.from(content, 'utf8');
  if (buf.byteLength <= MAX_BENCHMARK_ARTIFACT_BYTES) {
    return content;
  }
  return buf.subarray(0, MAX_BENCHMARK_ARTIFACT_BYTES).toString('utf8');
}

/**
 * Resolves a `<link href>` / `<script src>` reference against the directory of
 * the HTML file being read. Returns `null` for external URLs (`http:`,
 * `https:`, protocol-relative `//`, `data:`, other schemes), empty refs, or
 * paths that would escape `worktreeRoot` (e.g. `../secret.js`).
 */
function resolveLocalAssetPath(
  worktreeRoot: string,
  htmlDir: string,
  ref: string,
): string | null {
  const trimmed = ref.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('//')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return null;
  const clean = (trimmed.split(/[?#]/, 1)[0] ?? '').trim();
  if (!clean) return null;
  const candidate = clean.startsWith('/')
    ? path.resolve(worktreeRoot, `.${clean}`)
    : path.resolve(htmlDir, clean);
  if (candidate !== worktreeRoot && !candidate.startsWith(`${worktreeRoot}${path.sep}`)) {
    return null;
  }
  return candidate;
}

async function readInlineAsset(assetPath: string): Promise<string | null> {
  try {
    const stat = await fs.stat(assetPath);
    if (!stat.isFile() || stat.size > MAX_BENCHMARK_ARTIFACT_BYTES) return null;
    return await fs.readFile(assetPath, 'utf8');
  } catch {
    return null;
  }
}

function escapeInlineCloseTag(content: string, tag: 'script' | 'style'): string {
  // Prevent an inlined `</script>` / `</style>` sequence from terminating the
  // host tag early once the asset content is embedded.
  return content.replace(new RegExp(`</(${tag})`, 'gi'), `<\\/$1`);
}

type AssetSplice =
  | { kind: 'stylesheet'; start: number; end: number; assetPath: string }
  | { kind: 'script'; start: number; end: number; assetPath: string; isModule: boolean };

function renderInlinedSplice(splice: AssetSplice, content: string): string {
  if (splice.kind === 'script') {
    const safe = escapeInlineCloseTag(content, 'script');
    return splice.isModule
      ? `<script type="module">${safe}</script>`
      : `<script>${safe}</script>`;
  }
  return `<style>${escapeInlineCloseTag(content, 'style')}</style>`;
}

/**
 * Inlines relative local `<link rel="stylesheet" href="...">` assets as
 * `<style>` blocks and relative local `<script src="...">` assets as inline
 * `<script>` blocks (preserving `type="module"`), so a multi-file workspace
 * (index.html + app.js/styles.css) renders as a single self-contained HTML
 * string. External URLs are left untouched and traversal outside
 * `worktreeRoot` is rejected.
 */
async function inlineLocalAssets(
  worktreeRoot: string,
  absFilePath: string,
  html: string,
): Promise<string> {
  const htmlDir = path.dirname(absFilePath);
  const splices: AssetSplice[] = [];

  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? '').toLowerCase();
    if (!rel.split(/\s+/).includes('stylesheet')) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const assetPath = resolveLocalAssetPath(
      worktreeRoot,
      htmlDir,
      hrefMatch?.[1] ?? hrefMatch?.[2] ?? '',
    );
    if (!assetPath) continue;
    splices.push({
      kind: 'stylesheet',
      start: match.index,
      end: match.index + tag.length,
      assetPath,
    });
  }

  for (const match of html.matchAll(
    /<script\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>\s*<\/script>/gi,
  )) {
    const tag = match[0];
    const assetPath = resolveLocalAssetPath(worktreeRoot, htmlDir, match[1] ?? match[2] ?? '');
    if (!assetPath) continue;
    const typeMatch = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const isModule = (typeMatch?.[1] ?? typeMatch?.[2] ?? '').trim().toLowerCase() === 'module';
    splices.push({
      kind: 'script',
      start: match.index,
      end: match.index + tag.length,
      assetPath,
      isModule,
    });
  }

  if (splices.length === 0) return html;

  const assetContents = await Promise.all(splices.map((s) => readInlineAsset(s.assetPath)));
  let out = html;
  const applied = splices
    .map((splice, i) => ({ splice, content: assetContents[i] }))
    .filter(
      (entry): entry is { splice: AssetSplice; content: string } => entry.content !== null,
    )
    .sort((a, b) => b.splice.start - a.splice.start);

  for (const { splice, content } of applied) {
    out = out.slice(0, splice.start) + renderInlinedSplice(splice, content) + out.slice(splice.end);
  }
  return out;
}

async function readRenderableFile(
  worktreeRoot: string,
  absFilePath: string,
): Promise<{ filePath: string; htmlContent: string } | null> {
  try {
    const stat = await fs.stat(absFilePath);
    if (!stat.isFile()) return null;
    const raw = await fs.readFile(absFilePath, 'utf8');
    if (!raw.trim()) return null;
    const relPath = path.relative(worktreeRoot, absFilePath).replace(/\\/g, '/');
    const htmlContent =
      path.extname(absFilePath).toLowerCase() === '.svg'
        ? wrapSvgInHtmlShell(raw)
        : await inlineLocalAssets(worktreeRoot, absFilePath, raw);
    return {
      filePath: relPath,
      htmlContent: clampUtf8(htmlContent),
    };
  } catch {
    return null;
  }
}

async function findMostRecentRenderableFile(
  rootDir: string,
  currentDir: string,
  depth: number,
  best: { path: string; mtimeMs: number } | null,
): Promise<{ path: string; mtimeMs: number } | null> {
  if (depth > 3) return best;
  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(currentDir, { withFileTypes: true });
  } catch {
    return best;
  }

  let latest = best;
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      latest = await findMostRecentRenderableFile(rootDir, full, depth + 1, latest);
    } else if (entry.isFile() && isRenderableExtension(entry.name)) {
      try {
        const stat = await fs.stat(full);
        if (!latest || stat.mtimeMs > latest.mtimeMs) {
          latest = { path: full, mtimeMs: stat.mtimeMs };
        }
      } catch {
        // ignore
      }
    }
  }
  return latest;
}

/**
 * Resolves a single-file HTML/SVG artifact from an agentic worktree, checking
 * an explicit preferred path, common entrypoints (`index.html`, `dist/index.html`),
 * and finally the most recently modified `.html`/`.svg` file.
 */
export async function findWorktreeHtmlArtifact(
  worktreePath: string,
  preferredPath?: string,
): Promise<{ filePath: string; htmlContent: string } | null> {
  const root = path.resolve(worktreePath);
  try {
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) return null;
  } catch {
    return null;
  }

  if (preferredPath) {
    const resolved = path.resolve(root, preferredPath);
    if (
      (resolved === root || resolved.startsWith(`${root}${path.sep}`)) &&
      isRenderableExtension(resolved)
    ) {
      const explicit = await readRenderableFile(root, resolved);
      if (explicit) return explicit;
    }
  }

  const commonCandidates = [
    'index.html',
    'dist/index.html',
    'build/index.html',
    'public/index.html',
    'out/index.html',
  ];
  for (const rel of commonCandidates) {
    const found = await readRenderableFile(root, path.join(root, rel));
    if (found) return found;
  }

  const latest = await findMostRecentRenderableFile(root, root, 0, null);
  if (latest) {
    return readRenderableFile(root, latest.path);
  }
  return null;
}

function buildCaptureWorkerScript(): string {
  return `
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

function decodePngSamples(buf) {
  try {
    if (buf.length < 33) return null;
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idatChunks = [];
    while (offset + 8 <= buf.length) {
      const length = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      if (dataEnd > buf.length) break;
      if (type === 'IHDR' && length >= 13) {
        width = buf.readUInt32BE(dataStart);
        height = buf.readUInt32BE(dataStart + 4);
        bitDepth = buf[dataStart + 8];
        colorType = buf[dataStart + 9];
      } else if (type === 'IDAT') {
        idatChunks.push(buf.subarray(dataStart, dataEnd));
      } else if (type === 'IEND') {
        break;
      }
      offset = dataEnd + 4;
    }
    if (!width || !height || bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || idatChunks.length === 0) {
      return null;
    }
    const bpp = colorType === 6 ? 4 : 3;
    const raw = zlib.inflateSync(Buffer.concat(idatChunks));
    const stride = width * bpp + 1;
    if (raw.length < stride * height) return null;

    const recon = Buffer.allocUnsafe(height * width * bpp);
    const paeth = (a, b, c) => {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      if (pa <= pb && pa <= pc) return a;
      if (pb <= pc) return b;
      return c;
    };

    for (let y = 0; y < height; y++) {
      const filter = raw[y * stride];
      const srcRow = y * stride + 1;
      const dstRow = y * width * bpp;
      for (let x = 0; x < width * bpp; x++) {
        const val = raw[srcRow + x];
        const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
        const b = y > 0 ? recon[dstRow - width * bpp + x] : 0;
        const c = (x >= bpp && y > 0) ? recon[dstRow - width * bpp + x - bpp] : 0;
        let out = val;
        if (filter === 1) out = (val + a) & 0xff;
        else if (filter === 2) out = (val + b) & 0xff;
        else if (filter === 3) out = (val + ((a + b) >> 1)) & 0xff;
        else if (filter === 4) out = (val + paeth(a, b, c)) & 0xff;
        recon[dstRow + x] = out;
      }
    }

    const stepX = Math.max(1, Math.floor(width / 48));
    const stepY = Math.max(1, Math.floor(height / 32));
    const samples = [];
    for (let y = 0; y < height; y += stepY) {
      for (let x = 0; x < width; x += stepX) {
        const idx = (y * width + x) * bpp;
        samples.push((recon[idx] << 16) | (recon[idx + 1] << 8) | recon[idx + 2]);
      }
    }
    return { width, height, samples };
  } catch {
    return null;
  }
}

function isNonEmptySamples(samples) {
  if (!samples || samples.length < 2) return null;
  const first = samples[0];
  let diffCount = 0;
  for (let i = 1; i < samples.length; i++) {
    if (samples[i] !== first) {
      diffCount += 1;
      if (diffCount >= 8) return true;
    }
  }
  return false;
}

function diffSamplesPct(prev, next) {
  if (!prev || !next || prev.length === 0 || prev.length !== next.length) return undefined;
  let changed = 0;
  for (let i = 0; i < prev.length; i++) {
    if (prev[i] !== next[i]) changed += 1;
  }
  return Number(((changed / prev.length) * 100).toFixed(2));
}

async function main() {
  const [configPath, resultPath] = process.argv.slice(2);
  const cfg = JSON.parse(await fs.readFile(configPath, 'utf8'));
  const htmlBytes = await fs.readFile(cfg.htmlPath);
  const worktreeRoot = cfg.worktreePath ? path.resolve(cfg.worktreePath) : null;

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const rel = decodeURIComponent(reqUrl.pathname).replace(/^\\/+/, '');
    if (!rel || rel === 'index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlBytes);
      return;
    }
    if (worktreeRoot) {
      const target = path.resolve(worktreeRoot, rel);
      if (target.startsWith(worktreeRoot + path.sep)) {
        try {
          const data = await fs.readFile(target);
          const mime = MIME_MAP[path.extname(target).toLowerCase()] || 'application/octet-stream';
          res.writeHead(200, { 'content-type': mime });
          res.end(data);
          return;
        } catch {
          // fall through to 404
        }
      }
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = \`http://127.0.0.1:\${addr.port}/\`;

  const pwMod = await import(pathToFileURL(cfg.pwModulePath).href);
  const chromium = pwMod.chromium ?? pwMod.default?.chromium;
  if (!chromium) {
    throw new Error('playwright-core did not export chromium');
  }

  let browser;
  const consoleLogs = [];
  let runtimeErrorCount = 0;
  const screenshots = [];
  const startedAt = Date.now();
  const pushLog = (level, text) => {
    if (consoleLogs.length < 50) {
      consoleLogs.push({ level, text: String(text).slice(0, 1000), timestampMs: Math.max(0, Date.now() - startedAt) });
    }
  };

  try {
    const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined;
    browser = await chromium.launch({
      headless: true,
      ...(executablePath ? { executablePath } : {}),
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--use-gl=angle',
        '--use-angle=swiftshader',
        '--enable-webgl',
        '--ignore-gpu-blocklist',
      ],
    });

    const probe = cfg.probe || {};
    const viewportWidth = probe.viewportWidth || 1280;
    const viewportHeight = probe.viewportHeight || 800;
    const context = await browser.newContext({
      viewport: { width: viewportWidth, height: viewportHeight },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    page.on('console', (msg) => {
      const type = msg.type();
      if (type === 'error') {
        runtimeErrorCount += 1;
        pushLog('error', msg.text());
      } else if (type === 'warning') {
        pushLog('warn', msg.text());
      }
    });
    page.on('pageerror', (err) => {
      runtimeErrorCount += 1;
      pushLog('pageerror', err?.message || String(err));
    });
    page.on('requestfailed', (req) => {
      pushLog('requestfailed', \`\${req.method()} \${req.url()} - \${req.failure()?.errorText || 'failed'}\`);
    });

    await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForTimeout(probe.waitAfterLoadMs ?? 500);

    const steps = Array.isArray(probe.steps) && probe.steps.length > 0
      ? probe.steps
      : [
          { action: 'wait', label: 'initial', durationMs: 200, screenshot: true },
          { action: 'wait', label: 'after', durationMs: 1000, screenshot: true },
        ];

    let prevSamples = null;
    let nonEmptyRender = null;
    const frameDeltas = [];

    for (const step of steps) {
      if (step.action === 'click_text' && step.text) {
        const loc = page.getByText(step.text, { exact: false }).first();
        await loc.click({ timeout: 2000 }).catch(() => {});
      } else if (step.action === 'click_selector' && step.selector) {
        await page.locator(step.selector).first().click({ timeout: 2000 }).catch(() => {});
      } else if (step.action === 'drag_center') {
        const cx = Math.round(viewportWidth / 2);
        const cy = Math.round(viewportHeight / 2);
        const dx = step.dx ?? 160;
        const dy = step.dy ?? -80;
        await page.mouse.move(cx, cy);
        await page.mouse.down();
        await page.mouse.move(cx + dx, cy + dy, { steps: 10 });
        await page.mouse.up();
      } else if (step.action === 'press_key' && step.key) {
        await page.keyboard.press(step.key).catch(() => {});
      }

      if (step.durationMs && step.durationMs > 0) {
        await page.waitForTimeout(step.durationMs);
      }

      if (step.screenshot !== false && screenshots.length < 4) {
        const png = await page.screenshot({ type: 'png' });
        const decoded = decodePngSamples(png);
        const samples = decoded?.samples ?? null;
        if (samples) {
          const nonEmpty = isNonEmptySamples(samples);
          if (nonEmpty === true) nonEmptyRender = true;
          else if (nonEmptyRender === null && nonEmpty === false) nonEmptyRender = false;
        }
        const diffFromPrevPct = diffSamplesPct(prevSamples, samples);
        if (diffFromPrevPct !== undefined) {
          frameDeltas.push(diffFromPrevPct);
        }
        prevSamples = samples;
        screenshots.push({
          label: step.label || \`frame-\${screenshots.length + 1}\`,
          pngBase64: png.toString('base64'),
          width: decoded?.width ?? viewportWidth,
          height: decoded?.height ?? viewportHeight,
          ...(diffFromPrevPct !== undefined ? { diffFromPrevPct } : {}),
        });
      }
    }

    const animationDeltaPct = frameDeltas.length > 0
      ? Number(Math.max(...frameDeltas).toFixed(2))
      : null;

    await fs.writeFile(resultPath, JSON.stringify({
      ok: true,
      screenshots,
      consoleLogs,
      runtimeErrorCount,
      nonEmptyRender,
      animationDeltaPct,
    }));
  } finally {
    if (browser) {
      await browser.close().catch(() => {});
    }
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch(async (err) => {
  const resultPath = process.argv[3];
  if (resultPath) {
    await fs.writeFile(resultPath, JSON.stringify({
      ok: false,
      screenshots: [],
      consoleLogs: [],
      runtimeErrorCount: 0,
      nonEmptyRender: null,
      animationDeltaPct: null,
      error: err?.message || String(err),
    })).catch(() => {});
  }
  process.exit(1);
});
`;
}

export async function runVisualCapture(input: VisualCaptureInput): Promise<VisualCaptureOutput> {
  const startedAt = Date.now();
  let htmlContent = input.htmlContent;
  let extractedFilePath = input.artifactFilePath;

  if (!htmlContent && input.worktreePath) {
    const found = await findWorktreeHtmlArtifact(input.worktreePath, input.artifactFilePath);
    if (found) {
      htmlContent = found.htmlContent;
      extractedFilePath = found.filePath;
    }
  }

  if (!htmlContent) {
    return {
      ok: false,
      screenshots: [],
      consoleLogs: [],
      runtimeErrorCount: 0,
      nonEmptyRender: null,
      animationDeltaPct: null,
      durationMs: Math.max(1, Date.now() - startedAt),
      error: 'No renderable HTML or SVG artifact found',
    };
  }

  const pwModulePath = resolvePlaywrightModulePath();
  if (!pwModulePath || !hasChromiumExecutable()) {
    return {
      ok: false,
      extractedHtml: htmlContent,
      ...(extractedFilePath ? { extractedFilePath } : {}),
      screenshots: [],
      consoleLogs: [],
      runtimeErrorCount: 0,
      nonEmptyRender: null,
      animationDeltaPct: null,
      durationMs: Math.max(1, Date.now() - startedAt),
      error: 'Playwright/Chromium visual capture is not available on this runner',
    };
  }

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-bench-capture-'));
  const htmlPath = path.join(tempDir, 'index.html');
  const configPath = path.join(tempDir, 'config.json');
  const resultPath = path.join(tempDir, 'result.json');
  const workerPath = path.join(tempDir, 'capture-worker.mjs');

  try {
    await Promise.all([
      fs.writeFile(htmlPath, htmlContent, 'utf8'),
      fs.writeFile(
        configPath,
        JSON.stringify({
          htmlPath,
          worktreePath: input.worktreePath,
          pwModulePath,
          probe: input.probe,
        }),
        'utf8',
      ),
      fs.writeFile(workerPath, buildCaptureWorkerScript(), 'utf8'),
    ]);

    const timeoutMs = input.timeoutMs ?? 30_000;
    const execRes = await execInProcessGroup('node', [workerPath, configPath, resultPath], {
      cwd: tempDir,
      timeoutMs,
      maxOutputBytes: 64 * 1024,
    });

    try {
      const rawResult = await fs.readFile(resultPath, 'utf8');
      const parsed = JSON.parse(rawResult) as Omit<
        VisualCaptureOutput,
        'extractedHtml' | 'extractedFilePath' | 'durationMs'
      >;
      return {
        ...parsed,
        extractedHtml: htmlContent,
        ...(extractedFilePath ? { extractedFilePath } : {}),
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    } catch {
      return {
        ok: false,
        extractedHtml: htmlContent,
        ...(extractedFilePath ? { extractedFilePath } : {}),
        screenshots: [],
        consoleLogs: [],
        runtimeErrorCount: 0,
        nonEmptyRender: null,
        animationDeltaPct: null,
        durationMs: Math.max(1, Date.now() - startedAt),
        error: execRes.timedOut
          ? `Visual capture timed out after ${timeoutMs}ms`
          : execRes.stderr.trim() || `Visual capture worker failed (exit ${execRes.exitCode})`,
      };
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
