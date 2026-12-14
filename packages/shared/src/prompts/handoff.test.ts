import { describe, expect, it } from 'vitest';
import {
  MAX_HANDOFF_BYTES,
  buildHandoffBriefMarkdown,
  utf8ByteLength,
} from './handoff.js';

describe('buildHandoffBriefMarkdown', () => {
  it('renders structured sections including transition, git context, spec, turns, and phase instructions', () => {
    const md = buildHandoffBriefMarkdown({
      sessionId: 'sess_123',
      sessionTitle: 'Add OAuth login',
      goal: 'Implement PKCE OAuth login flow for the web app.',
      phase: 'implement',
      mode: 'autopilot',
      fromHarness: 'claude',
      toHarness: 'codex',
      reason: '429 rate limit cooldown',
      specExcerpt: 'Use oidc-client-ts with silent token refresh and /api/auth/me check.',
      gitBranch: 'feat/oauth-login',
      gitBaseBranch: 'main',
      gitStatusShort: '## feat/oauth-login\n M apps/web/src/App.tsx',
      recentTurns: [
        { role: 'user', content: 'Please add OIDC PKCE support.' },
        {
          role: 'assistant',
          harness: 'claude',
          content: 'Created auth client config and wired AuthProvider.',
        },
      ],
      openQuestions: ['Should session cookies also be supported?'],
    });

    expect(md).toContain('# Cross-Harness Handoff Brief');
    expect(md).toContain('claude -> codex');
    expect(md).toContain('429 rate limit cooldown');
    expect(md).toContain('## Goal');
    expect(md).toContain('Implement PKCE OAuth login flow');
    expect(md).toContain('`feat/oauth-login` (base: `main`)');
    expect(md).toContain('## Spec Excerpt');
    expect(md).toContain('## Recent Turns');
    expect(md).toContain('**assistant (claude)**');
    expect(md).toContain('## Open Questions');
    expect(md).toContain('## Phase Instructions');
    expect(utf8ByteLength(md)).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
  });

  it('stays strictly under MAX_HANDOFF_BYTES (32KB), preserves Markdown newlines, and trims older turns first', () => {
    const hugeBlock = '🚀 Detailed technical specification line. '.repeat(400);
    const latestAssistantContent =
      '## Audit Findings\n\n1. Finding A\n2. Finding B\n\n' + 'detail '.repeat(600);
    const md = buildHandoffBriefMarkdown({
      sessionId: 'sess_big',
      sessionTitle: 'Large refactor with unicode — 日本語',
      goal: 'Refactor routing engine '.repeat(40),
      phase: 'ci_fix',
      mode: 'autopilot',
      fromHarness: 'agy',
      toHarness: 'copilot',
      reason: 'scheduled window rollover',
      specExcerpt: hugeBlock,
      gitBranch: 'refactor/routing-v3',
      gitBaseBranch: 'main',
      gitStatusShort: Array.from({ length: 120 }, (_, i) => ` M src/file_${i}.ts`).join('\n'),
      recentTurns: [
        ...Array.from({ length: 8 }, (_, i) => ({
          role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
          harness: i % 2 === 0 ? null : ('agy' as const),
          content: `Older turn ${i}: ${'explanation '.repeat(250)}`,
        })),
        {
          role: 'assistant' as const,
          harness: 'agy' as const,
          content: latestAssistantContent,
        },
        {
          role: 'user' as const,
          content: '1. do high and medium\n2. recommended',
        },
      ],
      phaseInstructions: 'Fix failing Vitest suite and re-run typecheck.',
    });

    expect(utf8ByteLength(md)).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
    expect(md).toContain('## Goal');
    expect(md).toContain('## Audit Findings\n\n1. Finding A\n2. Finding B');
    expect(md).toContain('1. do high and medium\n2. recommended');
    expect(md).toContain('Fix failing Vitest suite');
  });

  it('respects a custom tighter maxBytes budget and clamps maxBytes above 32768', () => {
    const tight = buildHandoffBriefMarkdown({
      sessionId: 'sess_tight',
      sessionTitle: 'Tight budget check',
      goal: 'Keep the brief tiny.',
      phase: 'qa',
      mode: 'interactive',
      toHarness: 'claude',
      specExcerpt: 'Spec detail '.repeat(200),
      maxBytes: 600,
    });
    expect(utf8ByteLength(tight)).toBeLessThanOrEqual(600);

    const clamped = buildHandoffBriefMarkdown({
      sessionId: 'sess_clamp',
      sessionTitle: 'Clamp check',
      goal: 'Goal '.repeat(200),
      phase: 'triage',
      mode: 'grill_me',
      toHarness: 'codex',
      specExcerpt: 'Spec '.repeat(2000),
      maxBytes: 99999,
    });
    expect(utf8ByteLength(clamped)).toBeLessThanOrEqual(MAX_HANDOFF_BYTES);
  });
});
