import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SYSTEM_SETTING_KEYS, SYSTEM_SETTINGS_SECTIONS } from '../api/types';
import {
  FIELD_META,
  SettingsView,
  draftFromValue,
  formatBytes,
  friendlyValue,
  parseDraftValue,
} from './SettingsView';
import { Sidebar } from './Sidebar';

describe('SettingsView draft value helpers', () => {
  it('parses integer fields and rejects non-integers', () => {
    expect(parseDraftValue('mcpMaxBatchSize', '42')).toBe(42);
    expect(parseDraftValue('mcpMaxBatchSize', '4.5')).toEqual({
      error: 'Max batch size must be an integer',
    });
    expect(parseDraftValue('mcpMaxBatchSize', '')).toEqual({
      error: 'Max batch size is required',
    });
    expect(parseDraftValue('mcpMaxBatchSize', 'abc')).toEqual({
      error: 'Max batch size must be a number',
    });
  });

  it('parses ship retry-limit fields as integers, including 0 (disables auto-fix)', () => {
    expect(parseDraftValue('shipMaxCiFixAttempts', '5')).toBe(5);
    expect(parseDraftValue('shipMaxCiFixAttempts', '0')).toBe(0);
    expect(parseDraftValue('shipMaxReviewFixAttempts', '4')).toBe(4);
    expect(parseDraftValue('shipMaxReviewFixAttempts', '0')).toBe(0);
    expect(parseDraftValue('shipMaxCiFixAttempts', '2.5')).toEqual({
      error: 'Max CI fix attempts must be an integer',
    });
    expect(parseDraftValue('shipMaxReviewFixAttempts', '')).toEqual({
      error: 'Max PR review fix attempts is required',
    });
  });

  it('parses float fields (worktree TTL hours)', () => {
    expect(parseDraftValue('runnerWorktreeTtlHours', '12.5')).toBe(12.5);
  });

  it('parses booleans from checkbox draft strings', () => {
    expect(parseDraftValue('runnerAutoManageHarnesses', 'true')).toBe(true);
    expect(parseDraftValue('runnerAutoManageHarnesses', 'false')).toBe(false);
  });

  it('parses string lists one entry per line, trimming blanks', () => {
    expect(
      parseDraftValue('authentikPropertyMappingNames', 'agent-mesh\n  go-web\n\n'),
    ).toEqual(['agent-mesh', 'go-web']);
    expect(parseDraftValue('authentikPropertyMappingNames', '  \n ')).toEqual([]);
  });

  it('treats a cleared signing-key input as null (clear override)', () => {
    expect(parseDraftValue('authentikSigningKeyName', '')).toBeNull();
    expect(parseDraftValue('authentikSigningKeyName', '  agentmesh-signing-key  ')).toBe(
      'agentmesh-signing-key',
    );
    // Other string fields reject blank input.
    expect(parseDraftValue('runnerGitAuthorName', '  ')).toEqual({
      error: 'Git author name is required',
    });
  });

  it('draftFromValue stringifies values for inputs', () => {
    expect(draftFromValue(30)).toBe('30');
    expect(draftFromValue(true)).toBe('true');
    expect(draftFromValue(null)).toBe('');
    expect(draftFromValue(['a', 'b'])).toBe('a\nb');
  });

  it('formats friendly unit hints', () => {
    expect(formatBytes(26_214_400)).toBe('25 MiB');
    expect(formatBytes(2_097_152)).toBe('2 MiB');
    expect(friendlyValue('maxAttachmentBytes', 26_214_400)).toBe('25 MiB');
    expect(friendlyValue('mcpDelegatedCallTimeoutMs', 30_000)).toBe('30000 ms');
    expect(friendlyValue('turnInactivityTimeoutMs', 1_200_000)).toBe('20 min');
    expect(friendlyValue('runnerWorktreeTtlHours', 72)).toBe('72 h');
    expect(friendlyValue('runnerAutoManageHarnesses', true)).toBe('enabled');
    expect(friendlyValue('authentikSigningKeyName', null)).toBe('(unset)');
  });
});

describe('SettingsView render', () => {
  it('renders the loading state before data arrives (SSR smoke test)', () => {
    // useEffect does not run under renderToStaticMarkup, so the view stays in
    // its initial loading state — this guards the mount path and layout.
    const html = renderToStaticMarkup(<SettingsView />);
    expect(html).toContain('Loading settings');
  });

  it('defines all seven editable sections and UI metadata for every setting key', () => {
    const sectionIds = SYSTEM_SETTINGS_SECTIONS.map((s) => s.id);
    expect(sectionIds).toEqual([
      'mcp_gateway',
      'delegated_mcp',
      'general',
      'memory_security',
      'ship',
      'authentik',
      'runner_fleet',
    ]);
    const totalKeys = SYSTEM_SETTINGS_SECTIONS.reduce(
      (sum, section) => sum + section.keys.length,
      0,
    );
    expect(totalKeys).toBe(37);
    // Every section key must have UI metadata (label/kind) — drift guard
    // against the shared settings schema.
    for (const section of SYSTEM_SETTINGS_SECTIONS) {
      for (const key of section.keys) {
        expect(FIELD_META[key], `missing FIELD_META for ${key}`).toBeTruthy();
        expect(FIELD_META[key].label.length).toBeGreaterThan(0);
      }
    }
    for (const key of SYSTEM_SETTING_KEYS) {
      expect(FIELD_META[key], `missing FIELD_META for ${key}`).toBeTruthy();
    }
    // The three Ship Pipeline retry knobs are clearly distinguished in the UI.
    expect(FIELD_META.shipMaxCiFixAttempts.description).toContain('CI failures');
    expect(FIELD_META.shipMaxReviewFixAttempts.description).toContain('PR review');
    expect(FIELD_META.shipMaxBranchUpdateAttempts.description).toContain('update-branch');
  });
});

describe('Sidebar settings gear', () => {
  const baseProps = {
    open: true,
    onCloseMobile: vi.fn(),
    projects: [],
    activeProjectId: null,
    repos: [],
    sessions: [],
    activeSessionId: null,
    onSelectSession: vi.fn(),
    onSelectProject: vi.fn(),
    onOpenNewProject: vi.fn(),
    onOpenNewSession: vi.fn(),
    onUpdateSession: vi.fn(),
    onDeleteSession: vi.fn(),
    onOpenReposView: vi.fn(),
    onOpenRoutingConsole: vi.fn(),
    showSignOut: false,
    onSignOut: vi.fn(),
  };

  it('renders the Settings gear button when onOpenSettingsView is provided', () => {
    const html = renderToStaticMarkup(
      <Sidebar {...baseProps} onOpenSettingsView={vi.fn()} activeView="settings" />,
    );
    expect(html).toContain('aria-label="Settings"');
    expect(html).toContain('title="Settings"');
    // Active view ('settings') gets the indigo highlight on the gear button.
    expect(html).toContain('bg-indigo-500/15');
  });

  it('omits the gear button when onOpenSettingsView is not provided', () => {
    const html = renderToStaticMarkup(<Sidebar {...baseProps} activeView="chat" />);
    expect(html).not.toContain('aria-label="Settings"');
  });
});