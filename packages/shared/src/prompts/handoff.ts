import type {
  HarnessType,
  MessageRole,
  SessionMode,
  SessionPhase,
} from '../schemas/domain.js';

export const MAX_HANDOFF_BYTES = 131072;
export const DEFAULT_HANDOFF_MAX_BYTES = 24576;

export interface HandoffRecentTurn {
  role: MessageRole;
  content: string;
  harness?: HarnessType | null;
  timestamp?: string;
}

export interface HandoffBriefInput {
  sessionId: string;
  sessionTitle: string;
  goal: string;
  phase: SessionPhase;
  mode: SessionMode;
  fromHarness?: HarnessType | null;
  toHarness: HarnessType;
  reason?: string;
  specExcerpt?: string;
  gitBranch?: string;
  gitBaseBranch?: string;
  gitStatusShort?: string;
  recentTurns?: HandoffRecentTurn[];
  phaseInstructions?: string;
  openQuestions?: string[];
  /** Target UTF-8 byte budget (clamped to <= MAX_HANDOFF_BYTES). Defaults to DEFAULT_HANDOFF_MAX_BYTES. */
  maxBytes?: number;
}

const DEFAULT_PHASE_INSTRUCTIONS: Record<SessionPhase, string> = {
  chat: 'Answer concisely and continue collaborating with the user.',
  grill_me:
    'Ask focused, high-leverage clarifying questions to nail down requirements before implementation.',
  triage:
    'Inspect the codebase and issue context, identify root cause and scope, and produce a concise plan.',
  implement:
    'Implement the agreed plan cleanly in the current worktree, run targeted tests, and summarize changes.',
  ci_fix:
    'Diagnose the failing CI checks, apply the minimal root-cause fix, and verify tests pass locally.',
  ship:
    'Verify the branch is clean and tested, prepare PR/release metadata, and execute the ship workflow.',
  pr_review:
    'Review the pull request diff read-only. Report blocking issues, non-blocking notes, and a verdict; do not edit files.',
  qa: 'Verify edge cases, regression risks, and acceptance criteria against the current diff.',
};

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\r\n/g, '\n').trim();
}

function truncateUtf8(text: string, maxBytes: number, suffix = '…'): string {
  if (maxBytes <= 0) return '';
  if (utf8ByteLength(text) <= maxBytes) return text;

  const suffixBytes = utf8ByteLength(suffix);
  if (maxBytes <= suffixBytes) {
    let out = '';
    for (const ch of suffix) {
      if (utf8ByteLength(out + ch) > maxBytes) break;
      out += ch;
    }
    return out;
  }

  const target = maxBytes - suffixBytes;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= target) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return text.slice(0, low).trimEnd() + suffix;
}

function formatRecentTurns(turns: HandoffRecentTurn[], caps: number[]): string {
  const blocks: string[] = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!;
    const cap = caps[i] ?? caps[caps.length - 1] ?? 1024;
    const label = turn.harness ? `${turn.role} (${turn.harness})` : turn.role;
    const cleaned = normalizeWhitespace(turn.content);
    const clipped = truncateUtf8(cleaned, cap);
    if (clipped.includes('\n')) {
      blocks.push(`### ${label}\n${clipped}`);
    } else {
      blocks.push(`- **${label}**: ${clipped}`);
    }
  }
  return blocks.join('\n\n');
}

function assembleBrief(parts: {
  header: string;
  goal: string;
  git: string;
  spec: string;
  turns: string;
  questions: string;
  instructions: string;
}): string {
  const sections: string[] = [parts.header];
  if (parts.goal) sections.push(`## Goal\n${parts.goal}`);
  if (parts.git) sections.push(`## Git Context\n${parts.git}`);
  if (parts.spec) sections.push(`## Spec Excerpt\n${parts.spec}`);
  if (parts.turns) sections.push(`## Recent Turns\n${parts.turns}`);
  if (parts.questions) sections.push(`## Open Questions\n${parts.questions}`);
  if (parts.instructions) sections.push(`## Phase Instructions\n${parts.instructions}`);
  return sections.join('\n\n') + '\n';
}

/**
 * Builds a cross-harness handoff brief in Markdown (default 24KB, max 128KB —
 * matches the `handoffMaxBytes` system setting ceiling) so a new
 * harness can resume seamlessly with full goal, spec, git state, Markdown-preserving
 * recent turns (recency-weighted), and phase-specific instructions.
 */
export function buildHandoffBriefMarkdown(input: HandoffBriefInput): string {
  const budget = Math.max(
    256,
    Math.min(input.maxBytes ?? DEFAULT_HANDOFF_MAX_BYTES, MAX_HANDOFF_BYTES),
  );

  const transition = input.fromHarness
    ? `${input.fromHarness} -> ${input.toHarness}`
    : `init -> ${input.toHarness}`;

  const headerLines = [
    '# Cross-Harness Handoff Brief',
    `- **Session**: ${normalizeWhitespace(input.sessionTitle)} (\`${input.sessionId}\`)`,
    `- **Transition**: ${transition}`,
    `- **Mode / Phase**: ${input.mode} / ${input.phase}`,
  ];
  if (input.reason) {
    headerLines.push(`- **Reason**: ${normalizeWhitespace(input.reason)}`);
  }
  const header = headerLines.join('\n');

  let goal = truncateUtf8(normalizeWhitespace(input.goal || input.sessionTitle), 2048);

  const gitLines: string[] = [];
  if (input.gitBranch) {
    const basePart = input.gitBaseBranch ? ` (base: \`${input.gitBaseBranch}\`)` : '';
    gitLines.push(`- **Branch**: \`${input.gitBranch}\`${basePart}`);
  }
  if (input.gitStatusShort && normalizeWhitespace(input.gitStatusShort)) {
    gitLines.push('```text\n' + truncateUtf8(normalizeWhitespace(input.gitStatusShort), 1500) + '\n```');
  }
  let git = gitLines.join('\n');

  let spec = input.specExcerpt ? truncateUtf8(normalizeWhitespace(input.specExcerpt), 6144) : '';

  const allTurns = (input.recentTurns ?? []).slice(-8);
  let turnSlice = [...allTurns];
  // Recency-weighted initial caps: preserve latest 1-2 turns up to ~10KB each,
  // older turns up to 2KB.
  let turnCaps: number[] = turnSlice.map((_, idx) => {
    const fromEnd = turnSlice.length - 1 - idx;
    return fromEnd <= 1 ? 10240 : 2048;
  });
  let turns = turnSlice.length > 0 ? formatRecentTurns(turnSlice, turnCaps) : '';

  let questions =
    input.openQuestions && input.openQuestions.length > 0
      ? input.openQuestions
          .slice(0, 8)
          .map((q) => `- ${truncateUtf8(normalizeWhitespace(q), 320)}`)
          .join('\n')
      : '';

  const rawInstructions =
    input.phaseInstructions && normalizeWhitespace(input.phaseInstructions)
      ? normalizeWhitespace(input.phaseInstructions)
      : DEFAULT_PHASE_INSTRUCTIONS[input.phase];
  let instructions = truncateUtf8(rawInstructions, 1024);

  let output = assembleBrief({ header, goal, git, spec, turns, questions, instructions });
  if (utf8ByteLength(output) <= budget) {
    return output;
  }

  // Progressively trim lower-priority sections until strictly within byte budget:
  // 1. Recency-weighted turn trimming: shrink/drop older turns first, keeping the
  //    latest 1-2 turns intact as long as possible before trimming them.
  while (utf8ByteLength(output) > budget && turnSlice.length > 0) {
    if (turnSlice.length > 2) {
      const oldestCap = turnCaps[0]!;
      if (oldestCap > 320) {
        turnCaps[0] = Math.floor(oldestCap * 0.6);
      } else {
        turnSlice = turnSlice.slice(1);
        turnCaps = turnCaps.slice(1);
      }
    } else {
      // Only the latest 1-2 turns remain: trim the earlier of the pair first, then both.
      const maxCap = Math.max(...turnCaps);
      if (maxCap > 256) {
        const targetIdx = turnCaps.length === 2 && turnCaps[0]! >= turnCaps[1]! ? 0 : turnCaps.length - 1;
        turnCaps[targetIdx] = Math.max(256, Math.floor(turnCaps[targetIdx]! * 0.7));
      } else {
        turnSlice = turnSlice.slice(1);
        turnCaps = turnCaps.slice(1);
      }
    }
    turns = turnSlice.length > 0 ? formatRecentTurns(turnSlice, turnCaps) : '';
    output = assembleBrief({ header, goal, git, spec, turns, questions, instructions });
  }

  // 2. Trim spec excerpt
  if (utf8ByteLength(output) > budget && spec) {
    const excess = utf8ByteLength(output) - budget;
    const nextSpecBudget = Math.max(0, utf8ByteLength(spec) - excess - 32);
    spec = nextSpecBudget >= 64 ? truncateUtf8(spec, nextSpecBudget) : '';
    output = assembleBrief({ header, goal, git, spec, turns, questions, instructions });
  }

  // 3. Trim git status block while keeping branch line if possible
  if (utf8ByteLength(output) > budget && git) {
    git = input.gitBranch ? `- **Branch**: \`${input.gitBranch}\`` : '';
    output = assembleBrief({ header, goal, git, spec, turns, questions, instructions });
  }

  // 4. Trim open questions, goal, and instructions if still over a tight custom budget
  if (utf8ByteLength(output) > budget && questions) {
    questions = '';
    output = assembleBrief({ header, goal, git, spec, turns, questions, instructions });
  }
  if (utf8ByteLength(output) > budget) {
    const excess = utf8ByteLength(output) - budget;
    goal = truncateUtf8(goal, Math.max(80, utf8ByteLength(goal) - excess));
    output = assembleBrief({ header, goal, git, spec, turns, questions, instructions });
  }
  if (utf8ByteLength(output) > budget) {
    const excess = utf8ByteLength(output) - budget;
    instructions = truncateUtf8(
      instructions,
      Math.max(80, utf8ByteLength(instructions) - excess),
    );
    output = assembleBrief({ header, goal, git, spec, turns, questions, instructions });
  }

  // Final hard guard so UTF-8 byte length is guaranteed <= budget
  if (utf8ByteLength(output) > budget) {
    output = truncateUtf8(output, budget - 1) + '\n';
  }

  return output;
}
