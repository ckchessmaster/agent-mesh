import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ContextBreakdown,
  ContextBreakdownCategoryKey,
  ContextBreakdownItem,
  HarnessType,
  SkillInfo,
} from '@agentmesh/shared';
import { execInProcessGroup } from '../process/kill-tree.js';

const CHARS_PER_TOKEN = 4;
const DEFAULT_NATIVE_PROBE_TIMEOUT_MS = 5_000;

const REPO_INSTRUCTION_CANDIDATES = [
  'AGENTS.md',
  'CLAUDE.md',
  '.github/copilot-instructions.md',
  'GEMINI.md',
] as const;

export interface RepoInstructionFileStat {
  name: string;
  chars: number;
}

export function charsToEstimatedTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/**
 * Parses token strings like `3.2k`, `15,100`, `850`, `1.2M`, `45.0k tokens`.
 */
export function parseTokenCount(raw: string): number | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/,/g, '')
    .replace(/\s*tokens?$/, '')
    .trim();
  const match = /^(\d+(?:\.\d+)?)\s*([km])?$/.exec(cleaned);
  if (!match) return null;
  const num = Number.parseFloat(match[1]!);
  if (!Number.isFinite(num) || num < 0) return null;
  const suffix = match[2];
  if (suffix === 'k') return Math.round(num * 1_000);
  if (suffix === 'm') return Math.round(num * 1_000_000);
  return Math.round(num);
}

interface MappedCategory {
  key: ContextBreakdownCategoryKey;
  label: string;
}

function mapClaudeCategoryName(rawName: string): MappedCategory | 'skip' | null {
  const norm = rawName
    .replace(/[*_`⛁⛀⛶]/g, '')
    .trim()
    .toLowerCase();

  if (
    !norm ||
    norm === 'category' ||
    norm === 'free space' ||
    norm === 'available' ||
    norm === 'total' ||
    norm.startsWith('---')
  ) {
    return 'skip';
  }

  if (norm.includes('system prompt')) {
    return { key: 'system_prompt', label: 'System Prompt' };
  }
  if (norm.includes('system tools') || norm.includes('built-in tools')) {
    return { key: 'system_tools', label: 'Built-in Tools' };
  }
  if (norm.includes('mcp')) {
    return { key: 'mcp_tools', label: 'MCP Tools' };
  }
  if (norm.includes('memory')) {
    return { key: 'repo_instructions', label: 'Memory & Instructions' };
  }
  if (norm.includes('skill')) {
    return { key: 'skills', label: 'Skills' };
  }
  if (norm.includes('custom agent') || norm === 'agents') {
    return { key: 'project_context', label: 'Custom Agents' };
  }
  if (norm.includes('message')) {
    return { key: 'messages', label: 'Messages' };
  }
  if (norm.includes('buffer') || norm.includes('autocompact')) {
    return { key: 'buffer', label: 'Autocompact Buffer' };
  }
  return null;
}

/**
 * Parses Markdown output from `claude -p "/context" --resume <id>` into a
 * structured `ContextBreakdown`. Returns `null` if no category rows are recognized.
 */
export function parseClaudeContextMarkdown(md: string): ContextBreakdown | null {
  if (!md || !md.trim()) return null;

  const byKey = new Map<ContextBreakdownCategoryKey, ContextBreakdownItem>();
  const addItem = (mapped: MappedCategory, tokens: number, detail?: string) => {
    if (tokens <= 0) return;
    const existing = byKey.get(mapped.key);
    if (existing) {
      existing.tokens += tokens;
      if (detail) {
        existing.detail = existing.detail ? `${existing.detail}, ${detail}` : detail;
      }
    } else {
      byKey.set(mapped.key, {
        key: mapped.key,
        label: mapped.label,
        tokens,
        ...(detail ? { detail } : {}),
      });
    }
  };

  let currentSection: string | null = null;
  const sectionDetails = new Map<ContextBreakdownCategoryKey, string[]>();

  const lines = md.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Track subheadings like `### MCP tools` or `### Skills` for tooltip details
    const headingMatch = /^#{1,4}\s+(.+)$/.exec(line);
    if (headingMatch) {
      currentSection = headingMatch[1]!.trim().toLowerCase();
      continue;
    }

    // Markdown table row: | System prompt | 3.2k | 1.6% |
    if (line.startsWith('|')) {
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim());
      if (cells.length >= 2) {
        const first = cells[0]!;
        if (/^[-:]+$/.test(first)) continue;

        // If we're inside a specific sub-table (e.g., MCP tools / Skills / Memory files),
        // collect item names for tooltip details rather than double-counting.
        if (
          currentSection &&
          (currentSection.includes('mcp') ||
            currentSection.includes('skill') ||
            currentSection.includes('memory'))
        ) {
          const lowerFirst = first.toLowerCase();
          if (
            lowerFirst !== 'tool' &&
            lowerFirst !== 'name' &&
            lowerFirst !== 'skill' &&
            lowerFirst !== 'file' &&
            lowerFirst !== 'server' &&
            lowerFirst !== 'category'
          ) {
            const targetKey: ContextBreakdownCategoryKey = currentSection.includes('mcp')
              ? 'mcp_tools'
              : currentSection.includes('skill')
                ? 'skills'
                : 'repo_instructions';
            const list = sectionDetails.get(targetKey) ?? [];
            if (list.length < 8) list.push(first.replace(/[`*]/g, ''));
            sectionDetails.set(targetKey, list);
          }
          if (!currentSection.includes('categor')) {
            continue;
          }
        }

        const mapped = mapClaudeCategoryName(first);
        if (mapped && mapped !== 'skip') {
          const tokens = parseTokenCount(cells[1]!);
          if (tokens !== null) {
            addItem(mapped, tokens);
          }
        }
      }
      continue;
    }

    // Inline format: `⛁ System prompt: 3.2k tokens (1.6%)` or `- System prompt: 3.2k`
    const inlineMatch = /^[-*•⛁⛀⛶\s]*([^:]+):\s*([\d.,]+\s*[km]?(?:\s*tokens?)?)/i.exec(
      line,
    );
    if (inlineMatch) {
      const mapped = mapClaudeCategoryName(inlineMatch[1]!);
      if (mapped && mapped !== 'skip') {
        const tokens = parseTokenCount(inlineMatch[2]!);
        if (tokens !== null) {
          addItem(mapped, tokens);
        }
      }
    }
  }

  if (byKey.size === 0) {
    return null;
  }

  for (const [key, names] of sectionDetails.entries()) {
    const item = byKey.get(key);
    if (item && names.length > 0 && !item.detail) {
      item.detail = names.join(', ');
    }
  }

  return {
    source: 'native',
    items: Array.from(byKey.values()),
    capturedAt: new Date().toISOString(),
  };
}

export interface ProbeNativeContextOptions {
  harness: HarnessType;
  externalSessionId: string | null | undefined;
  binary: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  execImpl?: typeof execInProcessGroup;
}

/**
 * Runs native `/context` introspection for harnesses that support local zero-LLM-cost
 * headless execution (`claude -p "/context" --resume <id>`).
 * Returns `null` on unsupported harnesses, missing session IDs, timeouts, or parse errors.
 */
export async function probeNativeContextBreakdown(
  options: ProbeNativeContextOptions,
): Promise<ContextBreakdown | null> {
  if (options.harness !== 'claude') {
    return null;
  }
  const sessionId = options.externalSessionId?.trim();
  if (!sessionId || options.signal?.aborted) {
    return null;
  }

  const execFn = options.execImpl ?? execInProcessGroup;
  try {
    const result = await execFn(
      options.binary,
      ['-p', '/context', '--resume', sessionId],
      {
        cwd: options.cwd,
        env: options.env,
        timeoutMs: options.timeoutMs ?? DEFAULT_NATIVE_PROBE_TIMEOUT_MS,
        signal: options.signal,
      },
    );
    if (result.timedOut || result.aborted || result.exitCode !== 0) {
      return null;
    }
    return parseClaudeContextMarkdown(result.stdout);
  } catch {
    return null;
  }
}

export async function readRepoInstructionStats(
  worktreePath: string,
): Promise<RepoInstructionFileStat[]> {
  const stats: RepoInstructionFileStat[] = [];
  for (const relPath of REPO_INSTRUCTION_CANDIDATES) {
    const fullPath = path.join(worktreePath, relPath);
    try {
      const st = await fs.stat(fullPath);
      if (st.isFile() && st.size > 0) {
        stats.push({ name: relPath, chars: st.size });
      }
    } catch {
      // File not present
    }
  }
  return stats;
}

export function estimateDiscoveredSkillsChars(skills: readonly SkillInfo[]): number {
  let chars = 0;
  for (const skill of skills) {
    // CLI harnesses inject skill name + description + file path in system prompt
    chars += skill.name.length + (skill.description?.length ?? 0) + (skill.filePath?.length ?? 0) + 32;
  }
  return chars;
}

export const HARNESS_UNATTRIBUTED_DETAIL =
  'CLI system prompt, built-in tool schemas, internal/truncated tool & subagent context, and tokenizer variance';

export interface EstimateContextBreakdownInput {
  currentContextTokens: number;
  repoInstructionFiles?: readonly RepoInstructionFileStat[];
  memoryChars?: number;
  skillsChars?: number;
  skillsDetail?: string;
  projectContextChars?: number;
  projectContextDetail?: string;
  mcpChars?: number;
  mcpDetail?: string;
  messagesChars?: number;
  reasoningChars?: number;
  toolIoChars?: number;
}

/**
 * Estimates per-category context usage (`Math.ceil(chars / 4)`) from AgentMesh's
 * injected prompt segments, repo instruction files, skills, and conversation
 * messages/reasoning/tool I/O, attributing any remaining `currentContextTokens`
 * to `Harness & Unattributed`.
 */
export function estimateContextBreakdown(
  input: EstimateContextBreakdownInput,
): ContextBreakdown {
  const rawItems: ContextBreakdownItem[] = [];

  const repoFiles = input.repoInstructionFiles ?? [];
  const repoChars = repoFiles.reduce((acc, f) => acc + Math.max(0, f.chars), 0);
  const repoTokens = charsToEstimatedTokens(repoChars);
  if (repoTokens > 0) {
    rawItems.push({
      key: 'repo_instructions',
      label: 'Repo Instructions',
      tokens: repoTokens,
      detail: repoFiles.map((f) => f.name).join(', '),
    });
  }

  const memoryTokens = charsToEstimatedTokens(input.memoryChars ?? 0);
  if (memoryTokens > 0) {
    rawItems.push({
      key: 'memory',
      label: 'AgentMesh Memory',
      tokens: memoryTokens,
    });
  }

  const skillsTokens = charsToEstimatedTokens(input.skillsChars ?? 0);
  if (skillsTokens > 0) {
    rawItems.push({
      key: 'skills',
      label: 'Skills',
      tokens: skillsTokens,
      ...(input.skillsDetail ? { detail: input.skillsDetail } : {}),
    });
  }

  const projectTokens = charsToEstimatedTokens(input.projectContextChars ?? 0);
  if (projectTokens > 0) {
    rawItems.push({
      key: 'project_context',
      label: 'Project & Mode Context',
      tokens: projectTokens,
      ...(input.projectContextDetail ? { detail: input.projectContextDetail } : {}),
    });
  }

  const mcpTokens = charsToEstimatedTokens(input.mcpChars ?? 0);
  if (mcpTokens > 0) {
    rawItems.push({
      key: 'mcp_tools',
      label: 'MCP Tools',
      tokens: mcpTokens,
      ...(input.mcpDetail ? { detail: input.mcpDetail } : {}),
    });
  }

  const messagesTokens = charsToEstimatedTokens(input.messagesChars ?? 0);
  if (messagesTokens > 0) {
    rawItems.push({
      key: 'messages',
      label: 'Messages',
      tokens: messagesTokens,
    });
  }

  const reasoningTokens = charsToEstimatedTokens(input.reasoningChars ?? 0);
  if (reasoningTokens > 0) {
    rawItems.push({
      key: 'reasoning',
      label: 'Reasoning / Thinking',
      tokens: reasoningTokens,
    });
  }

  const toolIoTokens = charsToEstimatedTokens(input.toolIoChars ?? 0);
  if (toolIoTokens > 0) {
    rawItems.push({
      key: 'tool_io',
      label: 'Tool I/O',
      tokens: toolIoTokens,
    });
  }

  const totalContext = Math.max(0, Math.floor(input.currentContextTokens));
  const knownSum = rawItems.reduce((sum, item) => sum + item.tokens, 0);

  let finalItems: ContextBreakdownItem[];
  if (totalContext > 0) {
    if (knownSum <= totalContext) {
      const residual = totalContext - knownSum;
      finalItems =
        residual > 0
          ? [
              ...rawItems,
              {
                key: 'unattributed',
                label: 'Harness & Unattributed',
                tokens: residual,
                detail: HARNESS_UNATTRIBUTED_DETAIL,
              },
            ]
          : rawItems;
    } else {
      // Scale estimated items proportionally to fit within currentContextTokens
      const scale = totalContext / knownSum;
      finalItems = rawItems
        .map((item) => ({
          ...item,
          tokens: Math.floor(item.tokens * scale),
        }))
        .filter((item) => item.tokens > 0);
      const scaledSum = finalItems.reduce((sum, item) => sum + item.tokens, 0);
      const remainder = totalContext - scaledSum;
      if (remainder > 0) {
        finalItems = [
          ...finalItems,
          {
            key: 'unattributed',
            label: 'Harness & Unattributed',
            tokens: remainder,
            detail: HARNESS_UNATTRIBUTED_DETAIL,
          },
        ];
      }
    }
  } else {
    finalItems = rawItems;
  }

  return {
    source: 'estimated',
    items: finalItems,
    capturedAt: new Date().toISOString(),
  };
}
