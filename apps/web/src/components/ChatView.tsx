import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  MessageActivityItem,
  MessageActivityNote,
  MessageActivityThought,
  MessageActivityTool,
  RoutingTier,
  SessionMode,
} from '@agentmesh/shared';
import {
  AlertTriangle,
  ArrowRightLeft,
  Bot,
  Brain,
  Check,
  CheckCircle2,
  Copy,
  ChevronDown,
  ChevronRight,
  Eye,
  FolderGit2,
  FolderSearch,
  GitBranch,
  Globe,
  Loader2,
  Minimize2,
  MessageSquarePlus,
  Pencil,
  RotateCcw,
  Search,
  Send,
  Sparkles,
  Terminal,
  User,
  Wrench,
  X,
  XCircle,
} from 'lucide-react';
import type { MessageDto, RepoDto, SessionArtifactDto, SessionDto } from '../api/types';
import type {
  LiveMcpApproval,
  LiveNotice,
  LiveStreamState,
} from '../hooks/streamReducer';
import { McpApprovalCard } from './McpApprovalCard';
import {
  consolidateToolEvents,
  groupActivityForDisplay,
  resolveMessageActivity,
  summarizeActivityStats,
  summarizeToolInput,
  type DisplayActivityEntry,
  type DisplayActivityToolGroup,
} from '../utils/activity';
import { formatDurationMs, formatRelativeTime } from '../utils/format';
import { AttachmentPreview, ImageLightbox } from './AttachmentImage';
import { MarkdownContent } from './MarkdownContent';

export { consolidateToolEvents };

export interface ChatViewProps {
  session: SessionDto | null;
  repo: RepoDto | null;
  reposCount: number;
  messages: MessageDto[];
  artifacts?: SessionArtifactDto[];
  streamState: LiveStreamState;
  loading: boolean;
  isRunning?: boolean;
  providerNameById?: Record<string, string>;
  onQuickPrompt: (prompt: string, mode?: SessionMode) => void;
  onRetryTurn?: (tier?: RoutingTier, compact?: boolean) => Promise<void>;
  /** Interrupts the active turn and immediately runs the given queued prompt. */
  onSendQueuedPromptNow?: (promptId: string) => Promise<void>;
  /** Discards a single queued prompt (remaining items keep FIFO order). */
  onRemoveQueuedPrompt?: (promptId: string) => Promise<void>;
  onSelectSession?: (sessionId: string) => void;
  onOpenNewSession: () => void;
  onOpenNewRepo: () => void;
  /** Records a user decision on a pending MCP tool-call approval card. */
  onDecideMcpApproval?: (
    requestId: string,
    decision: import('@agentmesh/shared').McpApprovalDecision,
    reason?: string,
  ) => Promise<void>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function resolveProviderName(
  providerId: string | null | undefined,
  providerNameById?: Record<string, string>,
  fallback = 'Assistant',
): string {
  if (!providerId) return fallback;
  const friendly = providerNameById?.[providerId];
  if (friendly) return friendly;
  if (UUID_PATTERN.test(providerId)) return fallback;
  return providerId;
}

function sanitizeJsonForPreview(val: unknown): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') {
    if (val.length > 512 && /^[A-Za-z0-9+/=]+$/.test(val.slice(0, 128))) {
      return `[base64 data omitted (${val.length} chars)]`;
    }
    return val;
  }
  if (Array.isArray(val)) {
    return val.map(sanitizeJsonForPreview);
  }
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    if (rec.type === 'image' && typeof rec.data === 'string') {
      return {
        ...rec,
        data: `[image data omitted (${rec.data.length} chars)]`,
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) {
      out[k] = sanitizeJsonForPreview(v);
    }
    return out;
  }
  return val;
}

function formatJsonPreview(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(sanitizeJsonForPreview(val), null, 2);
  } catch {
    return String(val);
  }
}

function extractMcpImagesFromOutput(
  output: unknown,
): Array<{ src: string; mimeType: string }> {
  const candidates = Array.isArray(output)
    ? output
    : output &&
        typeof output === 'object' &&
        Array.isArray((output as { content?: unknown[] }).content)
      ? (output as { content: unknown[] }).content
      : [];
  const images: Array<{ src: string; mimeType: string }> = [];
  for (const item of candidates) {
    if (
      item &&
      typeof item === 'object' &&
      (item as { type?: unknown }).type === 'image' &&
      typeof (item as { data?: unknown }).data === 'string'
    ) {
      const mime =
        typeof (item as { mimeType?: unknown }).mimeType === 'string'
          ? (item as { mimeType: string }).mimeType
          : 'image/png';
      const data = (item as { data: string }).data;
      const src = data.startsWith('data:') ? data : `data:${mime};base64,${data}`;
      images.push({ src, mimeType: mime });
    }
  }
  return images;
}

function collectInlineImageSources(activity: readonly MessageActivityItem[]): Set<string> {
  const sources = new Set<string>();
  for (const item of activity) {
    if (item.kind !== 'tool') continue;
    for (const img of extractMcpImagesFromOutput(item.output)) {
      sources.add(img.src);
    }
  }
  return sources;
}

function parsePersistedNotice(msg: MessageDto): LiveNotice | null {
  if (msg.role !== 'system') return null;
  const content = msg.content.trim();
  const isFailover = content.startsWith('Auto-switched ');
  const isModelSwitch = content.startsWith('Switched model ');
  if (!isFailover && !isModelSwitch) return null;
  const sepIdx = content.indexOf(' · ');
  const summary = sepIdx >= 0 ? content.slice(0, sepIdx) : content;
  const detail = sepIdx >= 0 ? content.slice(sepIdx + 3) : undefined;
  return {
    id: msg.id,
    kind: isFailover ? 'failover' : 'model_switched',
    summary,
    detail,
    timestamp: msg.createdAt,
  };
}

function isScreenshotArtifact(artifact: SessionArtifactDto): boolean {
  return artifact.kind === 'screenshot' || artifact.content.startsWith('data:image/');
}

function deriveLiveActivity(streamState: LiveStreamState): MessageActivityItem[] {
  if (streamState.activity.length > 0) {
    return streamState.activity;
  }
  const fallback: MessageActivityItem[] = [];
  if (streamState.streamingThought.trim().length > 0) {
    fallback.push({
      id: 'live-thought',
      kind: 'thought',
      text: streamState.streamingThought,
      timestamp: streamState.turnStartedAt ?? new Date().toISOString(),
    });
  }
  for (const tc of streamState.liveToolCalls) {
    fallback.push({
      id: `tool-${tc.toolCallId}`,
      kind: 'tool',
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      status: tc.status,
      input: tc.input,
      output: tc.output,
      error: tc.error ?? null,
      durationMs: tc.durationMs ?? null,
      timestamp: tc.timestamp,
    });
  }
  return fallback;
}

function ToolIcon({ toolName }: { toolName: string }) {
  const n = toolName.trim().toLowerCase();
  if (
    n === 'bash' ||
    n === 'shell' ||
    n === 'powershell' ||
    n === 'command_execution' ||
    n === 'run_command' ||
    n === 'terminal' ||
    n === 'exec' ||
    n === 'sh'
  ) {
    return <Terminal className="h-3.5 w-3.5 shrink-0 text-indigo-700 dark:text-indigo-400" />;
  }
  if (n === 'grep' || n === 'grep_search' || n === 'search' || n === 'ripgrep' || n === 'glob' || n === 'find' || n === 'find_files') {
    return <Search className="h-3.5 w-3.5 shrink-0 text-sky-700 dark:text-sky-400" />;
  }
  if (n === 'view' || n === 'view_file' || n === 'read' || n === 'read_file' || n === 'list_dir' || n === 'ls') {
    return <Eye className="h-3.5 w-3.5 shrink-0 text-sky-700 dark:text-sky-400" />;
  }
  if (
    n === 'edit' ||
    n === 'edit_file' ||
    n === 'create' ||
    n === 'create_file' ||
    n === 'write' ||
    n === 'write_file' ||
    n === 'apply_patch' ||
    n === 'file_change'
  ) {
    return <Pencil className="h-3.5 w-3.5 shrink-0 text-amber-800 dark:text-amber-400" />;
  }
  if (n === 'web_fetch' || n === 'webfetch' || n === 'web_search' || n === 'websearch') {
    return <Globe className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" />;
  }
  return <Wrench className="h-3.5 w-3.5 shrink-0 text-indigo-700 dark:text-indigo-400" />;
}

function isSkillGetToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase();
  return (
    normalized === 'skill_get' ||
    normalized.endsWith('__skill_get') ||
    normalized.endsWith('-skill_get')
  );
}

function extractLoadedSkillName(
  tool: Pick<MessageActivityTool, 'toolName' | 'input' | 'output' | 'status'>,
): string | null {
  if (!isSkillGetToolName(tool.toolName)) return null;
  if (tool.status === 'failed') return null;

  if (tool.output && typeof tool.output === 'object') {
    const outName = (tool.output as Record<string, unknown>).name;
    if (typeof outName === 'string' && outName.trim()) {
      return outName.trim();
    }
  }
  if (typeof tool.output === 'string' && tool.output.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(tool.output) as Record<string, unknown>;
      if (typeof parsed.name === 'string' && parsed.name.trim()) {
        return parsed.name.trim();
      }
    } catch {
      // ignore non-JSON output
    }
  }
  if (tool.input && typeof tool.input === 'object') {
    const inName = (tool.input as Record<string, unknown>).name;
    if (typeof inName === 'string' && inName.trim()) {
      return inName.trim();
    }
  }
  return null;
}

function ToolCallRow({
  tool,
  compact = false,
  onOpenLightbox,
}: {
  tool: Pick<MessageActivityTool, 'toolName' | 'status' | 'input' | 'output' | 'error' | 'durationMs'>;
  compact?: boolean;
  onOpenLightbox?: (src: string, filename: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const summary = useMemo(
    () => summarizeToolInput(tool.toolName, tool.input),
    [tool.toolName, tool.input],
  );
  const loadedSkillName = useMemo(() => extractLoadedSkillName(tool), [tool]);
  const mcpImages = useMemo(() => extractMcpImagesFromOutput(tool.output), [tool.output]);
  const hasDetails =
    tool.input !== undefined || tool.output !== undefined || Boolean(tool.error);

  return (
    <div
      className={`rounded-lg border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/70 text-xs ${
        compact ? 'border-transparent bg-transparent' : ''
      }`}
    >
      <button
        type="button"
        onClick={() => hasDetails && setExpanded((prev) => !prev)}
        className={`flex w-full items-center gap-2 px-2.5 py-2 text-left transition sm:px-2 sm:py-1 ${
          hasDetails ? 'hover:bg-[var(--bg-subtle)]/50' : 'cursor-default'
        }`}
      >
        {hasDetails ? (
          expanded ? (
            <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
          )
        ) : (
          <span className="w-3 shrink-0" />
        )}
        <ToolIcon toolName={tool.toolName} />
        <span className="shrink-0 font-mono text-[11px] font-medium text-[var(--text-primary)]">
          {tool.toolName}
        </span>
        {loadedSkillName && (
          <span className="shrink-0 rounded-full border border-teal-600/35 dark:border-teal-500/35 bg-teal-500/10 px-1.5 py-0.5 text-[10px] font-medium text-teal-700 dark:text-teal-300">
            Skill: {loadedSkillName}
          </span>
        )}
        {summary && (
          <span className="min-w-0 truncate text-[11px] text-[var(--text-secondary)]">
            {summary}
          </span>
        )}
        <span className="ml-auto inline-flex shrink-0 items-center gap-1.5 pl-2">
          {tool.durationMs != null && (
            <span className="text-[10px] text-[var(--text-muted)]">
              {formatDurationMs(tool.durationMs)}
            </span>
          )}
          {tool.status === 'started' && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-700 dark:text-indigo-400" />
          )}
          {tool.status === 'completed' && (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-700 dark:text-emerald-400" />
          )}
          {tool.status === 'failed' && <XCircle className="h-3.5 w-3.5 text-rose-700 dark:text-rose-400" />}
        </span>
      </button>

      {mcpImages.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t border-[var(--border-subtle)]/50 px-3 py-2">
          {mcpImages.map((img, idx) => (
            <button
              key={`${tool.toolName}-img-${idx}`}
              type="button"
              onClick={() => onOpenLightbox?.(img.src, `${tool.toolName}-${idx + 1}.png`)}
              className="overflow-hidden rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] transition hover:border-indigo-500/60"
            >
              <img
                src={img.src}
                alt={`${tool.toolName} screenshot`}
                className="max-h-36 w-auto object-contain"
              />
            </button>
          ))}
        </div>
      )}

      {expanded && hasDetails && (
        <div className="space-y-2 border-t border-[var(--border-subtle)]/70 px-3 py-2 font-mono text-[11px]">
          {tool.input !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Arguments
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg bg-[var(--code-bg)] p-2 text-[var(--code-text)]">
                {formatJsonPreview(tool.input)}
              </pre>
            </div>
          )}
          {tool.output !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Result
              </div>
              <pre className="max-h-56 overflow-auto rounded-lg bg-[var(--code-bg)] p-2 text-[var(--code-text)]">
                {formatJsonPreview(tool.output)}
              </pre>
            </div>
          )}
          {tool.error && (
            <div className="rounded-lg border border-rose-600/35 dark:border-rose-500/30 bg-rose-500/10 p-2 text-rose-700 dark:text-rose-400">
              {tool.error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ToolGroupRow({
  group,
  onOpenLightbox,
}: {
  group: DisplayActivityToolGroup;
  onOpenLightbox?: (src: string, filename: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);

  const previewTargets = useMemo(() => {
    const labels: string[] = [];
    for (const tool of group.tools) {
      const summary = summarizeToolInput(tool.toolName, tool.input);
      if (summary) labels.push(summary);
    }
    if (labels.length === 0) return '';
    const shown = labels.slice(0, 2);
    const remaining = labels.length - shown.length;
    return remaining > 0 ? `${shown.join(', ')}, +${remaining}` : shown.join(', ');
  }, [group.tools]);

  return (
    <div className="rounded-lg border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/60 text-xs">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left transition hover:bg-[var(--bg-subtle)]/50 sm:px-2 sm:py-1"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
        )}
        <FolderSearch className="h-3.5 w-3.5 shrink-0 text-sky-700 dark:text-sky-400" />
        <span className="shrink-0 text-[11px] font-medium text-[var(--text-primary)]">
          {group.label}
        </span>
        {previewTargets && (
          <span className="min-w-0 truncate text-[11px] text-[var(--text-muted)]">
            {previewTargets}
          </span>
        )}
        <CheckCircle2 className="ml-auto h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" />
      </button>

      {expanded && (
        <div className="space-y-1 border-t border-[var(--border-subtle)]/60 px-2 py-1.5 pl-4">
          {group.tools.map((tool) => (
            <ToolCallRow key={tool.id} tool={tool} compact onOpenLightbox={onOpenLightbox} />
          ))}
        </div>
      )}
    </div>
  );
}

function ThoughtRow({ thought, streaming }: { thought: MessageActivityThought; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  if (!thought.text.trim()) return null;

  const firstLine = thought.text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  const preview =
    firstLine && firstLine.length > 72 ? `${firstLine.slice(0, 71).trimEnd()}…` : firstLine;

  return (
    <div className="rounded-lg border border-[var(--border-subtle)]/70 bg-[var(--bg-surface)]/50 text-xs">
      <button
        type="button"
        onClick={() => setOpen((p) => !p)}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]/50 hover:text-[var(--text-primary)] sm:px-2 sm:py-1"
      >
        {open ? (
          <ChevronDown className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
        ) : (
          <ChevronRight className="h-3 w-3 shrink-0 text-[var(--text-muted)]" />
        )}
        <Brain className={`h-3.5 w-3.5 shrink-0 text-indigo-700 dark:text-indigo-400 ${streaming ? 'animate-pulse' : ''}`} />
        <span className="shrink-0 font-medium">Reasoning</span>
        {!open && preview && (
          <span className="min-w-0 truncate text-[var(--text-muted)]">{preview}</span>
        )}
      </button>
      {open && (
        <div className="max-h-56 overflow-auto border-t border-[var(--border-subtle)]/70 px-3 py-2 text-xs whitespace-pre-wrap text-[var(--text-secondary)]">
          {thought.text}
        </div>
      )}
    </div>
  );
}

function NoteRow({ note }: { note: MessageActivityNote }) {
  if (!note.text.trim()) return null;
  return (
    <div className="border-l-2 border-[var(--border-strong)] py-0.5 pl-2.5 text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--text-secondary)]">
      {note.text}
    </div>
  );
}

function ActivityEntryRow({
  entry,
  streaming,
  onOpenLightbox,
}: {
  entry: DisplayActivityEntry;
  streaming: boolean;
  onOpenLightbox?: (src: string, filename: string) => void;
}) {
  if (entry.kind === 'note') return <NoteRow note={entry} />;
  if (entry.kind === 'thought') return <ThoughtRow thought={entry} streaming={streaming} />;
  if (entry.kind === 'tool_group') {
    return <ToolGroupRow group={entry} onOpenLightbox={onOpenLightbox} />;
  }
  return <ToolCallRow tool={entry} onOpenLightbox={onOpenLightbox} />;
}

export interface ActivityBlockProps {
  items: readonly MessageActivityItem[];
  streaming: boolean;
  durationMs?: number | null;
  turnStartedAt?: string | null;
  defaultExpanded?: boolean;
  onOpenLightbox?: (src: string, filename: string) => void;
}

const STREAMING_PREVIEW_LIMIT = 4;

export function ActivityBlock({
  items,
  streaming,
  durationMs,
  turnStartedAt,
  defaultExpanded = false,
  onOpenLightbox,
}: ActivityBlockProps) {
  const [viewMode, setViewMode] = useState<'collapsed' | 'preview' | 'expanded'>(() => {
    if (defaultExpanded) return 'expanded';
    return streaming ? 'preview' : 'collapsed';
  });
  const [nowMs, setNowMs] = useState(() => Date.now());
  const previewContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!streaming || !turnStartedAt) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [streaming, turnStartedAt]);

  const entries = useMemo(() => groupActivityForDisplay(items), [items]);
  const stats = useMemo(() => summarizeActivityStats(items), [items]);
  const loadedSkills = useMemo(() => {
    const seen = new Set<string>();
    const names: string[] = [];
    for (const item of items) {
      if (item.kind !== 'tool') continue;
      const skillName = extractLoadedSkillName(item);
      if (skillName && !seen.has(skillName.toLowerCase())) {
        seen.add(skillName.toLowerCase());
        names.push(skillName);
      }
    }
    return names;
  }, [items]);

  useEffect(() => {
    if (streaming && viewMode === 'preview' && previewContainerRef.current) {
      previewContainerRef.current.scrollTop = previewContainerRef.current.scrollHeight;
    }
  }, [streaming, viewMode, entries.length]);

  if (items.length === 0) return null;

  const liveElapsedMs =
    streaming && turnStartedAt
      ? Math.max(0, nowMs - new Date(turnStartedAt).getTime())
      : null;

  const effectiveDurationMs = streaming ? liveElapsedMs : durationMs ?? null;

  const runningSummary = stats.runningTool
    ? summarizeToolInput(stats.runningTool.toolName, stats.runningTool.input)
    : null;

  const summaryParts: string[] = [];
  if (streaming) {
    if (stats.toolCount === 0 && stats.thoughtCount > 0 && stats.noteCount === 0) {
      summaryParts.push('Thinking…');
    } else {
      const elapsedStr =
        effectiveDurationMs != null && effectiveDurationMs >= 1000
          ? ` ${formatDurationMs(effectiveDurationMs)}`
          : '';
      summaryParts.push(`Working…${elapsedStr}`);
    }
    if (stats.toolCount > 0) {
      summaryParts.push(`${stats.toolCount} tool ${stats.toolCount === 1 ? 'call' : 'calls'}`);
    }
    if (stats.runningTool) {
      summaryParts.push(
        runningSummary
          ? `${stats.runningTool.toolName}: ${runningSummary}`
          : stats.runningTool.toolName,
      );
    }
  } else {
    if (effectiveDurationMs != null && effectiveDurationMs > 0) {
      summaryParts.push(`Worked ${formatDurationMs(effectiveDurationMs)}`);
    }
    if (stats.toolCount > 0) {
      summaryParts.push(`${stats.toolCount} tool ${stats.toolCount === 1 ? 'call' : 'calls'}`);
    } else if (stats.thoughtCount > 0) {
      summaryParts.push('Reasoning');
    } else if (stats.noteCount > 0) {
      summaryParts.push(`${stats.noteCount} ${stats.noteCount === 1 ? 'step' : 'steps'}`);
    }
  }

  const isCollapsed = viewMode === 'collapsed';
  const isPreview = streaming && viewMode === 'preview';
  const visibleEntries = isPreview ? entries.slice(-STREAMING_PREVIEW_LIMIT) : entries;
  const hiddenCount = isPreview ? Math.max(0, entries.length - visibleEntries.length) : 0;

  const handleHeaderToggle = () => {
    if (streaming) {
      setViewMode((prev) => {
        if (prev === 'collapsed') return 'preview';
        if (prev === 'preview') return entries.length > STREAMING_PREVIEW_LIMIT ? 'expanded' : 'collapsed';
        return 'collapsed';
      });
    } else {
      setViewMode((prev) => (prev === 'collapsed' ? 'expanded' : 'collapsed'));
    }
  };

  return (
    <div className="mb-2.5 overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/70">
      <button
        type="button"
        onClick={handleHeaderToggle}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[11px] transition hover:bg-[var(--bg-subtle)]/40"
      >
        {isCollapsed ? (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        )}

        {streaming ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-indigo-700 dark:text-indigo-400" />
        ) : stats.failedToolCount > 0 ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-700 dark:text-rose-400" />
        ) : stats.toolCount > 0 ? (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-700 dark:text-emerald-400" />
        ) : (
          <Brain className="h-3.5 w-3.5 shrink-0 text-indigo-700 dark:text-indigo-400" />
        )}

        <span className="min-w-0 truncate font-medium text-[var(--text-secondary)]">
          {summaryParts.join(' · ')}
        </span>

        {loadedSkills.map((skillName) => (
          <span
            key={skillName}
            className="shrink-0 rounded-full border border-teal-600/35 dark:border-teal-500/35 bg-teal-500/10 px-1.5 py-0.5 text-[10px] font-medium text-teal-700 dark:text-teal-300"
          >
            Skill: {skillName}
          </span>
        ))}

        {stats.failedToolCount > 0 && (
          <span className="shrink-0 rounded-full bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-400">
            · {stats.failedToolCount} failed
          </span>
        )}

        {streaming && !isCollapsed && entries.length > STREAMING_PREVIEW_LIMIT && (
          <span className="ml-auto shrink-0 text-[10px] text-indigo-700 dark:text-indigo-400">
            {isPreview ? 'Expand all' : 'Collapse'}
          </span>
        )}
      </button>

      {!isCollapsed && (
        <div
          ref={previewContainerRef}
          className={`space-y-1.5 border-t border-[var(--border-subtle)]/70 px-2.5 py-2 ${
            isPreview ? 'max-h-[200px] overflow-y-auto' : ''
          }`}
        >
          {hiddenCount > 0 && (
            <button
              type="button"
              onClick={() => setViewMode('expanded')}
              className="w-full rounded-md py-0.5 text-center text-[10px] font-medium text-indigo-700 dark:text-indigo-400 transition hover:bg-indigo-500/10"
            >
              Show {hiddenCount} earlier {hiddenCount === 1 ? 'item' : 'items'}
            </button>
          )}
          {visibleEntries.map((entry) => (
            <ActivityEntryRow
              key={entry.id}
              entry={entry}
              streaming={streaming}
              onOpenLightbox={onOpenLightbox}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function MessageCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // clipboard unavailable
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      className="inline-flex shrink-0 items-center rounded-md p-0.5 transition hover:bg-[var(--bg-elevated)] hover:text-[var(--text-secondary)]"
      title="Copy message"
      aria-label="Copy message"
    >
      {copied ? (
        <Check className="h-3 w-3 text-emerald-700 dark:text-emerald-400" />
      ) : (
        <Copy className="h-3 w-3" />
      )}
    </button>
  );
}

function NoticePill({ notice }: { notice: LiveNotice }) {
  const isFailover = notice.kind === 'failover';
  const isRecovered = notice.kind === 'session_recovered';
  const isBranchRollover = notice.kind === 'branch_rolled_over';
  const toneClass = isFailover || isRecovered
    ? 'border-amber-600/35 dark:border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-400'
    : isBranchRollover
      ? 'border-emerald-600/35 dark:border-emerald-500/35 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400'
      : 'border-indigo-600/35 dark:border-indigo-500/35 bg-indigo-500/10 text-indigo-700 dark:text-indigo-400';

  return (
    <div className="flex justify-center py-1">
      <div
        className={`inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-[11px] font-medium ${toneClass}`}
        title={notice.detail}
      >
        {isFailover || isRecovered ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
        ) : isBranchRollover ? (
          <GitBranch className="h-3.5 w-3.5 shrink-0" />
        ) : (
          <ArrowRightLeft className="h-3.5 w-3.5 shrink-0" />
        )}
        <span className="truncate">{notice.summary}</span>
        {notice.detail && (
          <span className="hidden truncate text-[10px] opacity-80 sm:inline">
            · {notice.detail}
          </span>
        )}
      </div>
    </div>
  );
}

export function ChatView({
  session,
  repo,
  reposCount,
  messages,
  artifacts = [],
  streamState,
  loading,
  isRunning: isRunningProp,
  providerNameById,
  onQuickPrompt,
  onRetryTurn,
  onSendQueuedPromptNow,
  onRemoveQueuedPrompt,
  onSelectSession,
  onOpenNewSession,
  onOpenNewRepo,
  onDecideMcpApproval,
}: ChatViewProps) {
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const shouldAutoScrollRef = useRef(true);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; filename: string } | null>(
    null,
  );
  const [retryingTier, setRetryingTier] = useState<string | null>(null);
  const [queuedPromptBusyId, setQueuedPromptBusyId] = useState<string | null>(null);

  const handleScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    shouldAutoScrollRef.current = distanceFromBottom < 96;
  };

  useEffect(() => {
    shouldAutoScrollRef.current = true;
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [session?.id]);

  // Direct scroll assignment during streaming prevents continuously restarting
  // smooth-scroll compositor animations on every token burst.
  useEffect(() => {
    if (!shouldAutoScrollRef.current) return;
    const el = scrollContainerRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    streamState.streamingText.length,
    streamState.liveToolCalls.length,
    streamState.activity.length,
    streamState.notices.length,
  ]);

  useEffect(() => {
    if (!shouldAutoScrollRef.current) return;
    if (streamState.isStreaming) {
      const el = scrollContainerRef.current;
      if (el) el.scrollTop = el.scrollHeight;
      return;
    }
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages.length, streamState.isStreaming]);

  const isRunning =
    isRunningProp ?? Boolean(session?.status === 'running' || streamState.isStreaming);
  const completedAlreadyRendered = useMemo(
    () =>
      Boolean(streamState.completedMessageId) &&
      messages.some((m) => m.id === streamState.completedMessageId),
    [messages, streamState.completedMessageId],
  );
  const showLiveStreamingBubble = isRunning && !completedAlreadyRendered;
  const liveActivity = useMemo(() => deriveLiveActivity(streamState), [streamState]);
  const liveInlineImageSources = useMemo(
    () => collectInlineImageSources(liveActivity),
    [liveActivity],
  );

  const persistedNoticeSummaries = useMemo(() => {
    const summaries = new Set<string>();
    for (const msg of messages) {
      const parsed = parsePersistedNotice(msg);
      if (parsed) {
        summaries.add(parsed.summary);
      } else if (msg.role === 'system') {
        const trimmed = msg.content.trim();
        const sepIdx = trimmed.indexOf(' · ');
        summaries.add(sepIdx >= 0 ? trimmed.slice(0, sepIdx) : trimmed);
        summaries.add(trimmed);
      }
    }
    return summaries;
  }, [messages]);

  type TimelineEntry =
    | { kind: 'message'; id: string; sortMs: number; order: number; message: MessageDto }
    | { kind: 'notice'; id: string; sortMs: number; order: number; notice: LiveNotice }
    | { kind: 'approval'; id: string; sortMs: number; order: number; approval: LiveMcpApproval };

  const timelineEntries = useMemo<TimelineEntry[]>(() => {
    const unpersistedNotices = streamState.notices.filter(
      (notice) => !persistedNoticeSummaries.has(notice.summary),
    );
    return [
      ...messages.map((message, idx) => ({
        kind: 'message' as const,
        id: message.id,
        sortMs: Date.parse(message.createdAt) || 0,
        order: idx,
        message,
      })),
      ...unpersistedNotices.map((notice, idx) => ({
        kind: 'notice' as const,
        id: `live-notice-${notice.id}`,
        sortMs: Date.parse(notice.timestamp) || 0,
        order: messages.length + idx,
        notice,
      })),
      ...streamState.mcpApprovals.map((approval, idx) => ({
        kind: 'approval' as const,
        id: `live-approval-${approval.requestId}`,
        sortMs: Date.parse(approval.timestamp) || 0,
        order: messages.length + unpersistedNotices.length + idx,
        approval,
      })),
    ].sort((a, b) => (a.sortMs !== b.sortMs ? a.sortMs - b.sortMs : a.order - b.order));
  }, [messages, persistedNoticeSummaries, streamState.notices, streamState.mcpApprovals]);

  const { screenshotsByMessageId, liveScreenshots } = useMemo(() => {
    const assistantMessages = messages
      .filter((m) => m.role === 'assistant')
      .map((m) => ({ msg: m, timeMs: Date.parse(m.createdAt) || 0 }))
      .sort((a, b) => a.timeMs - b.timeMs);

    const screenshotArtifacts = artifacts.filter(isScreenshotArtifact);
    const byMsg = new Map<string, SessionArtifactDto[]>();
    const liveShots: SessionArtifactDto[] = [];
    const inlineSourcesByMsgId = new Map<string, Set<string>>();
    const turnStartMs = streamState.turnStartedAt ? Date.parse(streamState.turnStartedAt) || 0 : 0;

    for (const shot of screenshotArtifacts) {
      const shotMs = Date.parse(shot.updatedAt) || 0;
      if (showLiveStreamingBubble && turnStartMs > 0 && shotMs >= turnStartMs) {
        liveShots.push(shot);
        continue;
      }
      const owner =
        assistantMessages.find((entry) => entry.timeMs >= shotMs) ??
        assistantMessages[assistantMessages.length - 1];
      if (!owner) continue;
      let inlineSources = inlineSourcesByMsgId.get(owner.msg.id);
      if (!inlineSources) {
        inlineSources = collectInlineImageSources(resolveMessageActivity(owner.msg));
        inlineSourcesByMsgId.set(owner.msg.id, inlineSources);
      }
      if (inlineSources.has(shot.content)) continue;
      const list = byMsg.get(owner.msg.id) ?? [];
      list.push(shot);
      byMsg.set(owner.msg.id, list);
    }

    return { screenshotsByMessageId: byMsg, liveScreenshots: liveShots };
  }, [artifacts, messages, showLiveStreamingBubble, streamState.turnStartedAt]);

  if (!session) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto overscroll-contain px-4 py-10">
        <div className="w-full max-w-xl text-center">
          <img
            src="/icon.svg"
            alt="AgentMesh"
            className="mx-auto mb-4 h-14 w-14 rounded-2xl shadow-lg"
          />
          <h2 className="text-xl font-semibold tracking-tight text-[var(--text-primary)] sm:text-2xl">
            Zero-ceremony AI coding, everywhere
          </h2>
          <p className="mt-2 text-sm text-[var(--text-secondary)]">
            Design in <span className="font-medium text-amber-800 dark:text-amber-400">Plan</span> (grill-me) mode,
            run quick tasks in <span className="font-medium text-emerald-700 dark:text-emerald-400">Chat</span>, fail over
            automatically across Antigravity, Copilot, Qwen &amp; OpenRouter, and ship to green CI.
          </p>

          <div className={`mt-6 grid gap-3 ${reposCount === 0 ? 'sm:grid-cols-2' : ''}`}>
            <button
              type="button"
              onClick={onOpenNewSession}
              className="flex items-start gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-left transition hover:border-indigo-500/50 hover:bg-[var(--bg-elevated)]"
            >
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-700 dark:text-indigo-400">
                <MessageSquarePlus className="h-4 w-4" />
              </div>
              <div>
                <div className="text-sm font-semibold text-[var(--text-primary)]">
                  New Session
                </div>
                <div className="mt-0.5 text-xs text-[var(--text-secondary)]">
                  Start a read-only Plan interview or a quick Chat session (with or without a repo).
                </div>
              </div>
            </button>

            {reposCount === 0 && (
              <button
                type="button"
                onClick={onOpenNewRepo}
                className="flex items-start gap-3 rounded-2xl border border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-500/10 p-4 text-left transition hover:bg-indigo-500/15"
              >
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white">
                  <FolderGit2 className="h-4 w-4" />
                </div>
                <div>
                  <div className="text-sm font-semibold text-[var(--text-primary)]">
                    Register a repository
                  </div>
                  <div className="mt-0.5 text-xs text-[var(--text-secondary)]">
                    Add a git clone URL, default branch, GitHub PAT, and K8s namespaces.
                  </div>
                </div>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={scrollContainerRef}
      onScroll={handleScroll}
      className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-3 py-4 sm:px-6"
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        {session.sessionKind === 'pr_review' && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-indigo-500/35 bg-indigo-500/10 px-3.5 py-2 text-xs text-indigo-700 dark:text-indigo-300">
            <div className="flex items-center gap-2">
              <Eye className="h-4 w-4 shrink-0" />
              <span>
                Read-only automated PR review session
              </span>
            </div>
            {session.parentSessionId && onSelectSession && (
              <button
                type="button"
                onClick={() => onSelectSession(session.parentSessionId!)}
                className="inline-flex items-center gap-1 rounded-lg border border-indigo-500/40 bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-indigo-700 dark:text-indigo-300 transition hover:bg-[var(--bg-elevated)]"
              >
                ← Back to parent session
              </button>
            )}
          </div>
        )}

        {loading && messages.length === 0 && (
          <div className="flex items-center justify-center py-12 text-sm text-[var(--text-muted)]">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading conversation…
          </div>
        )}

        {!loading && messages.length === 0 && !isRunning && (
          <div className="my-4 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 sm:my-6 sm:p-5">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-indigo-700 dark:text-indigo-400">
              <Sparkles className="h-3.5 w-3.5" />
              Ready on {repo?.name ?? 'repository'}
            </div>
            <p className="mt-1.5 text-sm text-[var(--text-secondary)]">
              Start in <span className="font-medium text-amber-800 dark:text-amber-400">Plan</span> mode to grill
              requirements and design safely, or switch to{' '}
              <span className="font-medium text-emerald-700 dark:text-emerald-400">Chat</span> for quick edits and
              builds:
            </p>
            <div className="mt-4 grid gap-2 sm:grid-cols-2">
              {[
                {
                  label: 'Plan & /grill-me a feature',
                  prompt:
                    '/grill-me Let us design a new feature together and write a clean spec.md before writing code.',
                  mode: 'grill_me' as const,
                },
                {
                  label: 'Audit & explain this repo',
                  prompt:
                    'Give me a concise architecture overview of this repository and highlight any rough edges.',
                  mode: 'grill_me' as const,
                },
              ].map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  onClick={() => onQuickPrompt(starter.prompt, starter.mode)}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-2.5 text-left text-xs font-medium text-[var(--text-primary)] transition hover:border-indigo-500/50 hover:bg-[var(--bg-subtle)]"
                >
                  {starter.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Chronological Message & Notice Timeline */}
        {timelineEntries.map((entry) => {
          if (entry.kind === 'notice') {
            return <NoticePill key={entry.id} notice={entry.notice} />;
          }

          if (entry.kind === 'approval') {
            return (
              <McpApprovalCard
                key={entry.id}
                approval={entry.approval}
                {...(onDecideMcpApproval ? { onDecide: onDecideMcpApproval } : {})}
              />
            );
          }

          const msg = entry.message;
          const isUser = msg.role === 'user';
          const isSystem = msg.role === 'system' || msg.role === 'handoff';

          if (isSystem) {
            const parsedNotice = parsePersistedNotice(msg);
            if (parsedNotice) {
              return <NoticePill key={msg.id} notice={parsedNotice} />;
            }
            return (
              <div key={msg.id} className="flex justify-center">
                <div className="max-w-xl rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs text-[var(--text-secondary)]">
                  <MarkdownContent content={msg.content} />
                </div>
              </div>
            );
          }

          if (isUser) {
            return (
              <div key={msg.id} className="am-chat-row-deferred flex justify-end">
                <div className="max-w-[88%] sm:max-w-[78%]">
                  <div className="rounded-2xl rounded-br-md bg-indigo-600 px-4 py-2.5 text-sm text-white shadow-sm">
                    {msg.attachments.length > 0 && (
                      <div className="mb-2 flex flex-wrap gap-2">
                        {msg.attachments.map((att) => (
                          <AttachmentPreview
                            key={att.id}
                            attachment={att}
                            onOpenLightbox={(src, filename) =>
                              setLightboxImage({ src, filename })
                            }
                          />
                        ))}
                      </div>
                    )}
                    <div className="whitespace-pre-wrap break-words leading-relaxed">
                      {msg.content}
                    </div>
                  </div>
                  <div className="mt-1 flex items-center justify-end gap-1.5 pr-1 text-[10px] text-[var(--text-muted)]">
                    <User className="h-3 w-3" />
                    <span>{formatRelativeTime(msg.createdAt)}</span>
                    <MessageCopyButton text={msg.content} />
                  </div>
                </div>
              </div>
            );
          }

          const messageActivity = resolveMessageActivity(msg);
          const turnScreenshots = screenshotsByMessageId.get(msg.id) ?? [];
          const hasBubbleContent =
            msg.content.trim().length > 0 ||
            msg.attachments.length > 0 ||
            turnScreenshots.length > 0;
          const providerLabel = resolveProviderName(msg.providerId, providerNameById, 'Assistant');

          return (
            <div key={msg.id} className="am-chat-row-deferred flex items-start gap-2 sm:gap-3">
              <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-indigo-700 dark:text-indigo-400">
                <Bot className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                  <span className="font-medium text-[var(--text-secondary)]">
                    {providerLabel}
                  </span>
                  {msg.modelId && (
                    <span className="rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px]">
                      {msg.modelId}
                    </span>
                  )}
                  <span>{formatRelativeTime(msg.createdAt)}</span>
                  <MessageCopyButton text={msg.content} />
                </div>

                <ActivityBlock
                  items={messageActivity}
                  streaming={false}
                  durationMs={msg.turnDurationMs}
                  onOpenLightbox={(src, filename) => setLightboxImage({ src, filename })}
                />

                {hasBubbleContent && (
                  <div className="rounded-2xl rounded-tl-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-[var(--text-primary)] shadow-xs">
                    {msg.content.trim().length > 0 && <MarkdownContent content={msg.content} />}
                    {msg.attachments.length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {msg.attachments.map((att) => (
                          <AttachmentPreview
                            key={att.id}
                            attachment={att}
                            onOpenLightbox={(src, filename) =>
                              setLightboxImage({ src, filename })
                            }
                          />
                        ))}
                      </div>
                    )}
                    {turnScreenshots.length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-2">
                        {turnScreenshots.map((shot) => (
                          <button
                            key={shot.id}
                            type="button"
                            onClick={() =>
                              setLightboxImage({ src: shot.content, filename: shot.name })
                            }
                            className="group overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-left transition hover:border-indigo-500/60"
                            title={shot.name}
                          >
                            <img
                              src={shot.content}
                              alt={shot.name}
                              loading="lazy"
                              decoding="async"
                              className="h-28 w-44 object-cover"
                            />
                            <div className="max-w-[176px] truncate px-2 py-1 font-mono text-[10px] text-[var(--text-secondary)]">
                              {shot.name}
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {/* Live Streaming Assistant Turn */}
        {showLiveStreamingBubble && (
          <div className="flex items-start gap-2 sm:gap-3">
            <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-indigo-600/40 dark:border-indigo-500/40 bg-indigo-500/15 text-indigo-700 dark:text-indigo-400">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                <span className="font-medium text-indigo-700 dark:text-indigo-400">
                  {resolveProviderName(
                    streamState.activeAccountId ?? session.activeProviderId,
                    providerNameById,
                    'Routing turn…',
                  )}
                </span>
                {streamState.activeModel && (
                  <span className="rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px]">
                    {streamState.activeModel}
                  </span>
                )}
                {streamState.activeTier && (
                  <span className="rounded-md bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-400">
                    {streamState.activeTier}
                  </span>
                )}
              </div>

              <ActivityBlock
                items={liveActivity}
                streaming={true}
                turnStartedAt={streamState.turnStartedAt}
                onOpenLightbox={(src, filename) => setLightboxImage({ src, filename })}
              />

              <div className="rounded-2xl rounded-tl-md border border-indigo-600/35 dark:border-indigo-500/30 bg-[var(--bg-surface)] px-4 py-3 text-[var(--text-primary)]">
                {streamState.streamingText ? (
                  <MarkdownContent content={streamState.streamingText} />
                ) : (
                  <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                    <span className="inline-block h-2 w-2 motion-safe:animate-bounce rounded-full bg-indigo-400" />
                    <span>Working in worktree…</span>
                  </div>
                )}
                {liveScreenshots.length > 0 && (
                  <div className="mt-3 flex flex-wrap gap-2">
                    {liveScreenshots
                      .filter((shot) => !liveInlineImageSources.has(shot.content))
                      .map((shot) => (
                        <button
                          key={shot.id}
                          type="button"
                          onClick={() =>
                            setLightboxImage({ src: shot.content, filename: shot.name })
                          }
                          className="group overflow-hidden rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] text-left transition hover:border-indigo-500/60"
                          title={shot.name}
                        >
                          <img
                            src={shot.content}
                            alt={shot.name}
                            loading="lazy"
                            decoding="async"
                            className="h-28 w-44 object-cover"
                          />
                          <div className="max-w-[176px] truncate px-2 py-1 font-mono text-[10px] text-[var(--text-secondary)]">
                            {shot.name}
                          </div>
                        </button>
                      ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Queued mid-flight steering prompts */}
        {session.queuedPrompts.length > 0 && (
          <div className="rounded-xl border border-sky-600/35 dark:border-sky-500/30 bg-sky-500/10 px-3.5 py-2.5 text-xs text-sky-700 dark:text-sky-400">
            <div className="font-semibold">
              Queued steering ({session.queuedPrompts.length}) — will run next:
            </div>
            <ul className="mt-1.5 space-y-1.5">
              {session.queuedPrompts.map((qp) => (
                <li
                  key={qp.id}
                  className="flex items-center gap-2 rounded-lg border border-sky-600/35 dark:border-sky-500/20 bg-[var(--bg-surface)]/60 px-2 py-1.5"
                >
                  <span className="min-w-0 flex-1 truncate text-[11px] opacity-90" title={qp.content}>
                    {qp.content}
                  </span>
                  {onSendQueuedPromptNow && (
                    <button
                      type="button"
                      disabled={queuedPromptBusyId !== null}
                      onClick={() => {
                        setQueuedPromptBusyId(qp.id);
                        void onSendQueuedPromptNow(qp.id).finally(() =>
                          setQueuedPromptBusyId(null),
                        );
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-sky-600/40 dark:border-sky-500/40 bg-sky-500/15 px-2 py-0.5 text-[10px] font-semibold text-sky-700 dark:text-sky-300 transition hover:bg-sky-500/25 disabled:opacity-50"
                      title="Stop the current turn and run this prompt immediately"
                    >
                      {queuedPromptBusyId === qp.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Send className="h-3 w-3" />
                      )}
                      Send now
                    </button>
                  )}
                  {onRemoveQueuedPrompt && (
                    <button
                      type="button"
                      disabled={queuedPromptBusyId !== null}
                      onClick={() => {
                        setQueuedPromptBusyId(qp.id);
                        void onRemoveQueuedPrompt(qp.id).finally(() =>
                          setQueuedPromptBusyId(null),
                        );
                      }}
                      className="inline-flex shrink-0 items-center rounded-md p-1 text-sky-700 dark:text-sky-400/70 transition hover:bg-rose-500/15 hover:text-rose-700 dark:hover:text-rose-400 disabled:opacity-50"
                      title="Discard this queued prompt"
                      aria-label="Discard queued prompt"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Stream Error Banner */}
        {(streamState.lastError || (session.status === 'error' && !isRunning)) && (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-rose-600/35 dark:border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-400">
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span className="min-w-0 break-words">
                {streamState.lastError ?? 'Last turn failed.'}
              </span>
            </div>
            {onRetryTurn &&
              !isRunning &&
              messages.some((m) => m.role === 'user') && (
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={retryingTier !== null}
                    onClick={async () => {
                      setRetryingTier('default');
                      try {
                        await onRetryTurn();
                      } finally {
                        setRetryingTier(null);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-600/40 dark:border-rose-500/40 bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                  >
                    <RotateCcw
                      className={`h-3 w-3 ${retryingTier === 'default' ? 'animate-spin' : ''}`}
                    />
                    Retry
                  </button>
                  <button
                    type="button"
                    disabled={retryingTier !== null}
                    onClick={async () => {
                      setRetryingTier('compact');
                      try {
                        await onRetryTurn(undefined, true);
                      } finally {
                        setRetryingTier(null);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-600/40 dark:border-rose-500/40 bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--bg-elevated)] disabled:opacity-50"
                    title="Drop the oversized native session and retry from a compact handoff brief"
                  >
                    <Minimize2
                      className={`h-3 w-3 ${retryingTier === 'compact' ? 'animate-spin' : ''}`}
                    />
                    Compact &amp; Retry
                  </button>
                  <button
                    type="button"
                    disabled={retryingTier !== null}
                    onClick={async () => {
                      setRetryingTier('high');
                      try {
                        await onRetryTurn('high');
                      } finally {
                        setRetryingTier(null);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-indigo-500 disabled:opacity-50"
                  >
                    {retryingTier === 'high' ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                    Retry on High
                  </button>
                </div>
              )}
          </div>
        )}

        <div ref={bottomRef} className="h-2" />
      </div>

      <ImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
    </div>
  );
}
