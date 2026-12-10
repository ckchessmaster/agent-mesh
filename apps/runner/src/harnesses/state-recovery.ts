import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { extractCorruptDatabasePaths } from './error-classifier.js';
import type { HarnessExecutorLogger } from './types.js';

const SQLITE_EXTENSIONS = ['.sqlite', '.sqlite3', '.db'] as const;
const SQLITE_SIDECAR_SUFFIXES = ['', '-wal', '-shm', '-journal'] as const;

export interface QuarantineCodexStateInput {
  outputText: string;
  codexHome?: string | null;
  stateRoot?: string | null;
  homeDir?: string | null;
  logger?: HarnessExecutorLogger;
  now?: Date;
}

export interface QuarantineCodexStateResult {
  quarantinedPaths: string[];
}

function isSqliteFilename(name: string): boolean {
  const lower = name.toLowerCase();
  return SQLITE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function isInsideDirectory(candidatePath: string, parentDir: string): boolean {
  const resolvedCandidate = path.resolve(candidatePath);
  const resolvedParent = path.resolve(parentDir);
  if (resolvedCandidate === resolvedParent) {
    return false;
  }
  const rel = path.relative(resolvedParent, resolvedCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function moveFileToQuarantine(
  srcPath: string,
  quarantineDir: string,
  stamp: string,
): Promise<string | null> {
  try {
    await fs.access(srcPath);
  } catch {
    return null;
  }

  await fs.mkdir(quarantineDir, { recursive: true });
  const dstPath = path.join(quarantineDir, `${path.basename(srcPath)}.corrupt.${stamp}`);
  try {
    await fs.rename(srcPath, dstPath);
    return dstPath;
  } catch {
    try {
      await fs.copyFile(srcPath, dstPath);
      await fs.unlink(srcPath);
      return dstPath;
    } catch {
      try {
        await fs.unlink(srcPath);
        return srcPath;
      } catch {
        return null;
      }
    }
  }
}

async function quarantineDbWithSidecars(
  dbPath: string,
  stamp: string,
): Promise<string[]> {
  const parentDir = path.dirname(dbPath);
  const quarantineDir = path.join(parentDir, 'corrupt-backups');
  const moved: string[] = [];

  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const target = `${dbPath}${suffix}`;
    const result = await moveFileToQuarantine(target, quarantineDir, stamp);
    if (result) {
      moved.push(target);
    }
  }

  return moved;
}

async function listSqliteFilesInDir(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && isSqliteFilename(entry.name))
      .map((entry) => path.join(dir, entry.name));
  } catch {
    return [];
  }
}

/**
 * Quarantines corrupt Codex SQLite database files (and their `-wal`/`-shm`/`-journal`
 * sidecars) from both the active Codex home directory and its persistent PVC mirror
 * under `${stateRoot}/.codex`, so subsequent retries recreate a clean database instead
 * of repeatedly failing with SQLITE_CORRUPT (code 11).
 */
export async function quarantineCorruptCodexState(
  input: QuarantineCodexStateInput,
): Promise<QuarantineCodexStateResult> {
  const homeDir = input.homeDir?.trim() || os.homedir();
  const defaultCodexHome = path.resolve(path.join(homeDir, '.codex'));
  const activeCodexHome = input.codexHome?.trim()
    ? path.resolve(input.codexHome.trim())
    : defaultCodexHome;
  const pvcCodexMirror = input.stateRoot?.trim()
    ? path.resolve(path.join(input.stateRoot.trim(), '.codex'))
    : null;
  const stateCodexProfiles = input.stateRoot?.trim()
    ? path.resolve(path.join(input.stateRoot.trim(), 'codex'))
    : null;

  const allowedRoots = [
    activeCodexHome,
    defaultCodexHome,
    ...(pvcCodexMirror ? [pvcCodexMirror] : []),
    ...(stateCodexProfiles ? [stateCodexProfiles] : []),
  ];

  const stamp = (input.now ?? new Date())
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');

  const explicitPaths = extractCorruptDatabasePaths(input.outputText).filter((p) => {
    const resolved = path.resolve(p);
    return (
      isSqliteFilename(resolved) &&
      allowedRoots.some((root) => isInsideDirectory(resolved, root))
    );
  });

  const targetDbs = new Set<string>();

  if (explicitPaths.length > 0) {
    for (const dbPath of explicitPaths) {
      const resolved = path.resolve(dbPath);
      targetDbs.add(resolved);
      if (pvcCodexMirror && isInsideDirectory(resolved, defaultCodexHome)) {
        const rel = path.relative(defaultCodexHome, resolved);
        targetDbs.add(path.join(pvcCodexMirror, rel));
      }
    }
  } else {
    for (const dbPath of await listSqliteFilesInDir(activeCodexHome)) {
      targetDbs.add(dbPath);
    }
    if (pvcCodexMirror && activeCodexHome === defaultCodexHome) {
      for (const dbPath of await listSqliteFilesInDir(pvcCodexMirror)) {
        targetDbs.add(dbPath);
      }
    }
  }

  const quarantinedPaths: string[] = [];
  for (const dbPath of targetDbs) {
    const moved = await quarantineDbWithSidecars(dbPath, stamp);
    quarantinedPaths.push(...moved);
  }

  if (quarantinedPaths.length > 0) {
    input.logger?.warn(
      `[runner] quarantined corrupt Codex SQLite state (${quarantinedPaths.length} file(s)): ${quarantinedPaths.join(', ')}`,
    );
  }

  return { quarantinedPaths };
}
