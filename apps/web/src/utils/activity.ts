import type { MessageActivityItem, MessageActivityTool, ToolEvent } from '@agentmesh/shared';
import type { MessageDto } from '../api/types';

export interface DisplayActivityToolGroup {
  kind: 'tool_group';
  id: string;
  label: string;
  tools: MessageActivityTool[];
}

export type DisplayActivityEntry = MessageActivityItem | DisplayActivityToolGroup;

export interface ActivityStats {
  toolCount: number;
  failedToolCount: number;
  noteCount: number;
  thoughtCount: number;
  runningTool: MessageActivityTool | null;
}

const READ_VIEW_TOOLS = new Set([
  'view',
  'view_file',
  'read',
  'read_file',
  'cat',
  'open_file',
]);

const EDIT_WRITE_TOOLS = new Set([
  'edit',
  'edit_file',
  'create',
  'create_file',
  'write',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
  'file_change',
  'patch',
]);

const SEARCH_TOOLS = new Set([
  'grep',
  'grep_search',
  'search',
  'ripgrep',
  'rg',
  'find_in_files',
  'code_search',
]);

const GLOB_LIST_TOOLS = new Set([
  'glob',
  'find',
  'find_files',
  'find_by_name',
  'list_dir',
  'list_directory',
  'ls',
]);

const SHELL_TOOLS = new Set([
  'bash',
  'shell',
  'powershell',
  'command_execution',
  'run_command',
  'terminal',
  'exec',
  'execute_command',
  'sh',
]);

const WEB_TOOLS = new Set([
  'web_fetch',
  'webfetch',
  'web_search',
  'websearch',
  'fetch',
  'http_request',
]);

const READ_EXPLORATION_TOOLS = new Set([
  ...READ_VIEW_TOOLS,
  ...SEARCH_TOOLS,
  ...GLOB_LIST_TOOLS,
]);

function normalizeToolName(toolName: string): string {
  return toolName.trim().toLowerCase();
}

function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null;
  return val as Record<string, unknown>;
}

function firstString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
    if (Array.isArray(val) && val.length > 0 && typeof val[0] === 'string' && val[0].trim()) {
      return val[0].trim();
    }
  }
  return null;
}

function firstNumber(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
  }
  return null;
}

function truncateLine(text: string, maxLen: number): string {
  const firstLine =
    text
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? '';
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function shortPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return rawPath.trim();
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length <= 2) return segments.join('/');
  return segments.slice(-2).join('/');
}

function extractPatchFiles(patchText: string): string[] {
  const files = new Set<string>();
  for (const line of patchText.split(/\r?\n/)) {
    const applyMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/.exec(line.trim());
    if (applyMatch?.[1]) {
      files.add(applyMatch[1].trim());
      continue;
    }
    const diffMatch = /^\+\+\+\s+(?:b\/)?(.+)$/.exec(line.trim());
    if (diffMatch?.[1] && diffMatch[1] !== '/dev/null') {
      files.add(diffMatch[1].trim());
    }
  }
  return [...files];
}

export function summarizeToolInput(toolName: string, input: unknown): string | null {
  if (input === undefined || input === null) return null;

  const normalized = normalizeToolName(toolName);
  const obj = asRecord(input);

  if (typeof input === 'string') {
    const trimmed = truncateLine(input, 72);
    return trimmed || null;
  }

  if (!obj) return null;

  const pathVal = firstString(obj, [
    'path',
    'file_path',
    'filePath',
    'filepath',
    'target_file',
    'TargetFile',
    'file',
    'filename',
    'AbsolutePath',
  ]);

  if (READ_VIEW_TOOLS.has(normalized)) {
    if (!pathVal) return null;
    let summary = shortPath(pathVal);
    const viewRange = obj.view_range ?? obj.viewRange;
    if (Array.isArray(viewRange) && typeof viewRange[0] === 'number') {
      const start = viewRange[0];
      const end = typeof viewRange[1] === 'number' ? viewRange[1] : null;
      if (end != null && end >= 0) {
        summary += `:${start}-${end}`;
      } else {
        summary += `:${start}+`;
      }
      return summary;
    }
    const startLine = firstNumber(obj, ['start_line', 'startLine', 'StartLine', 'offset']);
    const endLine = firstNumber(obj, ['end_line', 'endLine', 'EndLine']);
    const limit = firstNumber(obj, ['limit']);
    if (startLine != null && endLine != null) {
      summary += `:${startLine}-${endLine}`;
    } else if (startLine != null && limit != null && limit > 0) {
      summary += `:${startLine}-${startLine + limit}`;
    } else if (startLine != null) {
      summary += `:${startLine}+`;
    }
    return summary;
  }

  if (EDIT_WRITE_TOOLS.has(normalized)) {
    if (pathVal) return shortPath(pathVal);
    const filesArr = obj.files ?? obj.changes;
    if (Array.isArray(filesArr) && filesArr.length > 0) {
      if (filesArr.length === 1) {
        const first = filesArr[0];
        if (typeof first === 'string') return shortPath(first);
        const rec = asRecord(first);
        const recPath = rec ? firstString(rec, ['path', 'file_path', 'filePath', 'file']) : null;
        if (recPath) return shortPath(recPath);
      }
      return `${filesArr.length} files`;
    }
    const patchText = firstString(obj, ['patch', 'diff', 'input']);
    if (patchText) {
      const patchFiles = extractPatchFiles(patchText);
      if (patchFiles.length === 1 && patchFiles[0]) return shortPath(patchFiles[0]);
      if (patchFiles.length > 1) return `${patchFiles.length} files`;
    }
    return null;
  }

  if (SEARCH_TOOLS.has(normalized)) {
    const pattern = firstString(obj, ['pattern', 'query', 'Query', 'regex', 'text', 'search_term']);
    const searchPath =
      pathVal ?? firstString(obj, ['paths', 'SearchPath', 'directory', 'dir', 'glob']);
    if (pattern && searchPath) {
      return `"${truncateLine(pattern, 44)}" in ${shortPath(searchPath)}`;
    }
    if (pattern) {
      return `"${truncateLine(pattern, 56)}"`;
    }
    return searchPath ? shortPath(searchPath) : null;
  }

  if (GLOB_LIST_TOOLS.has(normalized)) {
    const pattern = firstString(obj, ['pattern', 'Pattern', 'glob', 'query']);
    const dir =
      pathVal ?? firstString(obj, ['paths', 'directory', 'SearchDirectory', 'DirectoryPath', 'dir']);
    if (pattern && dir) {
      return `${truncateLine(pattern, 40)} in ${shortPath(dir)}`;
    }
    if (pattern) return truncateLine(pattern, 56);
    if (dir) return shortPath(dir);
    return null;
  }

  if (SHELL_TOOLS.has(normalized)) {
    const description = firstString(obj, ['description', 'Description']);
    if (description && description.length <= 72) {
      return truncateLine(description, 72);
    }
    const cmdRaw = obj.command ?? obj.cmd ?? obj.CommandLine ?? obj.script;
    if (typeof cmdRaw === 'string' && cmdRaw.trim().length > 0) {
      return truncateLine(cmdRaw, 72);
    }
    if (Array.isArray(cmdRaw) && cmdRaw.length > 0) {
      const joined = cmdRaw.filter((x): x is string => typeof x === 'string').join(' ');
      if (joined.trim().length > 0) return truncateLine(joined, 72);
    }
    if (description) {
      return truncateLine(description, 72);
    }
    return null;
  }

  if (WEB_TOOLS.has(normalized)) {
    const urlStr = firstString(obj, ['url', 'uri']);
    if (urlStr) {
      try {
        const parsed = new URL(urlStr);
        const pathPart = parsed.pathname && parsed.pathname !== '/' ? parsed.pathname : '';
        return truncateLine(`${parsed.hostname}${pathPart}`, 64);
      } catch {
        return truncateLine(urlStr, 64);
      }
    }
    const query = firstString(obj, ['query', 'q']);
    if (query) return `"${truncateLine(query, 60)}"`;
    return null;
  }

  for (const val of Object.values(obj)) {
    if (typeof val === 'string' && val.trim().length > 0) {
      return truncateLine(val, 64);
    }
  }

  return null;
}

export function isReadExplorationTool(toolName: string): boolean {
  return READ_EXPLORATION_TOOLS.has(normalizeToolName(toolName));
}

function buildGroupLabel(tools: readonly MessageActivityTool[]): string {
  const allSearch = tools.every((t) => SEARCH_TOOLS.has(normalizeToolName(t.toolName)));
  if (allSearch) {
    return `Searched ${tools.length} times`;
  }
  const allFileViews = tools.every((t) => READ_VIEW_TOOLS.has(normalizeToolName(t.toolName)));
  if (allFileViews) {
    return `Explored ${tools.length} files`;
  }
  return `Explored ${tools.length} items`;
}

export function groupActivityForDisplay(
  items: readonly MessageActivityItem[],
): DisplayActivityEntry[] {
  const result: DisplayActivityEntry[] = [];
  let readBatch: MessageActivityTool[] = [];

  const flushBatch = () => {
    if (readBatch.length >= 2) {
      result.push({
        kind: 'tool_group',
        id: `group-${readBatch[0]!.id}`,
        label: buildGroupLabel(readBatch),
        tools: readBatch,
      });
    } else if (readBatch.length === 1) {
      result.push(readBatch[0]!);
    }
    readBatch = [];
  };

  for (const item of items) {
    if (
      item.kind === 'tool' &&
      item.status === 'completed' &&
      isReadExplorationTool(item.toolName)
    ) {
      readBatch.push(item);
      continue;
    }
    flushBatch();
    result.push(item);
  }

  flushBatch();
  return result;
}

export function consolidateToolEvents(toolEvents: readonly ToolEvent[]): ToolEvent[] {
  const byKey = new Map<string, ToolEvent>();
  const orderedKeys: string[] = [];

  for (const event of toolEvents) {
    const key = event.toolCallId || event.id;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, event);
      orderedKeys.push(key);
      continue;
    }

    byKey.set(key, {
      ...existing,
      toolName: event.toolName || existing.toolName,
      status: event.status,
      input: event.input !== undefined ? event.input : existing.input,
      output: event.output !== undefined ? event.output : existing.output,
      error: event.error !== undefined ? event.error : existing.error,
      durationMs: event.durationMs !== undefined ? event.durationMs : existing.durationMs,
    });
  }

  return orderedKeys.map((key) => byKey.get(key)!);
}

export function resolveMessageActivity(
  msg: Pick<MessageDto, 'activity' | 'toolEvents'>,
): MessageActivityItem[] {
  if (msg.activity && msg.activity.length > 0) {
    return msg.activity;
  }
  const consolidated = consolidateToolEvents(msg.toolEvents ?? []);
  return consolidated.map((ev) => ({
    id: `tool-${ev.toolCallId || ev.id}`,
    kind: 'tool',
    toolCallId: ev.toolCallId || ev.id,
    toolName: ev.toolName,
    status: ev.status,
    input: ev.input,
    output: ev.output,
    error: ev.error ?? null,
    durationMs: ev.durationMs ?? null,
    timestamp: ev.createdAt,
  }));
}

export function summarizeActivityStats(items: readonly MessageActivityItem[]): ActivityStats {
  let toolCount = 0;
  let failedToolCount = 0;
  let noteCount = 0;
  let thoughtCount = 0;
  let runningTool: MessageActivityTool | null = null;

  for (const item of items) {
    if (item.kind === 'tool') {
      toolCount += 1;
      if (item.status === 'failed') {
        failedToolCount += 1;
      } else if (item.status === 'started') {
        runningTool = item;
      }
    } else if (item.kind === 'note') {
      noteCount += 1;
    } else if (item.kind === 'thought') {
      thoughtCount += 1;
    }
  }

  return {
    toolCount,
    failedToolCount,
    noteCount,
    thoughtCount,
    runningTool,
  };
}
