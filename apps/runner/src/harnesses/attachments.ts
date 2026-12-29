import fs from 'node:fs/promises';
import path from 'node:path';
import type { TurnProjectFileInput } from '@agentmesh/shared';
import type { HarnessAttachmentInput } from './types.js';

const DEFAULT_EXCLUDE_PATTERNS = ['.agentmesh/attachments/', '.agentmesh/project-files/'];

function sanitizeFilename(raw: string, fallbackIndex: number): string {
  const base = path.basename(raw.trim().split('?')[0] ?? '');
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+/, '')
    .slice(0, 120);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return `attachment-${fallbackIndex + 1}.bin`;
  }
  return cleaned;
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

/**
 * Resolves the git `info/exclude` file path for either a standard git repository
 * (`.git/` directory) or a git worktree (`.git` file pointing to `gitdir:` with `commondir`).
 */
async function resolveGitExcludePaths(worktreePath: string): Promise<string[]> {
  const dotGitPath = path.join(worktreePath, '.git');
  let stat;
  try {
    stat = await fs.stat(dotGitPath);
  } catch {
    return [];
  }

  if (stat.isDirectory()) {
    return [path.join(dotGitPath, 'info', 'exclude')];
  }

  if (stat.isFile()) {
    try {
      const content = await fs.readFile(dotGitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/im.exec(content);
      if (!match?.[1]) {
        return [];
      }
      const gitDir = path.resolve(worktreePath, match[1].trim());
      const targets = new Set<string>();
      targets.add(path.join(gitDir, 'info', 'exclude'));

      try {
        const commonDirRaw = (await fs.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
        if (commonDirRaw) {
          const commonDir = path.resolve(gitDir, commonDirRaw);
          targets.add(path.join(commonDir, 'info', 'exclude'));
        }
      } catch {
        // Standalone gitdir without commondir
      }

      return Array.from(targets);
    } catch {
      return [];
    }
  }

  return [];
}

/**
 * Ensures `.agentmesh/attachments/` is excluded in `.git/info/exclude` so staged
 * screenshots and attachments never dirty `git status`.
 */
export async function ensureGitExclude(
  worktreePath: string,
  patterns: readonly string[] = DEFAULT_EXCLUDE_PATTERNS,
): Promise<void> {
  const excludePaths = await resolveGitExcludePaths(worktreePath);
  for (const excludePath of excludePaths) {
    try {
      await fs.mkdir(path.dirname(excludePath), { recursive: true });
      let existing = '';
      try {
        existing = await fs.readFile(excludePath, 'utf8');
      } catch {
        existing = '';
      }

      const existingLines = new Set(
        existing
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0),
      );

      const missing = patterns.filter((pattern) => !existingLines.has(pattern));
      if (missing.length === 0) {
        continue;
      }

      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
      const addition = `${prefix}${missing.join('\n')}\n`;
      await fs.appendFile(excludePath, addition, 'utf8');
    } catch {
      // Best-effort: never fail a turn if worktree has no writable git exclude
    }
  }
}

async function resolveUniqueDestPath(dir: string, filename: string): Promise<string> {
  const ext = path.extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  let candidate = path.join(dir, filename);
  let suffix = 1;
  while (true) {
    try {
      await fs.access(candidate);
      candidate = path.join(dir, `${stem}-${suffix}${ext}`);
      suffix += 1;
    } catch {
      return candidate;
    }
  }
}

export interface StageSkippedFile {
  filename: string;
  reason: string;
}

export interface StageAttachmentsOptions {
  signal?: AbortSignal;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  /**
   * Reports a project file that could not be staged on disk (missing payload/URL,
   * failed download, or write error) so the caller can surface it to the agent
   * instead of the file silently vanishing. Only used by `stageProjectFiles`.
   */
  onSkipped?: (entry: StageSkippedFile) => void;
}

/**
 * Materializes local paths and HTTP(S) S3/server download URLs under
 * `<worktreePath>/.agentmesh/attachments/` and excludes that folder in `.git/info/exclude`.
 */
export async function stageTurnAttachments(
  worktreePath: string,
  inputs: readonly HarnessAttachmentInput[],
  options: StageAttachmentsOptions = {},
): Promise<string[]> {
  if (inputs.length === 0) {
    return [];
  }

  const attachmentsDir = path.join(worktreePath, '.agentmesh', 'attachments');
  await fs.mkdir(attachmentsDir, { recursive: true });
  await ensureGitExclude(worktreePath);

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const staged: string[] = [];

  for (let i = 0; i < inputs.length; i += 1) {
    const item = inputs[i]!;

    if (typeof item === 'object' && item.contentBase64 !== undefined) {
      const preferredFilename = item.filename?.trim()
        ? sanitizeFilename(item.filename, i)
        : `attachment-${i + 1}.bin`;
      const destPath = await resolveUniqueDestPath(attachmentsDir, preferredFilename);
      await fs.writeFile(destPath, Buffer.from(item.contentBase64, 'base64'));
      staged.push(destPath);
      continue;
    }

    const rawRef =
      typeof item === 'string'
        ? item.trim()
        : (item.path?.trim() || item.url?.trim() || '');
    if (!rawRef) {
      continue;
    }

    const preferredFilename =
      typeof item === 'object' && item.filename?.trim()
        ? sanitizeFilename(item.filename, i)
        : sanitizeFilename(rawRef, i);

    if (isHttpUrl(rawRef)) {
      const response = await fetchFn(rawRef, {
        headers: options.headers,
        signal: options.signal,
      });
      if (!response.ok) {
        throw new Error(
          `Failed to download attachment "${rawRef}": HTTP ${response.status}`,
        );
      }
      const arrayBuf = await response.arrayBuffer();
      const destPath = await resolveUniqueDestPath(attachmentsDir, preferredFilename);
      await fs.writeFile(destPath, Buffer.from(arrayBuf));
      staged.push(destPath);
      continue;
    }

    const sourcePath = path.isAbsolute(rawRef)
      ? rawRef
      : path.resolve(worktreePath, rawRef);

    // Verify source file exists and is readable
    await fs.access(sourcePath, fs.constants.R_OK);

    const normalizedAttachmentsDir = path.resolve(attachmentsDir);
    const normalizedSource = path.resolve(sourcePath);
    if (
      normalizedSource === normalizedAttachmentsDir ||
      normalizedSource.startsWith(`${normalizedAttachmentsDir}${path.sep}`)
    ) {
      staged.push(normalizedSource);
      continue;
    }

    const destPath = await resolveUniqueDestPath(attachmentsDir, preferredFilename);
    await fs.copyFile(normalizedSource, destPath);
    staged.push(destPath);
  }

  return staged;
}

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

export function isImageFilePath(filePath: string): boolean {
  return IMAGE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/**
 * Stages opted-in project files & artifacts under `<worktreePath>/.agentmesh/project-files/`
 * (cleaning stale files from previous turns) and excludes the folder in `.git/info/exclude`.
 */
export async function stageProjectFiles(
  worktreePath: string,
  files: readonly TurnProjectFileInput[],
  options: StageAttachmentsOptions = {},
): Promise<string[]> {
  const projectFilesDir = path.join(worktreePath, '.agentmesh', 'project-files');
  await fs.rm(projectFilesDir, { recursive: true, force: true });

  if (files.length === 0) {
    return [];
  }

  await fs.mkdir(projectFilesDir, { recursive: true });
  await ensureGitExclude(worktreePath);

  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const staged: string[] = [];

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]!;
    const safeName = sanitizeFilename(file.filename, i);

    try {
      const destPath = await resolveUniqueDestPath(projectFilesDir, safeName);

      if (file.contentBase64 !== undefined) {
        await fs.writeFile(destPath, Buffer.from(file.contentBase64, 'base64'));
        staged.push(destPath);
        continue;
      }

      if (file.contentUtf8 !== undefined) {
        await fs.writeFile(destPath, file.contentUtf8, 'utf8');
        staged.push(destPath);
        continue;
      }

      if (file.url && isHttpUrl(file.url)) {
        const response = await fetchFn(file.url, {
          headers: options.headers,
          signal: options.signal,
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const arrayBuf = await response.arrayBuffer();
        await fs.writeFile(destPath, Buffer.from(arrayBuf));
        staged.push(destPath);
        continue;
      }

      // No inline payload and no downloadable URL: report rather than silently drop.
      options.onSkipped?.({
        filename: file.filename,
        reason: 'no file payload or download URL provided',
      });
    } catch (err) {
      // A single failed file must not abort staging the remaining project files.
      options.onSkipped?.({
        filename: file.filename,
        reason: `failed to stage on disk: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  return staged;
}

export interface FormatPromptContextOptions {
  projectName?: string | null;
  projectInstructions?: string | null;
  stagedProjectFiles?: readonly string[];
  /**
   * Project files the user opted into that could not be staged on disk (reported by
   * the server and/or the runner). Injected as an explicit warning so the agent never
   * assumes a selected file was never attached.
   */
  skippedProjectFiles?: readonly StageSkippedFile[];
}

/**
 * Combines optional handoff brief, project instructions, staged project files,
 * staged attachment paths, and the user prompt into a clean prompt string for any CLI harness.
 */
export function formatPromptWithContext(
  prompt: string,
  handoffBrief: string | null | undefined,
  stagedAttachments: readonly string[],
  projectOptions?: FormatPromptContextOptions,
): string {
  const sections: string[] = [];

  if (handoffBrief && handoffBrief.trim().length > 0) {
    sections.push(handoffBrief.trim());
  }

  const instructions = projectOptions?.projectInstructions?.trim();
  if (instructions) {
    const label = projectOptions?.projectName?.trim()
      ? `Project Instructions (${projectOptions.projectName.trim()})`
      : 'Project Instructions';
    sections.push(`[${label}:\n${instructions}\n]`);
  }

  const projectFiles = projectOptions?.stagedProjectFiles ?? [];
  if (projectFiles.length > 0) {
    const lines = projectFiles.map((p) => `- ${p}`);
    sections.push(
      `[Project knowledge files staged on disk — inspect directly as needed:\n${lines.join('\n')}\n]`,
    );
  }

  const skippedProjectFiles = projectOptions?.skippedProjectFiles ?? [];
  if (skippedProjectFiles.length > 0) {
    const lines = skippedProjectFiles.map((f) => `- ${f.filename}: ${f.reason}`);
    sections.push(
      `[Project knowledge files selected for this session that could not be staged on disk — report these to the user instead of assuming they were not attached:\n${lines.join('\n')}\n]`,
    );
  }

  if (stagedAttachments.length > 0) {
    const lines = stagedAttachments.map((p) => `- ${p}`);
    sections.push(
      `[Attached files staged on disk — inspect directly as needed:\n${lines.join('\n')}\n]`,
    );
  }

  sections.push(prompt);
  return sections.join('\n\n');
}
