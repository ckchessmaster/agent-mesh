import { useEffect, useRef, useState } from 'react';
import type { ToolEvent } from '@agentmesh/shared';
import {
  AlertTriangle,
  ArrowRightLeft,
  Bot,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FolderGit2,
  Layers,
  Loader2,
  MessageSquarePlus,
  Sparkles,
  User,
  Wrench,
  XCircle,
} from 'lucide-react';
import type { MessageDto, RepoDto, SessionDto } from '../api/types';
import type { LiveNotice, LiveStreamState, LiveToolCall } from '../hooks/streamReducer';
import { formatDurationMs, formatRelativeTime } from '../utils/format';
import { AttachmentPreview, ImageLightbox } from './AttachmentImage';
import { MarkdownContent } from './MarkdownContent';

export interface ChatViewProps {
  session: SessionDto | null;
  repo: RepoDto | null;
  reposCount: number;
  messages: MessageDto[];
  streamState: LiveStreamState;
  loading: boolean;
  onQuickPrompt: (prompt: string, mode?: 'interactive' | 'grill_me') => void;
  onOpenNewSession: () => void;
  onOpenNewRepo: () => void;
  onOpenBatchDispatch: () => void;
}

function formatJsonPreview(val: unknown): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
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

function ToolCallPill({
  toolName,
  status,
  input,
  output,
  error,
  durationMs,
}: {
  toolName: string;
  status: 'started' | 'completed' | 'failed';
  input?: unknown;
  output?: unknown;
  error?: string | null;
  durationMs?: number | null;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/80 text-xs">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition hover:bg-[var(--bg-subtle)]/50"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
        )}
        <Wrench className="h-3.5 w-3.5 shrink-0 text-indigo-400" />
        <span className="truncate font-mono text-[11px] font-medium text-[var(--text-primary)]">
          {toolName}
        </span>
        <span className="ml-auto inline-flex items-center gap-1.5">
          {durationMs != null && (
            <span className="text-[10px] text-[var(--text-muted)]">
              {formatDurationMs(durationMs)}
            </span>
          )}
          {status === 'started' && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
          )}
          {status === 'completed' && (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
          )}
          {status === 'failed' && <XCircle className="h-3.5 w-3.5 text-rose-400" />}
        </span>
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-[var(--border-subtle)] px-3 py-2 font-mono text-[11px]">
          {input !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Arguments
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg bg-[var(--code-bg)] p-2 text-[var(--code-text)]">
                {formatJsonPreview(input)}
              </pre>
            </div>
          )}
          {output !== undefined && (
            <div>
              <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-[var(--text-muted)]">
                Result
              </div>
              <pre className="max-h-56 overflow-auto rounded-lg bg-[var(--code-bg)] p-2 text-[var(--code-text)]">
                {formatJsonPreview(output)}
              </pre>
            </div>
          )}
          {error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2 text-rose-400">
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function NoticePill({ notice }: { notice: LiveNotice }) {
  const isFailover = notice.kind === 'failover';
  return (
    <div className="flex justify-center py-1">
      <div
        className={`inline-flex max-w-full items-center gap-2 rounded-full border px-3 py-1 text-[11px] font-medium ${
          isFailover
            ? 'border-amber-500/35 bg-amber-500/10 text-amber-400'
            : 'border-indigo-500/35 bg-indigo-500/10 text-indigo-400'
        }`}
        title={notice.detail}
      >
        {isFailover ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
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

function ThoughtAccordion({ thought, streaming }: { thought: string; streaming: boolean }) {
  const [open, setOpen] = useState(false);
  if (!thought.trim()) return null;

  return (
    <div className="mb-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/60">
      <button
        type="button"
        onClick={() => setOpen((p) => !p)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
      >
        <Brain className={`h-3.5 w-3.5 text-indigo-400 ${streaming ? 'animate-pulse' : ''}`} />
        <span>{streaming ? 'Thinking…' : 'Reasoning trace'}</span>
        {open ? (
          <ChevronDown className="ml-auto h-3.5 w-3.5" />
        ) : (
          <ChevronRight className="ml-auto h-3.5 w-3.5" />
        )}
      </button>
      {open && (
        <div className="max-h-56 overflow-auto border-t border-[var(--border-subtle)] px-3 py-2 text-xs whitespace-pre-wrap text-[var(--text-secondary)]">
          {thought}
        </div>
      )}
    </div>
  );
}

export function ChatView({
  session,
  repo,
  reposCount,
  messages,
  streamState,
  loading,
  onQuickPrompt,
  onOpenNewSession,
  onOpenNewRepo,
  onOpenBatchDispatch,
}: ChatViewProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; filename: string } | null>(
    null,
  );

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [
    messages.length,
    streamState.streamingText.length,
    streamState.liveToolCalls.length,
    streamState.notices.length,
  ]);

  if (!session) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-10">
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
            Plan with <code className="font-mono text-indigo-400">/grill-me</code>, dispatch
            parallel worktrees, fail over automatically across Antigravity, Copilot, Qwen &amp;
            OpenRouter, and ship to green CI.
          </p>

          <div className="mt-6 grid gap-3 sm:grid-cols-2">
            <button
              type="button"
              onClick={onOpenNewSession}
              className="flex items-start gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-left transition hover:border-indigo-500/50 hover:bg-[var(--bg-elevated)]"
            >
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-500/15 text-indigo-400">
                <MessageSquarePlus className="h-4 w-4" />
              </div>
              <div>
                <div className="text-sm font-semibold text-[var(--text-primary)]">
                  New Session
                </div>
                <div className="mt-0.5 text-xs text-[var(--text-secondary)]">
                  Start a chat, /grill-me discovery, or autopilot build (with or without a repo).
                </div>
              </div>
            </button>

            {reposCount === 0 ? (
              <button
                type="button"
                onClick={onOpenNewRepo}
                className="flex items-start gap-3 rounded-2xl border border-indigo-500/40 bg-indigo-500/10 p-4 text-left transition hover:bg-indigo-500/15"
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
            ) : (
              <button
                type="button"
                onClick={onOpenBatchDispatch}
                className="flex items-start gap-3 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 text-left transition hover:border-indigo-500/50 hover:bg-[var(--bg-elevated)]"
              >
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
                  <Layers className="h-4 w-4" />
                </div>
                <div>
                  <div className="text-sm font-semibold text-[var(--text-primary)]">
                    Batch Dispatch
                  </div>
                  <div className="mt-0.5 text-xs text-[var(--text-secondary)]">
                    Select GitHub issues or paste a Milestone spec to launch parallel sessions.
                  </div>
                </div>
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  const isRunning = session.status === 'running' || streamState.isStreaming;

  return (
    <div className="flex-1 overflow-y-auto px-3 py-4 sm:px-6">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        {loading && messages.length === 0 && (
          <div className="flex items-center justify-center py-12 text-sm text-[var(--text-muted)]">
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
            Loading conversation…
          </div>
        )}

        {!loading && messages.length === 0 && !isRunning && (
          <div className="my-6 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-indigo-400">
              <Sparkles className="h-3.5 w-3.5" />
              Ready on {repo?.name ?? 'repository'}
            </div>
            <p className="mt-1.5 text-sm text-[var(--text-secondary)]">
              Paste screenshots directly into the box below, switch models on the fly, or pick a
              quick starter:
            </p>
            <div className="mt-4 grid gap-2 sm:grid-cols-2">
              {[
                {
                  label: '/grill-me a new feature',
                  prompt:
                    '/grill-me Let us design a new feature together and write a clean spec.md before writing code.',
                  mode: 'grill_me' as const,
                },
                {
                  label: 'Audit & explain this repo',
                  prompt: 'Give me a concise architecture overview of this repository and highlight any rough edges.',
                  mode: 'interactive' as const,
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

        {/* Message History */}
        {messages.map((msg) => {
          const isUser = msg.role === 'user';
          const isSystem = msg.role === 'system' || msg.role === 'handoff';

          if (isSystem) {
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
              <div key={msg.id} className="flex justify-end">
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
                  </div>
                </div>
              </div>
            );
          }

          const consolidatedTools = consolidateToolEvents(msg.toolEvents);
          const hasBubbleContent = msg.content.trim().length > 0 || msg.attachments.length > 0;

          return (
            <div key={msg.id} className="flex items-start gap-2.5 sm:gap-3">
              <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-indigo-400">
                <Bot className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                  <span className="font-medium text-[var(--text-secondary)]">
                    {msg.providerId ?? 'Assistant'}
                  </span>
                  {msg.modelId && (
                    <span className="rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px]">
                      {msg.modelId}
                    </span>
                  )}
                  <span>{formatRelativeTime(msg.createdAt)}</span>
                </div>

                {consolidatedTools.length > 0 && (
                  <div className="mb-2.5 space-y-1.5">
                    {consolidatedTools.map((tool: ToolEvent) => (
                      <ToolCallPill
                        key={tool.toolCallId || tool.id}
                        toolName={tool.toolName}
                        status={tool.status}
                        input={tool.input}
                        output={tool.output}
                        error={tool.error}
                        durationMs={tool.durationMs}
                      />
                    ))}
                  </div>
                )}

                {hasBubbleContent && (
                  <div className="rounded-2xl rounded-tl-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-3 text-[var(--text-primary)] shadow-xs">
                    <MarkdownContent content={msg.content} />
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
                  </div>
                )}
              </div>
            </div>
          );
        })}

        {/* Inline Model Switch & Auto-Failover Notices */}
        {streamState.notices.map((notice) => (
          <NoticePill key={notice.id} notice={notice} />
        ))}

        {/* Live Streaming Assistant Turn */}
        {isRunning && (
          <div className="flex items-start gap-2.5 sm:gap-3">
            <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-indigo-500/40 bg-indigo-500/15 text-indigo-400">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                <span className="font-medium text-indigo-400">
                  {streamState.activeAccountId ?? session.activeProviderId ?? 'Routing turn…'}
                </span>
                {streamState.activeModel && (
                  <span className="rounded-md bg-[var(--bg-elevated)] px-1.5 py-0.5 font-mono text-[10px]">
                    {streamState.activeModel}
                  </span>
                )}
                {streamState.activeTier && (
                  <span className="rounded-md bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-400">
                    {streamState.activeTier}
                  </span>
                )}
              </div>

              <ThoughtAccordion thought={streamState.streamingThought} streaming={true} />

              {streamState.liveToolCalls.length > 0 && (
                <div className="mb-2.5 space-y-1.5">
                  {streamState.liveToolCalls.map((tool: LiveToolCall) => (
                    <ToolCallPill
                      key={tool.toolCallId}
                      toolName={tool.toolName}
                      status={tool.status}
                      input={tool.input}
                      output={tool.output}
                      error={tool.error}
                      durationMs={tool.durationMs}
                    />
                  ))}
                </div>
              )}

              <div className="rounded-2xl rounded-tl-md border border-indigo-500/30 bg-[var(--bg-surface)] px-4 py-3 text-[var(--text-primary)]">
                {streamState.streamingText ? (
                  <MarkdownContent content={streamState.streamingText} />
                ) : (
                  <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
                    <span className="inline-block h-2 w-2 animate-bounce rounded-full bg-indigo-400" />
                    <span>Working in worktree…</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Queued mid-flight steering prompts */}
        {session.queuedPrompts.length > 0 && (
          <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 px-3.5 py-2.5 text-xs text-sky-400">
            <div className="font-semibold">
              Queued steering ({session.queuedPrompts.length}) — will run next:
            </div>
            <ul className="mt-1 space-y-1 text-[11px] opacity-90">
              {session.queuedPrompts.map((qp) => (
                <li key={qp.id} className="truncate">
                  • {qp.content}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Stream Error Banner */}
        {streamState.lastError && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-400">
            <XCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{streamState.lastError}</span>
          </div>
        )}

        <div ref={bottomRef} className="h-2" />
      </div>

      <ImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
    </div>
  );
}
