import type { ContextBreakdown as ContextBreakdownData, ContextBreakdownItem } from '@agentmesh/shared';
import { formatContextTokens } from '../utils/context-usage';

export const CONTEXT_BREAKDOWN_COLORS: Record<string, string> = {
  system_prompt: 'bg-slate-500 dark:bg-slate-400',
  system_tools: 'bg-indigo-500 dark:bg-indigo-400',
  mcp_tools: 'bg-violet-500 dark:bg-violet-400',
  repo_instructions: 'bg-sky-500 dark:bg-sky-400',
  memory: 'bg-emerald-500 dark:bg-emerald-400',
  skills: 'bg-amber-500 dark:bg-amber-400',
  project_context: 'bg-cyan-500 dark:bg-cyan-400',
  messages: 'bg-blue-500 dark:bg-blue-400',
  reasoning: 'bg-fuchsia-500 dark:bg-fuchsia-400',
  tool_io: 'bg-orange-500 dark:bg-orange-400',
  unattributed: 'bg-slate-500 dark:bg-slate-400',
  buffer: 'bg-zinc-500',
};

export function getContextBreakdownDisplay(
  breakdown: ContextBreakdownData | null | undefined,
  currentContextTokens: number,
  contextWindowTokens: number | null | undefined,
): {
  items: ContextBreakdownItem[];
  denominator: number;
} {
  const items = (breakdown?.items ?? []).filter((item) => item.tokens > 0);
  const sum = items.reduce((acc, item) => acc + item.tokens, 0);
  const denominator =
    contextWindowTokens && contextWindowTokens > 0
      ? contextWindowTokens
      : Math.max(1, currentContextTokens, sum);
  return { items, denominator };
}

export function ContextBreakdownBar({
  items,
  denominator,
  trackClassName,
}: {
  items: readonly ContextBreakdownItem[];
  denominator: number;
  trackClassName: string;
}) {
  return (
    <div
      className={`flex w-full overflow-hidden rounded-full ${trackClassName}`}
      data-testid="context-breakdown-bar"
    >
      {items.map((item) => {
        const pct = Math.max(0.5, (item.tokens / denominator) * 100);
        const colorClass = CONTEXT_BREAKDOWN_COLORS[item.key] ?? 'bg-slate-400';
        const title = `${item.label}: ${formatContextTokens(item.tokens)}${item.detail ? ` (${item.detail})` : ''}`;
        return (
          <div
            key={item.key}
            className={`h-full ${colorClass} transition-all`}
            style={{ width: `${Math.min(100, pct)}%` }}
            title={title}
          />
        );
      })}
    </div>
  );
}

export function ContextBreakdownList({
  breakdown,
  items,
  denominator,
  className = '',
}: {
  breakdown: ContextBreakdownData | null;
  items: readonly ContextBreakdownItem[];
  denominator: number;
  className?: string;
}) {
  return (
    <div
      className={`space-y-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 p-2 ${className}`.trim()}
      data-testid="context-breakdown-list"
    >
      <div className="flex items-center justify-between pb-0.5 text-[10px] text-[var(--text-muted)]">
        <span>Breakdown</span>
        <span
          className="rounded bg-[var(--bg-elevated)] px-1.5 py-0.5 text-[9px] font-medium uppercase tracking-wide text-[var(--text-secondary)]"
          title={
            breakdown?.source === 'native'
              ? 'Exact breakdown reported by harness /context'
              : 'Estimated from prompt segments (~4 chars/token)'
          }
        >
          {breakdown?.source === 'native' ? 'exact' : 'est.'}
        </span>
      </div>
      {items.map((item) => {
        const colorClass = CONTEXT_BREAKDOWN_COLORS[item.key] ?? 'bg-slate-400';
        const pct = Math.round((item.tokens / denominator) * 100);
        return (
          <div
            key={item.key}
            className="flex items-center justify-between gap-2 text-[10px]"
            title={item.detail ?? item.label}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              <span className={`h-2 w-2 shrink-0 rounded-full ${colorClass}`} />
              <span className="truncate text-[var(--text-secondary)]">{item.label}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 font-mono text-[var(--text-primary)]">
              <span>{formatContextTokens(item.tokens)}</span>
              <span className="w-7 text-right text-[var(--text-muted)]">{pct}%</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}
