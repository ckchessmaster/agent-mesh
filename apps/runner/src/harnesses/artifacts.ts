import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ArtifactKind } from '@agentmesh/shared';
import type { ArtifactWatchEntry } from './types.js';

export const DEFAULT_WATCHED_ARTIFACTS: readonly ArtifactWatchEntry[] = [
  {
    relativePath: '.agentmesh/spec.md',
    kind: 'spec',
    defaultTitle: 'Specification',
  },
  {
    relativePath: '.agentmesh/plan.md',
    kind: 'plan',
    defaultTitle: 'Implementation Plan',
  },
  {
    relativePath: '.agentmesh/handoff.md',
    kind: 'handoff_brief',
    defaultTitle: 'Handoff Brief',
  },
  {
    relativePath: '.agentmesh/qa-report.md',
    kind: 'qa_report',
    defaultTitle: 'QA Report',
  },
  {
    relativePath: '.agentmesh/screenshots',
    kind: 'screenshot',
    defaultTitle: 'Screenshot',
    isDirectory: true,
    extensions: ['.png', '.jpg', '.jpeg', '.webp'],
  },
];

const MAX_BINARY_ARTIFACT_BYTES = 5 * 1024 * 1024;

export interface ArtifactFileState {
  sha256: string;
  size: number;
  mtimeMs: number;
}

export type ArtifactSnapshot = Map<string, ArtifactFileState>;

export interface DetectedArtifactUpdate {
  relativePath: string;
  kind: ArtifactKind;
  title: string;
  content: string;
}

function sha256(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function extractMarkdownTitle(content: string, fallback: string): string {
  const match = /^#\s+(.+)$/m.exec(content);
  const heading = match?.[1]?.trim();
  return heading && heading.length > 0 ? heading.slice(0, 120) : fallback;
}

function mimeTypeForImageExtension(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.png':
    default:
      return 'image/png';
  }
}

async function listWatchedDirectoryFiles(
  worktreePath: string,
  entry: ArtifactWatchEntry,
): Promise<Array<{ relativePath: string; fullPath: string; filename: string }>> {
  const dirPath = path.join(worktreePath, entry.relativePath);
  let names: string[];
  try {
    names = await fs.readdir(dirPath);
  } catch {
    return [];
  }
  const exts = (entry.extensions ?? []).map((e) => e.toLowerCase());
  const out: Array<{ relativePath: string; fullPath: string; filename: string }> = [];
  for (const name of names.sort()) {
    if (exts.length > 0 && !exts.some((ext) => name.toLowerCase().endsWith(ext))) {
      continue;
    }
    const rel = path.posix.join(entry.relativePath.replace(/\\/g, '/'), name);
    out.push({
      relativePath: rel,
      fullPath: path.join(dirPath, name),
      filename: name,
    });
  }
  return out;
}

/**
 * Captures content hashes of known living artifact files before a turn runs.
 */
export async function snapshotArtifacts(
  worktreePath: string,
  entries: readonly ArtifactWatchEntry[] = DEFAULT_WATCHED_ARTIFACTS,
): Promise<ArtifactSnapshot> {
  const snapshot: ArtifactSnapshot = new Map();
  for (const entry of entries) {
    if (entry.isDirectory) {
      const files = await listWatchedDirectoryFiles(worktreePath, entry);
      for (const file of files) {
        try {
          const stat = await fs.stat(file.fullPath);
          if (!stat.isFile() || stat.size > MAX_BINARY_ARTIFACT_BYTES) continue;
          const bytes = await fs.readFile(file.fullPath);
          snapshot.set(file.relativePath, {
            sha256: sha256(bytes),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
          });
        } catch {
          // File disappeared during scan
        }
      }
      continue;
    }

    const fullPath = path.join(worktreePath, entry.relativePath);
    try {
      const [stat, content] = await Promise.all([
        fs.stat(fullPath),
        fs.readFile(fullPath, 'utf8'),
      ]);
      if (stat.isFile()) {
        snapshot.set(entry.relativePath, {
          sha256: sha256(content),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    } catch {
      // File does not exist yet
    }
  }
  return snapshot;
}

/**
 * Scans living artifact files after a turn and returns any files that were newly
 * created or whose content changed since `beforeSnapshot`.
 */
export async function detectChangedArtifacts(
  worktreePath: string,
  beforeSnapshot: ArtifactSnapshot,
  entries: readonly ArtifactWatchEntry[] = DEFAULT_WATCHED_ARTIFACTS,
): Promise<DetectedArtifactUpdate[]> {
  const updates: DetectedArtifactUpdate[] = [];
  for (const entry of entries) {
    if (entry.isDirectory) {
      const files = await listWatchedDirectoryFiles(worktreePath, entry);
      for (const file of files) {
        try {
          const stat = await fs.stat(file.fullPath);
          if (!stat.isFile() || stat.size === 0 || stat.size > MAX_BINARY_ARTIFACT_BYTES) {
            continue;
          }
          const bytes = await fs.readFile(file.fullPath);
          const hash = sha256(bytes);
          const prev = beforeSnapshot.get(file.relativePath);
          if (!prev || prev.sha256 !== hash) {
            const ext = path.extname(file.filename);
            const mimeType = mimeTypeForImageExtension(ext);
            updates.push({
              relativePath: file.relativePath,
              kind: entry.kind,
              title: `screenshots/${file.filename}`,
              content: `data:${mimeType};base64,${bytes.toString('base64')}`,
            });
          }
        } catch {
          // File unreadable
        }
      }
      continue;
    }

    const fullPath = path.join(worktreePath, entry.relativePath);
    try {
      const stat = await fs.stat(fullPath);
      if (!stat.isFile()) {
        continue;
      }
      const content = await fs.readFile(fullPath, 'utf8');
      if (content.trim().length === 0) {
        continue;
      }
      const hash = sha256(content);
      const prev = beforeSnapshot.get(entry.relativePath);
      if (!prev || prev.sha256 !== hash) {
        updates.push({
          relativePath: entry.relativePath,
          kind: entry.kind,
          title: extractMarkdownTitle(content, entry.defaultTitle),
          content,
        });
      }
    } catch {
      // File not present
    }
  }
  return updates;
}
