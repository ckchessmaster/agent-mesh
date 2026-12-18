import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isSafeRelativeSkillPath,
  MAX_SKILL_COMPANION_FILE_BYTES,
  MAX_SKILL_COMPANION_TOTAL_BYTES,
  parseSkillFrontmatter,
  slugifySkillName,
  type CompanionFile,
  type HarvestedSkillCandidate,
  type SkillAssetSyncPackage,
} from '@agentmesh/shared';
import { execInProcessGroup, resolveWindowsNpmCmdShim } from '../process/kill-tree.js';
import { findExecutableInPath } from '../process/path-resolver.js';

export const DEFAULT_NPX_INSTALL_TIMEOUT_MS = 120_000;
export const DEFAULT_NPX_STAGING_TTL_MS = 15 * 60_000;
const MAX_HARVEST_DEPTH = 10;
const MAX_CONTENT_CHARS = 64_000;
const MAX_DESCRIPTION_CHARS = 500;
const MAX_NAME_CHARS = 120;
const MAX_OUTPUT_BYTES = 128 * 1024;

const SKIP_DIRS = new Set(['node_modules', '.git', '.npm-cache', '.cache']);

export interface NpxStagingWorkspace {
  stagingId: string;
  stagingDir: string;
  workspaceDir: string;
  homeDir: string;
  npmCacheDir: string;
  createdAt: number;
  cleanup: () => Promise<void>;
}

export interface RunNpxSkillInstallOptions {
  args: readonly string[];
  stateRoot?: string;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  npxPathOverride?: string;
  findExecutableImpl?: typeof findExecutableInPath;
}

export interface RunNpxSkillInstallResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  skills: HarvestedSkillCandidate[];
  error?: string | null;
}

function extractFirstParagraph(markdown: string): string {
  const lines = markdown
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  return (lines[0] ?? '').slice(0, MAX_DESCRIPTION_CHARS);
}

function toPosixRelative(rootDir: string, fullPath: string): string {
  return path.relative(rootDir, fullPath).split(path.sep).join('/');
}

function pathPreferenceRank(relPath: string): number {
  const lower = relPath.toLowerCase();
  if (lower.includes('.agents/skills/')) return 0;
  if (lower.includes('.claude/skills/')) return 1;
  if (lower.includes('.copilot/skills/')) return 2;
  if (lower.includes('.codex/skills/')) return 3;
  if (lower.includes('.gemini/skills/')) return 4;
  return 5;
}

export function buildNpxSkillEnv(options: {
  homeDir: string;
  npmCacheDir: string;
  baseEnv?: NodeJS.ProcessEnv;
  interactive?: boolean;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };
  env.HOME = options.homeDir;
  if (process.platform === 'win32') {
    env.USERPROFILE = options.homeDir;
  }
  env.XDG_CONFIG_HOME = path.join(options.homeDir, '.config');
  env.XDG_DATA_HOME = path.join(options.homeDir, '.local', 'share');
  env.npm_config_cache = options.npmCacheDir;
  if (!options.interactive) {
    env.CI = 'true';
    env.NPM_CONFIG_YES = 'true';
    env.NO_COLOR = '1';
    env.FORCE_COLOR = '0';
  }
  return env;
}

export async function createNpxStagingWorkspace(options: {
  stagingId?: string;
  stateRoot?: string;
} = {}): Promise<NpxStagingWorkspace> {
  const stagingId = options.stagingId?.trim() || randomUUID();
  const stagingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentmesh-npx-skill-'));
  const workspaceDir = path.join(stagingDir, 'workspace');
  const homeDir = path.join(stagingDir, 'home');
  const npmCacheDir = options.stateRoot
    ? path.join(options.stateRoot, '.npm-cache')
    : path.join(stagingDir, 'npm-cache');

  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(path.join(homeDir, '.config'), { recursive: true });
  await fs.mkdir(path.join(homeDir, '.local', 'share'), { recursive: true });
  await fs.mkdir(npmCacheDir, { recursive: true });

  // Provide a minimal package.json so project-scoped installers recognize a project root
  await fs.writeFile(
    path.join(workspaceDir, 'package.json'),
    JSON.stringify({ name: 'agentmesh-skill-staging', private: true }, null, 2),
    'utf8',
  );

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  };

  return {
    stagingId,
    stagingDir,
    workspaceDir,
    homeDir,
    npmCacheDir,
    createdAt: Date.now(),
    cleanup,
  };
}

async function collectCompanionFiles(skillDir: string, skillMdPath: string): Promise<CompanionFile[]> {
  const files: CompanionFile[] = [];
  let totalBytes = 0;

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 6) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (path.resolve(fullPath) === path.resolve(skillMdPath)) continue;
        const rel = toPosixRelative(skillDir, fullPath);
        if (!isSafeRelativeSkillPath(rel)) continue;
        let stat;
        try {
          stat = await fs.stat(fullPath);
        } catch {
          continue;
        }
        if (stat.size === 0 || stat.size > MAX_SKILL_COMPANION_FILE_BYTES) continue;
        if (totalBytes + stat.size > MAX_SKILL_COMPANION_TOTAL_BYTES) continue;

        try {
          const buf = await fs.readFile(fullPath);
          if (totalBytes + buf.length > MAX_SKILL_COMPANION_TOTAL_BYTES) continue;
          totalBytes += buf.length;
          files.push({
            relativePath: rel,
            contentBase64: buf.toString('base64'),
            sizeBytes: buf.length,
          });
        } catch {
          continue;
        }
      }
    }
  };

  await walk(skillDir, 0);
  return files;
}

async function findSkillMdFiles(rootDir: string): Promise<string[]> {
  const found: string[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_HARVEST_DEPTH) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await walk(fullPath, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase() === 'skill.md') {
        found.push(fullPath);
      }
    }
  };

  await walk(rootDir, 0);
  return found;
}

/**
 * Recursively discovers and parses generated `SKILL.md` files (plus companion
 * assets) inside an isolated `npx` staging directory.
 */
export async function harvestSkillsFromStaging(
  stagingDir: string,
): Promise<HarvestedSkillCandidate[]> {
  const skillPaths = await findSkillMdFiles(stagingDir);
  const withRel = skillPaths
    .map((fullPath) => ({
      fullPath,
      relPath: toPosixRelative(stagingDir, fullPath),
    }))
    .sort((a, b) => {
      const rankDiff = pathPreferenceRank(a.relPath) - pathPreferenceRank(b.relPath);
      if (rankDiff !== 0) return rankDiff;
      return a.relPath.localeCompare(b.relPath);
    });

  const seen = new Set<string>();
  const harvested: HarvestedSkillCandidate[] = [];

  for (const { fullPath, relPath } of withRel) {
    let raw: string;
    try {
      raw = await fs.readFile(fullPath, 'utf8');
    } catch {
      continue;
    }
    if (!raw.trim()) continue;

    const skillDir = path.dirname(fullPath);
    const parsed = parseSkillFrontmatter(raw);
    const name = (parsed.name || path.basename(skillDir)).trim().slice(0, MAX_NAME_CHARS);
    if (!name) continue;

    const content = (parsed.body || raw.trim()).trim().slice(0, MAX_CONTENT_CHARS);
    if (!content) continue;

    const contentHash = createHash('sha256').update(content, 'utf8').digest('hex');
    const dedupeKey = `${name.toLowerCase()}:${contentHash}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const description = (parsed.description?.trim() || extractFirstParagraph(content)).slice(
      0,
      MAX_DESCRIPTION_CHARS,
    );
    const companionFiles = await collectCompanionFiles(skillDir, fullPath);

    harvested.push({
      name,
      description,
      content,
      sourcePath: relPath,
      slug: slugifySkillName(name),
      companionFiles,
    });
  }

  return harvested;
}

/**
 * Resolves the `npx` command/args accounting for Windows `.cmd` shim spawning.
 */
export function resolveNpxSpawnCommand(
  npxBinary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { command: string; args: string[] } {
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(npxBinary)) {
    const resolved = resolveWindowsNpmCmdShim(npxBinary);
    if (resolved) {
      return { command: resolved.command, args: [...resolved.argsPrefix, ...args] };
    }
    return {
      command: env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', npxBinary, ...args],
    };
  }
  return { command: npxBinary, args: [...args] };
}

/**
 * Executes an `npx` skill installer non-interactively in an isolated staging
 * directory, harvests generated skills + companion files, and cleans up.
 */
export async function runNpxSkillInstall(
  options: RunNpxSkillInstallOptions,
): Promise<RunNpxSkillInstallResult> {
  const baseEnv = options.baseEnv ?? process.env;
  const findExec = options.findExecutableImpl ?? findExecutableInPath;
  const npxBinary =
    options.npxPathOverride ?? (await findExec('npx', { baseEnv }));

  if (!npxBinary) {
    return {
      ok: false,
      exitCode: 127,
      stdout: '',
      stderr: '',
      skills: [],
      error: 'npx is not installed or not available on PATH on this runner.',
    };
  }

  const workspace = await createNpxStagingWorkspace({ stateRoot: options.stateRoot });
  try {
    const env = buildNpxSkillEnv({
      homeDir: workspace.homeDir,
      npmCacheDir: workspace.npmCacheDir,
      baseEnv,
      interactive: false,
    });

    const spawnSpec = resolveNpxSpawnCommand(npxBinary, options.args, env);
    const timeoutMs = options.timeoutMs ?? DEFAULT_NPX_INSTALL_TIMEOUT_MS;

    const result = await execInProcessGroup(spawnSpec.command, spawnSpec.args, {
      cwd: workspace.workspaceDir,
      env,
      timeoutMs,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    });

    const skills = await harvestSkillsFromStaging(workspace.stagingDir);

    if (result.timedOut) {
      return {
        ok: false,
        exitCode: result.exitCode || 124,
        stdout: result.stdout,
        stderr: result.stderr,
        skills,
        error: `npx command timed out after ${Math.round(timeoutMs / 1000)}s.`,
      };
    }

    if (result.exitCode !== 0) {
      return {
        ok: false,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        skills,
        error:
          result.stderr.trim().slice(-500) ||
          `npx command exited with code ${result.exitCode}.`,
      };
    }

    return {
      ok: true,
      exitCode: 0,
      stdout: result.stdout,
      stderr: result.stderr,
      skills,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      stdout: '',
      stderr: '',
      skills: [],
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await workspace.cleanup();
  }
}

/**
 * Syncs companion files for harvested skills into `$STATE_ROOT/.agents/skills/<slug>/`.
 * Also removes any deleted slugs when requested.
 */
export async function syncSkillAssetsToStateRoot(
  stateRoot: string,
  packages: readonly SkillAssetSyncPackage[],
  removeSlugs: readonly string[] = [],
): Promise<{ syncedCount: number; removedCount: number }> {
  const skillsRoot = path.join(stateRoot, '.agents', 'skills');
  await fs.mkdir(skillsRoot, { recursive: true });

  let syncedCount = 0;
  let removedCount = 0;

  for (const rawSlug of removeSlugs) {
    const slug = slugifySkillName(rawSlug);
    const targetDir = path.resolve(skillsRoot, slug);
    const rel = path.relative(path.resolve(skillsRoot), targetDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    await fs.rm(targetDir, { recursive: true, force: true }).catch(() => undefined);
    removedCount += 1;
  }

  for (const pkg of packages) {
    const slug = slugifySkillName(pkg.slug);
    const skillDir = path.resolve(skillsRoot, slug);
    const relToRoot = path.relative(path.resolve(skillsRoot), skillDir);
    if (!relToRoot || relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) continue;

    await fs.mkdir(skillDir, { recursive: true });
    for (const file of pkg.files) {
      if (!isSafeRelativeSkillPath(file.relativePath)) continue;
      const destPath = path.resolve(skillDir, file.relativePath);
      const relToSkill = path.relative(skillDir, destPath);
      if (!relToSkill || relToSkill.startsWith('..') || path.isAbsolute(relToSkill)) continue;
      await fs.mkdir(path.dirname(destPath), { recursive: true });
      const buf = Buffer.from(file.contentBase64, 'base64');
      await fs.writeFile(destPath, buf);
      syncedCount += 1;
    }
  }

  return { syncedCount, removedCount };
}

/**
 * Tracks active staging workspaces for interactive PTY `npx` skill installs,
 * cleaning up any expired entries automatically.
 */
export class NpxStagingRegistry {
  private readonly entries = new Map<string, NpxStagingWorkspace>();

  constructor(private readonly ttlMs: number = DEFAULT_NPX_STAGING_TTL_MS) {}

  set(workspace: NpxStagingWorkspace): void {
    this.sweepExpired();
    this.entries.set(workspace.stagingId, workspace);
  }

  get(stagingId: string): NpxStagingWorkspace | undefined {
    this.sweepExpired();
    return this.entries.get(stagingId);
  }

  async delete(stagingId: string): Promise<void> {
    const existing = this.entries.get(stagingId);
    if (existing) {
      this.entries.delete(stagingId);
      await existing.cleanup();
    }
  }

  async disposeAll(): Promise<void> {
    const all = Array.from(this.entries.values());
    this.entries.clear();
    await Promise.all(all.map((w) => w.cleanup()));
  }

  private sweepExpired(): void {
    const cutoff = Date.now() - this.ttlMs;
    for (const [id, workspace] of this.entries.entries()) {
      if (workspace.createdAt < cutoff) {
        this.entries.delete(id);
        void workspace.cleanup();
      }
    }
  }
}
