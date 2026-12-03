import type { ScheduleWindow } from '@agentmesh/shared';

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return '';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 15) return 'just now';
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 7) return `${diffDay}d ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(Math.round(count));
}

export function formatUsd(amount: number | null | undefined): string {
  if (amount == null || Number.isNaN(amount)) return '—';
  if (amount > 0 && amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms == null || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

export function formatCooldownRemaining(cooldownUntil: string | null | undefined, nowMs = Date.now()): string | null {
  if (!cooldownUntil) return null;
  const target = new Date(cooldownUntil).getTime();
  if (Number.isNaN(target)) return null;
  const remainingSec = Math.ceil((target - nowMs) / 1000);
  if (remainingSec <= 0) return null;
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ${mins % 60}m`;
  }
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function formatQuotaReset(
  resetsAt: string | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (!resetsAt) return null;
  const target = new Date(resetsAt).getTime();
  if (Number.isNaN(target)) return null;
  const diffSec = Math.ceil((target - nowMs) / 1000);
  if (diffSec <= 0) return 'resets soon';
  const diffMin = Math.ceil(diffSec / 60);
  if (diffMin < 60) return `resets in ${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  const remMin = diffMin % 60;
  if (diffHr < 48) {
    return remMin > 0 ? `resets in ${diffHr}h ${remMin}m` : `resets in ${diffHr}h`;
  }
  const diffDays = Math.floor(diffHr / 24);
  if (diffDays <= 7) {
    return `resets in ${diffDays}d`;
  }
  return `resets ${new Date(target).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatScheduleWindow(win: ScheduleWindow): string {
  const sortedDays = [...new Set(win.daysOfWeek)].sort((a, b) => a - b);
  let dayPart: string;
  if (
    sortedDays.length === 5 &&
    sortedDays[0] === 1 &&
    sortedDays[4] === 5
  ) {
    dayPart = 'Mon–Fri';
  } else if (sortedDays.length === 7) {
    dayPart = 'Daily';
  } else {
    dayPart = sortedDays.map((d) => DAY_NAMES[d] ?? String(d)).join(', ');
  }
  const start = `${pad2(win.startHour)}:${pad2(win.startMinute ?? 0)}`;
  const end = `${pad2(win.endHour)}:${pad2(win.endMinute ?? 0)}`;
  return `${dayPart} ${start}–${end}${win.timezone && win.timezone !== 'UTC' ? ` ${win.timezone}` : ''}`;
}

export function parseMilestoneTasksPreview(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const tasks: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const headingMatch = /^#{2,3}\s+(.+)$/.exec(trimmed);
    if (headingMatch?.[1]) {
      tasks.push(headingMatch[1].trim());
      continue;
    }
    const bulletMatch = /^[-*]\s+(?:\[[ xX]\]\s+)?(.+)$/.exec(trimmed);
    if (bulletMatch?.[1] && tasks.length < 50) {
      tasks.push(bulletMatch[1].trim());
    }
  }
  return tasks;
}
