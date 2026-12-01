export type DiffLineType = 'meta' | 'hunk' | 'add' | 'del' | 'context';

export interface ParsedDiffLine {
  type: DiffLineType;
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface ParsedDiffFile {
  path: string;
  header: string;
  additions: number;
  deletions: number;
  lines: ParsedDiffLine[];
}

const HUNK_REGEX = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

export function parseUnifiedDiff(patch: string): ParsedDiffFile[] {
  if (!patch || !patch.trim()) return [];

  const rawLines = patch.split(/\r?\n/);
  const files: ParsedDiffFile[] = [];
  let current: ParsedDiffFile | null = null;
  let oldLine = 0;
  let newLine = 0;

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const filePath = match?.[2] ?? line.replace('diff --git ', '').trim();
      current = {
        path: filePath,
        header: line,
        additions: 0,
        deletions: 0,
        lines: [],
      };
      files.push(current);
      oldLine = 0;
      newLine = 0;
      continue;
    }

    if (!current) {
      // Handle patches without `diff --git` prefix
      if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('@@ ')) {
        current = {
          path: 'patch',
          header: 'diff',
          additions: 0,
          deletions: 0,
          lines: [],
        };
        files.push(current);
      } else {
        continue;
      }
    }

    if (line.startsWith('+++ b/')) {
      current.path = line.slice(6).trim() || current.path;
      current.lines.push({ type: 'meta', content: line, oldLine: null, newLine: null });
      continue;
    }

    if (
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode') ||
      line.startsWith('deleted file mode') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      line.startsWith('Binary files ')
    ) {
      current.lines.push({ type: 'meta', content: line, oldLine: null, newLine: null });
      continue;
    }

    const hunkMatch = HUNK_REGEX.exec(line);
    if (hunkMatch) {
      oldLine = Number.parseInt(hunkMatch[1] ?? '0', 10);
      newLine = Number.parseInt(hunkMatch[2] ?? '0', 10);
      current.lines.push({ type: 'hunk', content: line, oldLine: null, newLine: null });
      continue;
    }

    if (line.startsWith('+')) {
      current.additions += 1;
      current.lines.push({ type: 'add', content: line, oldLine: null, newLine });
      newLine += 1;
    } else if (line.startsWith('-')) {
      current.deletions += 1;
      current.lines.push({ type: 'del', content: line, oldLine, newLine: null });
      oldLine += 1;
    } else if (line.startsWith('\\')) {
      current.lines.push({ type: 'meta', content: line, oldLine: null, newLine: null });
    } else {
      current.lines.push({
        type: 'context',
        content: line,
        oldLine: oldLine > 0 ? oldLine : null,
        newLine: newLine > 0 ? newLine : null,
      });
      if (oldLine > 0) oldLine += 1;
      if (newLine > 0) newLine += 1;
    }
  }

  return files;
}
