import type { MessageActivityItem } from './schemas/domain.js';

export function appendActivityThought(
  activity: readonly MessageActivityItem[],
  delta: string,
  timestamp: string,
): MessageActivityItem[] {
  if (!delta) {
    return [...activity];
  }
  const last = activity[activity.length - 1];
  if (last && last.kind === 'thought') {
    return [
      ...activity.slice(0, -1),
      {
        ...last,
        text: last.text + delta,
      },
    ];
  }
  return [
    ...activity,
    {
      id: `thought-${activity.length + 1}`,
      kind: 'thought',
      text: delta,
      timestamp,
    },
  ];
}

export function demotePendingTextToNote(
  activity: readonly MessageActivityItem[],
  pendingText: string,
  timestamp: string,
): MessageActivityItem[] {
  const trimmed = pendingText.trim();
  if (!trimmed) {
    return [...activity];
  }
  return [
    ...activity,
    {
      id: `note-${activity.length + 1}`,
      kind: 'note',
      text: trimmed,
      timestamp,
    },
  ];
}

export function upsertActivityToolCall(
  activity: readonly MessageActivityItem[],
  params: {
    toolCallId: string;
    toolName: string;
    input?: unknown;
    timestamp: string;
  },
): MessageActivityItem[] {
  const existingIdx = activity.findIndex(
    (item) => item.kind === 'tool' && item.toolCallId === params.toolCallId,
  );
  if (existingIdx >= 0) {
    return activity.map((item, idx) => {
      if (idx !== existingIdx || item.kind !== 'tool') return item;
      return {
        ...item,
        toolName: params.toolName || item.toolName,
        status: 'started',
        input: params.input !== undefined ? params.input : item.input,
      };
    });
  }
  return [
    ...activity,
    {
      id: `tool-${params.toolCallId}`,
      kind: 'tool',
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      status: 'started',
      input: params.input,
      timestamp: params.timestamp,
    },
  ];
}

export function upsertActivityToolResult(
  activity: readonly MessageActivityItem[],
  params: {
    toolCallId: string;
    toolName: string;
    status: 'completed' | 'failed';
    output?: unknown;
    error?: string | null;
    durationMs?: number | null;
    timestamp: string;
  },
): MessageActivityItem[] {
  const existingIdx = activity.findIndex(
    (item) => item.kind === 'tool' && item.toolCallId === params.toolCallId,
  );
  if (existingIdx >= 0) {
    return activity.map((item, idx) => {
      if (idx !== existingIdx || item.kind !== 'tool') return item;
      return {
        ...item,
        toolName: params.toolName || item.toolName,
        status: params.status,
        output: params.output !== undefined ? params.output : item.output,
        error: params.error !== undefined ? params.error : item.error,
        durationMs: params.durationMs !== undefined ? params.durationMs : item.durationMs,
      };
    });
  }
  return [
    ...activity,
    {
      id: `tool-${params.toolCallId}`,
      kind: 'tool',
      toolCallId: params.toolCallId,
      toolName: params.toolName,
      status: params.status,
      output: params.output,
      error: params.error ?? null,
      durationMs: params.durationMs ?? null,
      timestamp: params.timestamp,
    },
  ];
}

/**
 * Separates the final assistant response from chronological working activity.
 * Any text emitted after the final tool call is the final reply; if none was emitted
 * after the last tool call, falls back to `fallbackFinalText` or the last note without duplicating it.
 */
export function finalizeTurnActivity(
  activity: readonly MessageActivityItem[],
  pendingText: string,
  fallbackFinalText?: string | null,
): { content: string; activity: MessageActivityItem[] } {
  const trailing = pendingText.trim();
  if (trailing.length > 0) {
    return {
      content: trailing,
      activity: [...activity],
    };
  }

  const fallback = fallbackFinalText?.trim() ?? '';
  if (fallback.length > 0) {
    const next = [...activity];
    let lastNoteIdx = -1;
    for (let i = next.length - 1; i >= 0; i -= 1) {
      if (next[i]?.kind === 'note') {
        lastNoteIdx = i;
        break;
      }
    }
    if (lastNoteIdx >= 0) {
      const lastNote = next[lastNoteIdx]!;
      if (lastNote.kind === 'note') {
        const lastNoteText = lastNote.text.trim();
        if (lastNoteText === fallback || fallback.startsWith(`${lastNoteText}\n`)) {
          next.splice(lastNoteIdx, 1);
        }
      }
    }
    return {
      content: fallback,
      activity: next,
    };
  }

  const next = [...activity];
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const item = next[i]!;
    if (item.kind === 'note') {
      next.splice(i, 1);
      return {
        content: item.text,
        activity: next,
      };
    }
  }

  return {
    content: '',
    activity: next,
  };
}
