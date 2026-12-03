import { describe, expect, it } from 'vitest';
import type { MessageActivityItem, ToolEvent } from '@agentmesh/shared';
import {
  groupActivityForDisplay,
  isReadExplorationTool,
  resolveMessageActivity,
  summarizeActivityStats,
  summarizeToolInput,
} from './activity';

const TS = '2026-12-01T15:00:00.000Z';

describe('activity utils', () => {
  it('summarizes tool inputs across Copilot, Claude, Codex, and Agy tool conventions', () => {
    expect(
      summarizeToolInput('view', {
        path: '/home/user/repo/apps/web/src/components/NewSessionModal.tsx',
        view_range: [10, 80],
      }),
    ).toBe('components/NewSessionModal.tsx:10-80');

    expect(
      summarizeToolInput('read_file', { file_path: 'src/index.ts', offset: 1, limit: 50 }),
    ).toBe('src/index.ts:1-51');

    expect(
      summarizeToolInput('edit', { filePath: 'apps/web/src/App.tsx' }),
    ).toBe('src/App.tsx');

    expect(
      summarizeToolInput('apply_patch', {
        patch: '*** Begin Patch\n*** Update File: apps/web/src/a.ts\n*** Update File: apps/web/src/b.ts',
      }),
    ).toBe('2 files');

    expect(
      summarizeToolInput('grep', { pattern: 'useSessionStream', path: 'apps/web/src' }),
    ).toBe('"useSessionStream" in web/src');

    expect(
      summarizeToolInput('glob', { pattern: '**/*.test.ts' }),
    ).toBe('**/*.test.ts');

    expect(
      summarizeToolInput('bash', {
        description: 'Run web typecheck',
        command: 'npm run typecheck -w @agentmesh/web',
      }),
    ).toBe('Run web typecheck');

    expect(
      summarizeToolInput('command_execution', {
        command: 'npm run typecheck -w @agentmesh/web\nnpm test',
      }),
    ).toBe('npm run typecheck -w @agentmesh/web');

    expect(
      summarizeToolInput('web_fetch', { url: 'https://docs.example.com/api/v3/streams' }),
    ).toBe('docs.example.com/api/v3/streams');

    expect(
      summarizeToolInput('custom_tool', { target: 'cluster-prod' }),
    ).toBe('cluster-prod');
  });

  it('groups 2+ consecutive completed read-only exploration tools while keeping other entries separate', () => {
    expect(isReadExplorationTool('view')).toBe(true);
    expect(isReadExplorationTool('grep')).toBe(true);
    expect(isReadExplorationTool('bash')).toBe(false);
    expect(isReadExplorationTool('edit')).toBe(false);

    const items: MessageActivityItem[] = [
      { id: 'n1', kind: 'note', text: 'Inspecting files', timestamp: TS },
      {
        id: 't1',
        kind: 'tool',
        toolCallId: 'c1',
        toolName: 'view',
        status: 'completed',
        input: { path: 'src/App.tsx' },
        timestamp: TS,
      },
      {
        id: 't2',
        kind: 'tool',
        toolCallId: 'c2',
        toolName: 'read_file',
        status: 'completed',
        input: { path: 'src/ChatView.tsx' },
        timestamp: TS,
      },
      {
        id: 't3',
        kind: 'tool',
        toolCallId: 'c3',
        toolName: 'edit',
        status: 'completed',
        input: { path: 'src/ChatView.tsx' },
        timestamp: TS,
      },
      {
        id: 't4',
        kind: 'tool',
        toolCallId: 'c4',
        toolName: 'grep',
        status: 'completed',
        input: { pattern: 'ActivityBlock' },
        timestamp: TS,
      },
      {
        id: 't5',
        kind: 'tool',
        toolCallId: 'c5',
        toolName: 'grep',
        status: 'completed',
        input: { pattern: 'ChatView' },
        timestamp: TS,
      },
      {
        id: 't6',
        kind: 'tool',
        toolCallId: 'c6',
        toolName: 'view',
        status: 'started',
        input: { path: 'src/Composer.tsx' },
        timestamp: TS,
      },
      {
        id: 't7',
        kind: 'tool',
        toolCallId: 'c7',
        toolName: 'view',
        status: 'failed',
        input: { path: 'missing.ts' },
        error: 'ENOENT',
        timestamp: TS,
      },
    ];

    const grouped = groupActivityForDisplay(items);
    expect(grouped).toHaveLength(6);
    expect(grouped[0]?.kind).toBe('note');
    expect(grouped[1]).toMatchObject({ kind: 'tool_group', label: 'Explored 2 files' });
    expect(grouped[2]).toMatchObject({ kind: 'tool', toolName: 'edit' });
    expect(grouped[3]).toMatchObject({ kind: 'tool_group', label: 'Searched 2 times' });
    // Running and failed read tools remain ungrouped
    expect(grouped[4]).toMatchObject({ kind: 'tool', status: 'started' });
    expect(grouped[5]).toMatchObject({ kind: 'tool', status: 'failed' });

    const stats = summarizeActivityStats(items);
    expect(stats.toolCount).toBe(7);
    expect(stats.failedToolCount).toBe(1);
    expect(stats.noteCount).toBe(1);
    expect(stats.runningTool?.toolCallId).toBe('c6');
  });

  it('resolves persisted activity directly or falls back to consolidated legacy toolEvents', () => {
    const legacyEvents: ToolEvent[] = [
      {
        id: 'e1',
        sessionId: 's1',
        turnId: 't1',
        toolCallId: 'tc-1',
        toolName: 'bash',
        status: 'started',
        input: { command: 'npm test' },
        createdAt: TS,
      },
      {
        id: 'e2',
        sessionId: 's1',
        turnId: 't1',
        toolCallId: 'tc-1',
        toolName: 'bash',
        status: 'completed',
        durationMs: 500,
        createdAt: TS,
      },
    ];

    const fromLegacy = resolveMessageActivity({ toolEvents: legacyEvents });
    expect(fromLegacy).toHaveLength(1);
    expect(fromLegacy[0]).toMatchObject({
      kind: 'tool',
      toolName: 'bash',
      status: 'completed',
      durationMs: 500,
    });

    const explicitActivity: MessageActivityItem[] = [
      { id: 'n1', kind: 'note', text: 'Checking tests', timestamp: TS },
    ];
    const fromActivity = resolveMessageActivity({
      activity: explicitActivity,
      toolEvents: legacyEvents,
    });
    expect(fromActivity).toEqual(explicitActivity);
  });
});
