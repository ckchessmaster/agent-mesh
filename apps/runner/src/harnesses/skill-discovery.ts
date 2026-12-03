import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { SkillInfo, SkillScope, SkillSource } from '@agentmesh/shared';

export interface DiscoverRunnerSkillsOptions {
  stateRoot?: string;
  homeDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
}

const SOURCE_LABELS: Record<SkillSource, string> = {
  agentmesh: 'AgentMesh',
  agy: 'Antigravity (agy)',
  copilot: 'Copilot CLI',
  claude: 'Claude Code',
  codex: 'OpenAI Codex',
  agents: 'Shared (.agents)',
};

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Parses YAML frontmatter from SKILL.md / command Markdown files, supporting
 * single-line scalars and YAML folded/literal multiline strings (`>`, `>-`, `|`, `|-`).
 */
export function parseSkillFrontmatter(raw: string): {
  name?: string;
  description?: string;
  body: string;
} {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { body: normalized.trim() };
  }

  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) {
    return { body: normalized.trim() };
  }

  const fmBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n+/, '').trim();
  const lines = fmBlock.split('\n');

  const fields: Record<string, string> = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) {
      i += 1;
      continue;
    }

    const key = match[1]!;
    const rest = match[2]!.trim();

    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const multiline: string[] = [];
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i] ?? '';
        if (nextLine.trim() === '' || /^\s+/.test(nextLine)) {
          multiline.push(nextLine.trim());
          i += 1;
        } else {
          break;
        }
      }
      const joined =
        rest.startsWith('|')
          ? multiline.join('\n').trim()
          : multiline.filter((l) => l.length > 0).join(' ').trim();
      fields[key] = joined;
      continue;
    }

    fields[key] = stripQuotes(rest);
    i += 1;
  }

  return {
    name: fields.name || undefined,
    description: fields.description || undefined,
    body,
  };
}

function extractFirstParagraph(markdown: string): string {
  const lines = markdown
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));
  return (lines[0] ?? '').slice(0, 220);
}

async function listDirsSafe(dirPath: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function listFilesSafe(dirPath: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });
    return entries.filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

async function readSkillFile(
  filePath: string,
  fallbackName: string,
  source: SkillSource,
  scope: SkillScope,
  slashCommand?: string | null,
): Promise<SkillInfo | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = parseSkillFrontmatter(raw);
    const name = (parsed.name || fallbackName).trim();
    if (!name) return null;
    const description = parsed.description?.trim() || extractFirstParagraph(parsed.body);
    return {
      id: `${source}:${name}`,
      name,
      description,
      source,
      sourceLabel: SOURCE_LABELS[source],
      scope,
      filePath,
      slashCommand: slashCommand ?? null,
      content: parsed.body || raw.trim(),
    };
  } catch {
    return null;
  }
}

async function scanSkillsFolder(
  skillsRoot: string,
  source: SkillSource,
  scope: SkillScope,
  out: SkillInfo[],
): Promise<void> {
  const subdirs = await listDirsSafe(skillsRoot);
  for (const dirName of subdirs) {
    const skillPath = path.join(skillsRoot, dirName, 'SKILL.md');
    const skill = await readSkillFile(skillPath, dirName, source, scope);
    if (skill) {
      out.push(skill);
    }
  }
}

async function scanCopilotCacheSkills(homeDir: string, out: SkillInfo[]): Promise<void> {
  const pkgBase = path.join(homeDir, '.cache', 'copilot', 'pkg');
  const arches = await listDirsSafe(pkgBase);
  for (const arch of arches) {
    const archDir = path.join(pkgBase, arch);
    const versions = (await listDirsSafe(archDir))
      .filter((v) => !v.startsWith('.extracting-'))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    const latestVersion = versions[0];
    if (!latestVersion) continue;

    const verDir = path.join(archDir, latestVersion);
    await scanSkillsFolder(path.join(verDir, 'builtin-skills'), 'copilot', 'builtin', out);
    await scanSkillsFolder(path.join(verDir, 'builtin'), 'copilot', 'builtin', out);

    const pluginsDir = path.join(verDir, 'plugins');
    const plugins = await listDirsSafe(pluginsDir);
    for (const pluginName of plugins) {
      await scanSkillsFolder(
        path.join(pluginsDir, pluginName, 'skills'),
        'copilot',
        'plugin',
        out,
      );
    }
  }
}

/**
 * Discovers installed CLI skills (`SKILL.md` & Claude custom commands) across the
 * runner pod's CLI homes and `stateRoot` profile directories.
 */
export async function discoverRunnerSkills(
  options: DiscoverRunnerSkillsOptions = {},
): Promise<SkillInfo[]> {
  const env = options.baseEnv ?? process.env;
  const homeDir = options.homeDir ?? env.HOME ?? os.homedir();
  const stateRoot = options.stateRoot;
  const collected: SkillInfo[] = [];

  // 1. Antigravity (agy)
  await scanSkillsFolder(
    path.join(homeDir, '.gemini', 'antigravity-cli', 'builtin', 'skills'),
    'agy',
    'builtin',
    collected,
  );
  await scanSkillsFolder(path.join(homeDir, '.gemini', 'skills'), 'agy', 'user', collected);

  // 2. Copilot CLI
  const copilotHome = env.COPILOT_HOME || path.join(homeDir, '.copilot');
  await scanSkillsFolder(path.join(copilotHome, 'skills'), 'copilot', 'user', collected);
  const copilotPluginsDir = path.join(copilotHome, 'installed-plugins');
  for (const marketplace of await listDirsSafe(copilotPluginsDir)) {
    const mpDir = path.join(copilotPluginsDir, marketplace);
    await scanSkillsFolder(path.join(mpDir, 'skills'), 'copilot', 'plugin', collected);
    for (const plugin of await listDirsSafe(mpDir)) {
      await scanSkillsFolder(
        path.join(mpDir, plugin, 'skills'),
        'copilot',
        'plugin',
        collected,
      );
    }
  }
  await scanCopilotCacheSkills(homeDir, collected);

  // 3. Claude Code
  const claudeHome = env.CLAUDE_CONFIG_DIR || path.join(homeDir, '.claude');
  await scanSkillsFolder(path.join(claudeHome, 'skills'), 'claude', 'user', collected);
  const claudeCommandsDir = path.join(claudeHome, 'commands');
  for (const file of await listFilesSafe(claudeCommandsDir)) {
    if (!file.endsWith('.md')) continue;
    const cmdName = file.slice(0, -3);
    const skill = await readSkillFile(
      path.join(claudeCommandsDir, file),
      cmdName,
      'claude',
      'user',
      `/${cmdName}`,
    );
    if (skill) collected.push(skill);
  }

  // 4. OpenAI Codex
  const codexHome = env.CODEX_HOME || path.join(homeDir, '.codex');
  await scanSkillsFolder(path.join(codexHome, 'skills'), 'codex', 'user', collected);

  // 5. Shared .agents/skills
  await scanSkillsFolder(path.join(homeDir, '.agents', 'skills'), 'agents', 'user', collected);

  // 6. StateRoot isolated profile directories (if configured)
  if (stateRoot) {
    const agyProfiles = await listDirsSafe(path.join(stateRoot, 'agy'));
    for (const profile of agyProfiles) {
      await scanSkillsFolder(
        path.join(stateRoot, 'agy', profile, 'home', '.gemini', 'antigravity-cli', 'builtin', 'skills'),
        'agy',
        'builtin',
        collected,
      );
      await scanSkillsFolder(
        path.join(stateRoot, 'agy', profile, 'home', '.gemini', 'skills'),
        'agy',
        'user',
        collected,
      );
    }

    const claudeProfiles = await listDirsSafe(path.join(stateRoot, 'claude'));
    for (const profile of claudeProfiles) {
      await scanSkillsFolder(
        path.join(stateRoot, 'claude', profile, 'skills'),
        'claude',
        'user',
        collected,
      );
    }

    const codexProfiles = await listDirsSafe(path.join(stateRoot, 'codex'));
    for (const profile of codexProfiles) {
      await scanSkillsFolder(
        path.join(stateRoot, 'codex', profile, 'skills'),
        'codex',
        'user',
        collected,
      );
    }

    const copilotProfiles = await listDirsSafe(path.join(stateRoot, 'copilot'));
    for (const profile of copilotProfiles) {
      await scanSkillsFolder(
        path.join(stateRoot, 'copilot', profile, 'skills'),
        'copilot',
        'user',
        collected,
      );
    }
  }

  // Deduplicate by (source, name), keeping first seen (user/local overrides earlier if needed)
  const deduped = new Map<string, SkillInfo>();
  for (const item of collected) {
    const key = `${item.source}:${item.name.toLowerCase()}`;
    if (!deduped.has(key)) {
      deduped.set(key, item);
    }
  }

  return Array.from(deduped.values()).sort((a, b) => {
    const sourceCmp = a.source.localeCompare(b.source);
    if (sourceCmp !== 0) return sourceCmp;
    return a.name.localeCompare(b.name);
  });
}
