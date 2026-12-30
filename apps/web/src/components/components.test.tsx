import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { McpApprovalCard } from './McpApprovalCard';
import { describe, expect, it, vi } from 'vitest';
import type {
  CliAuthStatusResponse,
  CliCompanionDto,
  DiscoverModelsResponse,
  GitHubPatDto,
  McpServerDto,
  ProjectDetailResponse,
  ProjectDto,
  ProviderStatusItem,
  RepoDto,
  RoutingPolicyDto,
  RunnerDto,
  RunnerStartupStatus,
  RunnerTokenDto,
  SessionDto,
  ShipStatusResponse,
  StrataInstanceDto,
  StrataRequestRecord,
  StrataTelemetrySample,
} from '../api/types';
import { createInitialStreamState } from '../hooks/streamReducer';
import { extractClipboardFiles, extractClipboardImageFiles } from '../utils/composer';
import { ActivityBlock, ChatView } from './ChatView';
import {
  appendTerminalOutput,
  CliLoginModal,
  extractLoginHints,
  hasVisibleTerminalOutput,
  stripAnsi,
} from './CliLoginModal';
import { buildSlashMenuOptions, Composer, shouldSendNowOnKeyDown } from './Composer';
import { CustomSkillModal } from './CustomSkillModal';
import { InstallNpxSkillModal } from './InstallNpxSkillModal';
import { FleetView } from './FleetView';
import { MarkdownContent } from './MarkdownContent';
import { MemoryTagFilterStrip, MemoryTagPills, MemoriesView, sortTagsByFrequency } from './MemoriesView';
import {
  McpServersView,
  computeOverriddenGlobalNames,
  serverSummary,
} from './McpServersView';
import { McpKeysPanel, buildMcpKeyUpdatePayload } from './McpKeysPanel';
import {
  McpOAuthClientsPanel,
  buildMcpOAuthClientUpdatePayload,
  mergeAuthentikGroupNames,
} from './McpOAuthClientsPanel';
import {
  DelegatedMcpAccessFields,
  normalizeDelegatedToolAllowlistForSubmit,
} from './DelegatedMcpAccessFields';
import { McpScopeFields } from './McpScopeFields';
import { ApprovalRow } from './McpApprovalsPanel';
import { McpServerModal } from './McpServerModal';
import { SkillsAndMcpView } from './SkillsAndMcpView';
import { ModelSelectorDropdown } from './ModelSelectorDropdown';
import { NewSessionModal, ProjectContextFilePicker } from './NewSessionModal';
import { ProjectDashboard } from './ProjectDashboard';
import { ProjectModal } from './ProjectModal';
import { RepoModal } from './RepoModal';
import { ReposView } from './ReposView';
import {
  CompanionFormModal,
  GitHubPatFormModal,
  ProviderFormModal,
  prunePolicyDraftTiers,
  RoutingConsole,
  shouldSyncPolicyFromProp,
} from './RoutingConsole';
import { RunnerSettingsFields } from './RunnerSettingsFields';
import { RunnersPanel } from './RunnersPanel';
import { ClearMemoryFeedback } from './ClearMemoryFeedback';
import { SideDrawer } from './SideDrawer';
import { Sidebar } from './Sidebar';
import { SkillsView } from './SkillsView';
import { StrataFleetOverview, isStrataBusyError } from './StrataFleetOverview';
import { StrataMonitorDetail } from './StrataMonitorDetail';
import { TopBar } from './TopBar';
import { UpdateToast } from './UpdateToast';
import { ArtifactPreviewFrame } from './benchmarks/ArtifactPreviewFrame';
import { BenchmarkConfigEditor } from './benchmarks/BenchmarkConfigEditor';
import { BenchmarkRunDetail, buildBlindLabelMap } from './benchmarks/BenchmarkRunDetail';
import { BenchmarkScreenshotGallery } from './benchmarks/BenchmarkScreenshotGallery';
import { BenchmarksView } from './benchmarks/BenchmarksView';

const sampleRepo: RepoDto = {
  id: 'repo-1',
  slug: 'agent-mesh',
  name: 'agent-mesh',
  cloneUrl: 'https://github.com/ckingdon/agent-mesh.git',
  defaultBranch: 'main',
  githubPatId: null,
  githubPatMode: 'default',
  hasGithubPat: true,
  defaultRoutingPreset: null,
  homelabNamespaces: ['agentmesh'],
  releaseConfig: {},
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const sampleSession: SessionDto = {
  id: 'sess-1',
  projectId: null,
  repoId: 'repo-1',
  parentSessionId: null,
  title: 'Build v3 Chat PWA',
  mode: 'grill_me',
  phase: 'grill_me',
  status: 'running',
  pinned: false,
  routingOverride: null,
  activeProviderId: 'copilot',
  nativeSessionMap: {},
  branchName: 'agentmesh/v3-pwa',
  worktreePath: '/worktrees/agent-mesh/sess-1',
  homelabContextEnabled: true,
  computerUse: false,
  memoryEnabled: true,
  requiredLabels: [],
  preferredRunner: null,
  lastRunnerId: null,
  shipPolicy: { mode: 'auto_merge' },
  projectContextSelection: { fileIds: [], artifactIds: [], envKeys: [] },
  queuedPrompts: [],
  consecutiveFailures: 0,
  archivedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const sampleProviderStatus: ProviderStatusItem = {
  provider: {
    id: 'copilot',
    name: 'GitHub Copilot',
    harnessType: 'copilot',
    baseUrl: null,
    modelId: 'claude-sonnet-4.5',
    hasCredentials: true,
    scheduleJson: [
      {
        daysOfWeek: [1, 2, 3, 4, 5],
        startHour: 8,
        startMinute: 0,
        endHour: 17,
        endMinute: 0,
        timezone: 'America/Toronto',
      },
    ],
    quotaConfigJson: { dailyTurnSoftCap: 100 },
    healthState: 'healthy',
    cooldownUntil: null,
    lastError: null,
    enabled: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  },
  effectiveHealthState: 'healthy',
  inCooldown: false,
  consecutive503Count: 0,
  eligible: true,
  schedule: { eligible: true, nextChangeAt: null },
  quota: { softCapped: false, dailyTurns: 12, weeklyTurns: 45, dailyTurnSoftCap: 100 },
  usage: {
    providerId: 'copilot',
    dailyTurns: 12,
    weeklyTurns: 45,
    dailyInputTokens: 12000,
    dailyOutputTokens: 4500,
    weeklyInputTokens: 65000,
    weeklyOutputTokens: 25000,
    dailyCostUsd: 0,
    weeklyCostUsd: 0,
    dailyFailovers: 0,
    weeklyFailovers: 1,
  },
  openRouterBalance: null,
};

const samplePolicy: RoutingPolicyDto = {
  id: 'default',
  name: 'Default',
  isDefault: true,
  tiers: {
    high: [{ providerId: 'copilot', modelId: 'claude-opus-4' }, { providerId: 'dangling-id' }],
    medium: [{ providerId: 'copilot' }],
    low: [{ providerId: 'copilot', modelId: 'gpt-4o-mini' }],
  },
  modeDefaults: {
    plan: 'high',
    chat: 'medium',
    prReview: 'high',
  },
  failoverConfig: {
    allowCrossTierFallback: true,
    maxFailoverHops: 3,
  },
  workHoursOverride: 'auto',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

describe('UI component render checks', () => {
  it('renders TopBar with Work Hours toggle and Routing Console button', () => {
    const html = renderToStaticMarkup(
      <TopBar
        activeView="chat"
        onChangeView={vi.fn()}
        session={sampleSession}
        repo={sampleRepo}
        serverHealthy={true}
        streamConnection="connected"
        workHoursOverride="auto"
        workHoursBusy={false}
        onChangeWorkHours={vi.fn()}
        degradedProviderCount={1}
        pushState="unsubscribed"
        pushBusy={false}
        onTogglePush={vi.fn()}
        theme="dark"
        onToggleTheme={vi.fn()}
        onToggleSidebar={vi.fn()}
        rightDrawerOpen={false}
        onToggleRightDrawer={vi.fn()}
      />,
    );

    expect(html).toContain('Build v3 Chat PWA');
    expect(html).toContain('Auto');
    expect(html).toContain('Skills');
    expect(html).toContain('Routing');
  });

  it('renders ChatView with inline failover pill and streaming tool call', () => {
    const stream = {
      ...createInitialStreamState(),
      isStreaming: true,
      activeAccountId: 'openrouter-deepseek',
      activeModel: 'deepseek-r1',
      streamingText: 'Implementing **PWA** components.',
      notices: [
        {
          id: 'n1',
          kind: 'failover' as const,
          summary: 'Auto-switched spence-qwen → openrouter-deepseek (503)',
          timestamp: '2026-12-01T15:00:00.000Z',
        },
      ],
      liveToolCalls: [
        {
          toolCallId: 'tc1',
          toolName: 'edit_file',
          status: 'completed' as const,
          durationMs: 85,
          timestamp: '2026-12-01T15:00:00.000Z',
        },
      ],
    };

    const html = renderToStaticMarkup(
      <ChatView
        session={sampleSession}
        repo={sampleRepo}
        reposCount={1}
        messages={[]}
        streamState={stream}
        loading={false}
        onQuickPrompt={vi.fn()}
        onOpenNewSession={vi.fn()}
        onOpenNewRepo={vi.fn()}
      />,
    );

    const failedHtml = renderToStaticMarkup(
      <ChatView
        session={{ ...sampleSession, status: 'error' }}
        repo={sampleRepo}
        reposCount={1}
        messages={[
          {
            id: 'u1',
            sessionId: 'sess-1',
            role: 'user',
            content: 'Fix bug',
            attachments: [],
            providerId: null,
            modelId: null,
            toolEvents: [],
            createdAt: '2026-12-01T15:00:00.000Z',
          },
        ]}
        streamState={{ ...createInitialStreamState(), lastError: 'Turn failed on medium' }}
        loading={false}
        onQuickPrompt={vi.fn()}
        onRetryTurn={vi.fn(async () => {})}
        onOpenNewSession={vi.fn()}
        onOpenNewRepo={vi.fn()}
      />,
    );
    expect(failedHtml).toContain('Turn failed on medium');
    expect(failedHtml).toContain('Retry');
    expect(failedHtml).toContain('Compact &amp; Retry');
    expect(failedHtml).toContain('Retry on High');

    expect(html).toContain('Auto-switched spence-qwen → openrouter-deepseek (503)');
    expect(html).toContain('edit_file');
    expect(html).toContain('<strong>PWA</strong>');
  });

  it('renders an always-visible copy control on user and assistant messages', () => {
    const html = renderToStaticMarkup(
      <ChatView
        session={{ ...sampleSession, status: 'idle' }}
        repo={sampleRepo}
        reposCount={1}
        messages={[
          {
            id: 'u1',
            sessionId: 'sess-1',
            role: 'user',
            content: 'Fix the failing **typecheck**',
            attachments: [],
            providerId: null,
            modelId: null,
            toolEvents: [],
            createdAt: '2026-12-01T15:00:00.000Z',
          },
          {
            id: 'm1',
            sessionId: 'sess-1',
            role: 'assistant',
            content: 'Fixed the typecheck.',
            attachments: [],
            providerId: null,
            modelId: null,
            turnDurationMs: 5000,
            createdAt: '2026-12-01T15:00:01.000Z',
            toolEvents: [],
          },
        ]}
        streamState={createInitialStreamState()}
        loading={false}
        onQuickPrompt={vi.fn()}
        onOpenNewSession={vi.fn()}
        onOpenNewRepo={vi.fn()}
      />,
    );

    expect(html.match(/title="Copy message"/g)).toHaveLength(2);
    expect(html.match(/aria-label="Copy message"/g)).toHaveLength(2);
  });

  it('consolidates duplicate started/completed persisted toolEvents into collapsible ActivityBlock and resolves friendly provider names', () => {
    const uuidProviderId = '55d4f105-9826-4c3b-a09d-1234567890ab';
    const html = renderToStaticMarkup(
      <ChatView
        session={{ ...sampleSession, status: 'idle' }}
        repo={sampleRepo}
        reposCount={1}
        providerNameById={{ [uuidProviderId]: 'Copilot Pro' }}
        messages={[
          {
            id: 'm1',
            sessionId: 'sess-1',
            role: 'assistant',
            content: 'Finished checking pods.',
            attachments: [],
            providerId: uuidProviderId,
            modelId: 'gemini-pro-orchestrator-neon',
            turnDurationMs: 134_000,
            createdAt: '2026-12-01T15:00:00.000Z',
            toolEvents: [
              {
                id: 'e1',
                sessionId: 'sess-1',
                turnId: 't1',
                toolCallId: 'tc-99',
                toolName: 'run_command',
                status: 'started',
                input: { CommandLine: 'kubectl get pods' },
                createdAt: '2026-12-01T15:00:00.000Z',
              },
              {
                id: 'e2',
                sessionId: 'sess-1',
                turnId: 't1',
                toolCallId: 'tc-99',
                toolName: 'run_command',
                status: 'failed',
                error: 'permission check failed',
                createdAt: '2026-12-01T15:00:01.000Z',
              },
            ],
          },
        ]}
        streamState={createInitialStreamState()}
        loading={false}
        onQuickPrompt={vi.fn()}
        onOpenNewSession={vi.fn()}
        onOpenNewRepo={vi.fn()}
      />,
    );

    expect(html).toContain('Copilot Pro');
    expect(html).not.toContain(uuidProviderId);
    expect(html).toContain('Worked 2m 14s · 1 tool call');
    expect(html).toContain('· 1 failed');
    expect(html).toContain('Finished checking pods.');
    expect(html).not.toContain('animate-spin');

    const expandedHtml = renderToStaticMarkup(
      <ActivityBlock
        streaming={false}
        durationMs={12_000}
        defaultExpanded={true}
        items={[
          { id: 'n1', kind: 'note', text: 'Inspecting components first', timestamp: '2026-12-01T15:00:00.000Z' },
          {
            id: 't1',
            kind: 'tool',
            toolCallId: 'tc1',
            toolName: 'view',
            status: 'completed',
            input: { path: 'apps/web/src/App.tsx' },
            timestamp: '2026-12-01T15:00:00.000Z',
          },
          {
            id: 't2',
            kind: 'tool',
            toolCallId: 'tc2',
            toolName: 'view',
            status: 'completed',
            input: { path: 'apps/web/src/components/ChatView.tsx' },
            timestamp: '2026-12-01T15:00:01.000Z',
          },
          {
            id: 't3',
            kind: 'tool',
            toolCallId: 'tc3',
            toolName: 'bash',
            status: 'completed',
            input: { command: 'npm run typecheck' },
            timestamp: '2026-12-01T15:00:02.000Z',
          },
          {
            id: 't-skill-1',
            kind: 'tool',
            toolCallId: 'tc-skill-1',
            toolName: 'mcp__agentmesh-skills__skill_get',
            status: 'completed',
            input: { name: 'Memory Manager' },
            output: JSON.stringify({ name: 'Memory Manager', content: '# Memory' }),
            timestamp: '2026-12-01T15:00:03.000Z',
          },
          {
            id: 't-skill-2',
            kind: 'tool',
            toolCallId: 'tc-skill-2',
            toolName: 'agentmesh-skills-skill_get',
            status: 'completed',
            input: { name: 'K8s Diagnostics' },
            timestamp: '2026-12-01T15:00:04.000Z',
          },
        ]}
      />,
    );

    expect(expandedHtml).toContain('Worked 12.0s · 5 tool calls');
    expect(expandedHtml).toContain('Inspecting components first');
    expect(expandedHtml).toContain('Explored 2 files');
    expect(expandedHtml).toContain('npm run typecheck');
    expect(expandedHtml).toContain('Skill: Memory Manager');
    expect(expandedHtml).toContain('Skill: K8s Diagnostics');
  });

  it('renders Composer with 2-mode Plan / Chat chips, read-only Plan escape bar, Homelab K8s toggle, Stop and Queue / Steer when running', () => {
    const runningHtml = renderToStaticMarkup(
      <Composer
        session={{ ...sampleSession, mode: 'interactive' }}
        providerStatuses={[sampleProviderStatus]}
        isRunning={true}
        onSend={vi.fn(async () => {})}
        onChangeMode={vi.fn(async () => {})}
        onChangeRouting={vi.fn(async () => {})}
        onToggleHomelab={vi.fn(async () => {})}
        onCancel={vi.fn(async () => {})}
      />,
    );

    expect(runningHtml).toContain('Plan');
    expect(runningHtml).toContain('Chat');
    expect(runningHtml).not.toContain('>Autopilot<');
    expect(runningHtml).toContain('bg-amber-500/20 text-amber-800 dark:text-amber-400');
    expect(runningHtml).toContain('Homelab K8s (RO)');
    expect(runningHtml).toContain('Queue / Steer');
    expect(runningHtml).toContain('aria-label="Send options"');
    expect(runningHtml).toContain('Stop');

    expect(
      shouldSendNowOnKeyDown(
        { key: 'Enter', shiftKey: false, ctrlKey: true, metaKey: false },
        true,
      ),
    ).toBe(true);
    expect(
      shouldSendNowOnKeyDown(
        { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: true },
        true,
      ),
    ).toBe(true);
    expect(
      shouldSendNowOnKeyDown(
        { key: 'Enter', shiftKey: false, ctrlKey: false, metaKey: false },
        true,
      ),
    ).toBe(false);
    expect(
      shouldSendNowOnKeyDown(
        { key: 'Enter', shiftKey: true, ctrlKey: true, metaKey: false },
        true,
      ),
    ).toBe(false);
    expect(
      shouldSendNowOnKeyDown(
        { key: 'Enter', shiftKey: false, ctrlKey: true, metaKey: false },
        false,
      ),
    ).toBe(false);

    const idlePlanHtml = renderToStaticMarkup(
      <Composer
        session={{ ...sampleSession, mode: 'grill_me', status: 'waiting_user' }}
        providerStatuses={[sampleProviderStatus]}
        isRunning={false}
        canExecutePlan={true}
        onExecutePlan={vi.fn(async () => {})}
        onSend={vi.fn(async () => {})}
        onChangeMode={vi.fn(async () => {})}
        onChangeRouting={vi.fn(async () => {})}
        onToggleHomelab={vi.fn(async () => {})}
        onCancel={vi.fn(async () => {})}
      />,
    );
    expect(idlePlanHtml).toContain('Plan mode (read-only · grill-me)');
    expect(idlePlanHtml).toContain('Switch to Chat');
    expect(idlePlanHtml).toContain('Approve &amp; Execute');

    const modalHtml = renderToStaticMarkup(
      <NewSessionModal
        projects={[]}
        defaultProjectId={null}
        repos={[sampleRepo]}
        defaultRepoId={sampleRepo.id}
        providerStatuses={[sampleProviderStatus]}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestAddRepo={vi.fn()}
      />,
    );
    expect(modalHtml).toContain('Plan');
    expect(modalHtml).toContain('Chat');
    expect(modalHtml).not.toContain('>Autopilot<');
  });

  it('renders session runner-labels controls in Composer and NewSessionModal', () => {
    const labelProject: ProjectDto = {
      id: 'proj-1',
      slug: 'godot-rpg',
      name: 'Godot RPG',
      description: 'Godot game project',
      icon: 'gamepad',
      color: '#6366f1',
      instructions: '',
      links: [],
      defaultRoutingPreset: null,
      homelabNamespaces: [],
      requiredLabels: ['windows'],
      preferredRunner: null,
      useWorktrees: true,
      securityScanEnabled: false,
      pinned: false,
      archivedAt: null,
      repoIds: ['repo-1'],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const labelSession: SessionDto = {
      ...sampleSession,
      projectId: 'proj-1',
      repoId: null,
      requiredLabels: ['godot'],
    };
    const composerHtml = renderToStaticMarkup(
      <Composer
        session={labelSession}
        projects={[labelProject]}
        providerStatuses={[sampleProviderStatus]}
        isRunning={false}
        onSend={vi.fn(async () => {})}
        onChangeMode={vi.fn(async () => {})}
        onChangeRouting={vi.fn(async () => {})}
        onToggleHomelab={vi.fn(async () => {})}
        onCancel={vi.fn(async () => {})}
        availableRunnerLabels={['gpu', 'windows']}
        onChangeRequiredLabels={vi.fn(async () => {})}
      />,
    );
    // Labels chip is active and shows the union count (project 'windows' + session 'godot')
    expect(composerHtml).toContain('Labels');
    expect(composerHtml).toContain('>2<');

    const modalHtml = renderToStaticMarkup(
      <NewSessionModal
        projects={[labelProject]}
        defaultProjectId="proj-1"
        repos={[sampleRepo]}
        defaultRepoId={sampleRepo.id}
        providerStatuses={[sampleProviderStatus]}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestAddRepo={vi.fn()}
        availableRunnerLabels={['gpu', 'computer-use']}
      />,
    );
    expect(modalHtml).toContain('Runner Labels (optional)');
    expect(modalHtml).toContain('Inherited from project:');
    expect(modalHtml).toContain('windows');
  });

  it('renders runner target surfaces: Composer chip, SideDrawer Runner card, NewSessionModal selector, and project Default Runner', () => {
    const chrisDesktop: RunnerDto = {
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.6.4',
      role: 'local',
      labels: ['windows'],
      priority: 10,
      dedicated: true,
      agentExecution: true,
      capabilities: [{ harness: 'claude', available: true }],
      activeTurnIds: [],
      connectedAt: '2026-12-16T00:00:00.000Z',
      lastHeartbeatAt: '2026-12-16T00:00:00.000Z',
      gpuInference: false,
      gpus: [],
      strataInstances: [],
    };
    const pooledRunner: RunnerDto = {
      ...chrisDesktop,
      runnerId: 'homelab-1',
      hostname: 'homelab-1',
      platform: 'linux',
      role: 'pooled',
      dedicated: false,
      labels: [],
    };
    const retiredToken: RunnerTokenDto = {
      id: 'rtok_desk',
      name: 'chris-desktop-token',
      tokenPrefix: 'amr_des…',
      lastUsedAt: '2026-12-16T00:00:00.000Z',
      lastRunnerId: 'retired-box',
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const runners = [chrisDesktop, pooledRunner];
    const runnerTokens = [retiredToken];

    const pinnedSession: SessionDto = {
      ...sampleSession,
      preferredRunner: 'runner:chris-desktop',
      lastRunnerId: 'retired-box',
    };
    const composerProps = {
      projects: [],
      providerStatuses: [sampleProviderStatus],
      isRunning: false,
      onSend: vi.fn(async () => {}),
      onChangeMode: vi.fn(async () => {}),
      onChangeRouting: vi.fn(async () => {}),
      onToggleHomelab: vi.fn(async () => {}),
      onCancel: vi.fn(async () => {}),
    };

    // Pinned chip shows the runner hostname and the hard-pin title.
    const pinnedHtml = renderToStaticMarkup(
      <Composer
        session={pinnedSession}
        {...composerProps}
        runners={runners}
        runnerTokens={runnerTokens}
        onChangePreferredRunner={vi.fn(async () => {})}
      />,
    );
    expect(pinnedHtml).toContain('CHRIS-DESKTOP');
    expect(pinnedHtml).toContain('it never falls back to another machine');
    // The popover option list is not rendered until the chip is clicked.
    expect(pinnedHtml).not.toContain('Pooled (any cluster runner)');

    // An offline pin renders in amber and keeps the runner id visible.
    const offlineHtml = renderToStaticMarkup(
      <Composer
        session={{ ...sampleSession, preferredRunner: 'runner:ghost-box' }}
        {...composerProps}
        runners={runners}
        runnerTokens={runnerTokens}
        onChangePreferredRunner={vi.fn(async () => {})}
      />,
    );
    expect(offlineHtml).toContain('ghost-box');
    expect(offlineHtml).toContain('border-amber');

    // Auto shows the neutral chip label.
    const autoHtml = renderToStaticMarkup(
      <Composer
        session={{ ...sampleSession, preferredRunner: null, lastRunnerId: null }}
        {...composerProps}
        runners={runners}
        runnerTokens={runnerTokens}
        onChangePreferredRunner={vi.fn(async () => {})}
      />,
    );
    expect(autoHtml).toContain('>Auto<');

    // Without the handler, no runner chip is rendered at all.
    const noHandlerHtml = renderToStaticMarkup(
      <Composer session={pinnedSession} {...composerProps} runners={runners} />,
    );
    expect(noHandlerHtml).not.toContain('it never falls back to another machine');

    // SideDrawer Runner card: selector, status badge, last-run line, and warnings.
    const drawerHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="context"
        onChangeTab={vi.fn()}
        session={pinnedSession}
        runners={runners}
        runnerTokens={runnerTokens}
        onChangePreferredRunner={vi.fn(async () => {})}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerHtml).toContain('data-testid="runner-card"');
    expect(drawerHtml).toContain('data-testid="runner-status-badge"');
    expect(drawerHtml).toContain('>Online<');
    expect(drawerHtml).toContain('Last ran on:');
    expect(drawerHtml).toContain('retired-box');
    expect(drawerHtml).toContain('value="runner:retired-box"');
    expect(drawerHtml).toContain('value="role:pooled"');
    expect(drawerHtml).toContain('Dedicated runner');
    expect(drawerHtml).toContain('Offline · chris-desktop-token');
    // Worktree-switch warning names the runner the last turn ran on.
    expect(drawerHtml).toContain('Last turn ran on retired-box');

    // Without the handler, the drawer renders no Runner card.
    const drawerPlainHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="context"
        onChangeTab={vi.fn()}
        session={pinnedSession}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerPlainHtml).not.toContain('data-testid="runner-card"');

    // NewSessionModal pre-selects the project default with an inherited hint.
    const pinnedProject: ProjectDto = {
      id: 'proj-pinned',
      slug: 'pinned',
      name: 'Pinned Project',
      description: '',
      icon: 'folder',
      color: '#6366f1',
      instructions: '',
      links: [],
      defaultRoutingPreset: null,
      homelabNamespaces: [],
      requiredLabels: [],
      preferredRunner: 'role:pooled',
      useWorktrees: true,
      securityScanEnabled: false,
      pinned: false,
      archivedAt: null,
      repoIds: [sampleRepo.id],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const modalHtml = renderToStaticMarkup(
      <NewSessionModal
        projects={[pinnedProject]}
        defaultProjectId="proj-pinned"
        repos={[sampleRepo]}
        defaultRepoId={null}
        providerStatuses={[sampleProviderStatus]}
        runners={runners}
        runnerTokens={runnerTokens}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestAddRepo={vi.fn()}
      />,
    );
    expect(modalHtml).toContain('Runner (optional)');
    expect(modalHtml).toContain('Inherited from project:');
    expect(modalHtml).toContain('>Pooled<');
    expect(modalHtml).toContain('value="role:pooled"');
    expect(modalHtml).toContain('Pooled (any cluster runner)');
    expect(modalHtml).toContain('Offline · chris-desktop-token');

    // Project Default Runner selector (RunnerSettingsFields) with dedicated note.
    const settingsHtml = renderToStaticMarkup(
      <RunnerSettingsFields
        requiredLabels={[]}
        onChangeRequiredLabels={vi.fn()}
        useWorktrees={true}
        onChangeUseWorktrees={vi.fn()}
        preferredRunner="runner:chris-desktop"
        onChangePreferredRunner={vi.fn()}
        runners={runners}
        runnerTokens={runnerTokens}
      />,
    );
    expect(settingsHtml).toContain('Default Runner');
    expect(settingsHtml).toContain('value="runner:chris-desktop"');
    expect(settingsHtml).toContain('Dedicated runner');
  });

  it('renders the Composer context meter pill and SideDrawer Context Usage card, and hides persistent memory toggles', () => {
    const contextUsage = {
      currentContextTokens: 43_520,
      contextWindowTokens: 200_000,
      lastInputTokens: 1_200,
      lastOutputTokens: 340,
      lastCacheReadTokens: 40_000,
      lastCacheWriteTokens: 2_000,
      totalInputTokens: 10_000,
      totalOutputTokens: 2_400,
      totalCacheReadTokens: 120_000,
      totalCacheWriteTokens: 4_000,
      totalCostUsd: 0.42,
      turnCount: 5,
      model: 'claude-sonnet-4-5',
      providerId: 'copilot',
      updatedAt: '2026-12-08T12:00:00.000Z',
    };

    const composerHtml = renderToStaticMarkup(
      <Composer
        session={sampleSession}
        providerStatuses={[sampleProviderStatus]}
        isRunning={false}
        contextUsage={contextUsage}
        onSend={vi.fn(async () => {})}
        onChangeMode={vi.fn(async () => {})}
        onChangeRouting={vi.fn(async () => {})}
        onToggleHomelab={vi.fn(async () => {})}
        onCancel={vi.fn(async () => {})}
      />,
    );
    // Compact pill: `43.5k / 200k · 22%`
    expect(composerHtml).toContain('43.5k / 200k · 22%');
    expect(composerHtml).toContain('Session context usage');

    const drawerHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="context"
        onChangeTab={vi.fn()}
        session={sampleSession}
        contextUsage={contextUsage}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerHtml).toContain('Context Usage');
    expect(drawerHtml).toContain('43.5k / 200k tokens');
    expect(drawerHtml).toContain('22%');
    expect(drawerHtml).toContain('claude-sonnet-4-5');
    expect(drawerHtml).toContain('est. $0.42');
    // Persistent memory is always on: no opt-in toggle remains in the drawer
    // or the new-session modal.
    expect(drawerHtml).not.toContain('Persistent Memory');
    expect(drawerHtml).not.toContain('agentmesh-memory');

    const breakdownHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="context"
        onChangeTab={vi.fn()}
        session={sampleSession}
        contextUsage={{
          ...contextUsage,
          contextBreakdown: {
            source: 'native',
            items: [
              { key: 'system_prompt', label: 'System Prompt', tokens: 3_200 },
              { key: 'mcp_tools', label: 'MCP Tools', tokens: 4_800, detail: 'agentmesh-memory' },
              { key: 'messages', label: 'Messages', tokens: 12_000 },
              { key: 'skills', label: 'Skills', tokens: 0 },
            ],
          },
        }}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(breakdownHtml).toContain('data-testid="context-breakdown-bar"');
    expect(breakdownHtml).toContain('data-testid="context-breakdown-list"');
    expect(breakdownHtml).toContain('exact');
    expect(breakdownHtml).toContain('System Prompt');
    expect(breakdownHtml).toContain('MCP Tools');
    expect(breakdownHtml).toContain('Messages');
    expect(breakdownHtml).not.toContain('Skills');

    const estimatedAgyHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="context"
        onChangeTab={vi.fn()}
        session={sampleSession}
        contextUsage={{
          ...contextUsage,
          model: 'gemini-4-hydrogen-high',
          currentContextTokens: 306_400,
          contextWindowTokens: 1_048_576,
          contextBreakdown: {
            source: 'estimated',
            items: [
              { key: 'messages', label: 'Messages', tokens: 60_000 },
              { key: 'reasoning', label: 'Reasoning / Thinking', tokens: 45_000 },
              { key: 'tool_io', label: 'Tool I/O', tokens: 90_000 },
              {
                key: 'unattributed',
                label: 'Harness & Unattributed',
                tokens: 111_400,
                detail:
                  'CLI system prompt, built-in tool schemas, internal/truncated tool & subagent context, and tokenizer variance',
              },
            ],
          },
        }}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(estimatedAgyHtml).toContain('gemini-4-hydrogen-high');
    expect(estimatedAgyHtml).toContain('306.4k / 1.05M tokens');
    expect(estimatedAgyHtml).toContain('est.');
    expect(estimatedAgyHtml).toContain('Reasoning / Thinking');
    expect(estimatedAgyHtml).toContain('bg-fuchsia-400');
    expect(estimatedAgyHtml).toContain('Harness &amp; Unattributed');
    expect(estimatedAgyHtml).toContain(
      'title="CLI system prompt, built-in tool schemas, internal/truncated tool &amp; subagent context, and tokenizer variance"',
    );

    const composerPopoverHtml = renderToStaticMarkup(
      <Composer
        session={sampleSession}
        providerStatuses={[sampleProviderStatus]}
        isRunning={false}
        initialContextMenuOpen={true}
        contextUsage={{
          ...contextUsage,
          contextBreakdown: {
            source: 'native',
            items: [
              { key: 'system_prompt', label: 'System Prompt', tokens: 3_200 },
              { key: 'mcp_tools', label: 'MCP Tools', tokens: 4_800, detail: 'agentmesh-memory' },
              { key: 'messages', label: 'Messages', tokens: 12_000 },
            ],
          },
        }}
        onSend={vi.fn(async () => {})}
        onChangeMode={vi.fn(async () => {})}
        onChangeRouting={vi.fn(async () => {})}
        onToggleHomelab={vi.fn(async () => {})}
        onCancel={vi.fn(async () => {})}
      />,
    );
    expect(composerPopoverHtml).toContain('data-testid="composer-context-popover"');
    expect(composerPopoverHtml).toContain('data-testid="context-breakdown-bar"');
    expect(composerPopoverHtml).toContain('data-testid="context-breakdown-list"');
    expect(composerPopoverHtml).toContain('System Prompt');
    expect(composerPopoverHtml).toContain('MCP Tools');
    expect(composerPopoverHtml).toContain('Messages');

    const modalHtml = renderToStaticMarkup(
      <NewSessionModal
        projects={[]}
        defaultProjectId={null}
        repos={[sampleRepo]}
        defaultRepoId={sampleRepo.id}
        providerStatuses={[sampleProviderStatus]}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestAddRepo={vi.fn()}
      />,
    );
    expect(modalHtml).not.toContain('Enable Persistent Memory');
  });

  it('renders SideDrawer Ship stepper and Spec Approve & Execute Plan card', () => {
    const shipStatus: ShipStatusResponse = {
      shipRun: {
        id: 'ship-1',
        sessionId: 'sess-1',
        branchName: 'agentmesh/v3-pwa',
        prNumber: 42,
        prUrl: 'https://github.com/ckingdon/agent-mesh/pull/42',
        ciStatus: 'failing',
        ciFixAttempts: 2,
        status: 'ci_fixing',
        updatedAt: '2026-12-01T15:00:00.000Z',
      },
      history: [],
    };

    const shipHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="ship"
        onChangeTab={vi.fn()}
        session={sampleSession}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={shipStatus}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );

    expect(shipHtml).toContain('PR #42');
    expect(shipHtml).toContain('Auto-fix attempts: 2');
    expect(shipHtml).toContain('Cancel Ship');

    const specHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="spec"
        onChangeTab={vi.fn()}
        session={sampleSession}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={shipStatus}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );

    expect(specHtml).toContain('Approve &amp; Execute Plan');
    expect(specHtml).toContain('Start Plan Execution');
  });

  it('renders PR CI jobs, Release Pipeline steps, TopBar live ship pill, and waits for pipeline before marking Released done', () => {
    const releasingShipStatus: ShipStatusResponse = {
      shipRun: {
        id: 'ship-rel-1',
        sessionId: 'sess-1',
        branchName: 'agentmesh/v3-pwa',
        prNumber: 77,
        prUrl: 'https://github.com/ckingdon/agent-mesh/pull/77',
        ciStatus: 'passing',
        ciFixAttempts: 0,
        mergedAt: '2026-12-11T03:02:00.000Z',
        releaseTag: 'v3.19.0',
        releaseUrl: null,
        status: 'releasing',
        pipelineDetails: {
          prHeadSha: 'sha-pr-77',
          prChecks: [
            {
              id: 101,
              name: 'Typecheck, Build & Test',
              workflowName: 'CI',
              status: 'completed',
              conclusion: 'success',
              detailsUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/1/job/101',
              steps: [
                { number: 1, name: 'Run Vitest', status: 'completed', conclusion: 'success' },
              ],
            },
          ],
          releaseTargetSha: 'sha-rel-77',
          releaseTaggedAt: '2026-12-11T03:02:30.000Z',
          releaseWorkflowStatus: 'running',
          releaseWorkflowRuns: [
            {
              id: 9001,
              name: 'Release',
              status: 'in_progress',
              conclusion: null,
              htmlUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/9001',
              jobs: [
                {
                  id: 301,
                  name: 'publish-containers-and-helm',
                  status: 'in_progress',
                  conclusion: null,
                  detailsUrl: 'https://github.com/ckingdon/agent-mesh/actions/runs/9001/job/301',
                  steps: [
                    { number: 1, name: 'Checkout', status: 'completed', conclusion: 'success' },
                    { number: 2, name: 'Build & Push Server Image', status: 'in_progress', conclusion: null },
                  ],
                },
              ],
            },
          ],
          releasePublished: false,
          releaseDraft: false,
        },
        updatedAt: '2026-12-11T03:03:00.000Z',
      },
      history: [],
    };

    const releasingHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="ship"
        onChangeTab={vi.fn()}
        session={sampleSession}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={releasingShipStatus}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );

    expect(releasingHtml).toContain('Typecheck, Build &amp; Test');
    expect(releasingHtml).toContain('Release Pipeline');
    expect(releasingHtml).toContain('publish-containers-and-helm');
    // Auto-expanded because job is in_progress
    expect(releasingHtml).toContain('Build &amp; Push Server Image');
    expect(releasingHtml).toContain('Waiting for release pipeline');
    // Must not render the releaseTag as a completed release link while releasing
    expect(releasingHtml).not.toContain('Tag v3.19.0');

    const topBarHtml = renderToStaticMarkup(
      <TopBar
        activeView="chat"
        onChangeView={vi.fn()}
        session={sampleSession}
        repo={sampleRepo}
        serverHealthy={true}
        streamConnection="connected"
        workHoursOverride="auto"
        workHoursBusy={false}
        onChangeWorkHours={vi.fn()}
        degradedProviderCount={0}
        pushState="unsubscribed"
        pushBusy={false}
        onTogglePush={vi.fn()}
        theme="dark"
        onToggleTheme={vi.fn()}
        onToggleSidebar={vi.fn()}
        rightDrawerOpen={false}
        onToggleRightDrawer={vi.fn()}
        shipRun={releasingShipStatus.shipRun}
        onOpenShipDrawer={vi.fn()}
      />,
    );

    expect(topBarHtml).toContain('topbar-ship-pill');
    expect(topBarHtml).toContain('Release 0/1 · publish-containers-and-helm');
    expect(topBarHtml).toContain('Build &amp; Push Server Image');
  });

  it('renders RoutingConsole with provider schedule window, CLI auth badges, and Reset Health', () => {
    const cliAuthStatus: CliAuthStatusResponse = {
      runnerOnline: true,
      statuses: [
        { harness: 'agy', available: true, authenticated: false, detail: 'Not logged in' },
        { harness: 'copilot', available: true, authenticated: true, authMethod: 'oauth' },
        { harness: 'claude', available: false, authenticated: false, detail: 'Binary not found' },
        { harness: 'codex', available: true, authenticated: false },
      ],
      error: null,
    };

    const html = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[sampleProviderStatus]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
        onPolicySaved={vi.fn()}
        initialCliAuthStatus={cliAuthStatus}
      />,
    );

    expect(html).toContain('CLI Authentication');
    expect(html).toContain('Signed in');
    expect(html).toContain('Sign in needed');
    expect(html).toContain('CLI missing');
    expect(html).toContain('Re-authenticate');
    expect(html).toContain('Sign In');
    expect(html).toContain('GitHub Copilot');
    expect(html).toContain('Mon–Fri 08:00–17:00 America/Toronto');
    expect(html).toContain('Reset Health');
    expect(html).toContain('Routing Tiers &amp; Failover');
    expect(html).toContain('Mode Defaults');
    expect(html).toContain('Plan Mode');
    expect(html).toContain('Chat / Build');
    expect(html).toContain('Cross-tier fallback');
    expect(html).toContain('claude-opus-4');
    expect(html).toContain('gpt-4o-mini');
    expect(html).not.toContain('Unknown provider');
    expect(html).not.toContain('Automatic Escalation');
    expect(html).toContain('Refresh Status &amp; Quotas');
    // Unsupported provider omits Remaining Quota block cleanly
    expect(html).not.toContain('Remaining Quota');

    // Dirty/saving draft protection + dangling provider pruning helpers
    expect(shouldSyncPolicyFromProp(false, false)).toBe(true);
    expect(shouldSyncPolicyFromProp(true, false)).toBe(false);
    expect(shouldSyncPolicyFromProp(false, true)).toBe(false);

    const pruned = prunePolicyDraftTiers(samplePolicy, new Set(['copilot']));
    expect(pruned.tiers.high).toEqual([{ providerId: 'copilot', modelId: 'claude-opus-4' }]);
  });

  it('renders Remaining Quota windows for supported providers in RoutingConsole', () => {
    const withQuota: ProviderStatusItem = {
      ...sampleProviderStatus,
      providerQuota: {
        providerId: sampleProviderStatus.provider.id,
        source: 'copilot',
        supported: true,
        plan: 'individual',
        windows: [
          {
            id: 'premium_interactions',
            label: 'Premium requests',
            remainingPct: 70,
            used: 90,
            remaining: 210,
            limit: 300,
            unit: 'requests',
            unlimited: false,
            resetsAt: '2099-01-01T00:00:00.000Z',
          },
        ],
        checkedAt: '2026-12-03T12:00:00.000Z',
      },
    };

    const html = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[withQuota]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
      />,
    );

    expect(html).toContain('Remaining Quota');
    expect(html).toContain('individual');
    expect(html).toContain('Premium requests');
    expect(html).toContain('210/300 left');
    expect(html).toContain('width:70%');
  });

  it('renders Runner offline state in RoutingConsole CLI Authentication strip', () => {
    const offlineStatus: CliAuthStatusResponse = {
      runnerOnline: false,
      statuses: [],
      error: 'No online runner connected',
    };

    const html = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[sampleProviderStatus]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
        initialCliAuthStatus={offlineStatus}
      />,
    );

    expect(html).toContain('Runner offline');
  });

  it('renders CliLoginModal with detected OAuth link, device code copy banner, and controls', () => {
    const rawOutput =
      '\u001b[32mOpen https://github.com/login/device and enter code \u001b[1mABCD-1234\u001b[0m\r\n';
    const cleaned = stripAnsi(rawOutput);
    expect(cleaned).toBe('Open https://github.com/login/device and enter code ABCD-1234\n');

    const hints = extractLoginHints(
      'Date 2026-12-02: Visit https://github.com/login/device. Enter WDJB-MJHT to continue.',
    );
    expect(hints.urls).toEqual(['https://github.com/login/device']);
    expect(hints.deviceCodes).toEqual(['WDJB-MJHT']);

    // Full OSC 8 Google OAuth URL (agy wraps visible text across lines while emitting full URL in OSC 8)
    const fullGoogleUrl =
      'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&state=Q_hAFo59';
    const rawAgyPty =
      ` \u001b[34;4m\u001b]8;id=abc;${fullGoogleUrl}\u0007https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1071006060591-tmhssin2h21l\u001b[m\u001b]8;;\u0007\r\n` +
      ` - Terms of Service: https://antigravity.google/terms\r\n` +
      ` - Privacy Policy: https://policies.google.com/privacy\r\n`;
    const agyHints = extractLoginHints(rawAgyPty);
    expect(agyHints.urls).toEqual([fullGoogleUrl]);

    // Hard-wrapped plain URL without OSC 8 should also stitch cleanly
    const wrappedPlain =
      'Open:\n  https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-\n  5944d1962f5e&response_type=code&state=xyz123\n\nPaste code below:';
    const wrappedHints = extractLoginHints(wrappedPlain);
    expect(wrappedHints.urls).toEqual([
      'https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&state=xyz123',
    ]);

    expect(appendTerminalOutput('abcdef', 'ghij', 6)).toBe('efghij');

    // Pure ANSI control/alt-screen sequences should not count as visible output
    expect(hasVisibleTerminalOutput('\u001b[?1049h\u001b[?25l\u001b[2J\r\n   ')).toBe(false);
    expect(hasVisibleTerminalOutput('\u001b[?1049hOpen https://example.com\r\n')).toBe(true);

    const html = renderToStaticMarkup(
      <CliLoginModal
        harness="copilot"
        cliProfile="work"
        onClose={vi.fn()}
        onCompleted={vi.fn()}
        initialState={{
          status: 'running',
          output: rawOutput,
        }}
      />,
    );

    expect(html).toContain('Sign in to GitHub Copilot (copilot)');
    expect(html).toContain('Interactive session running');
    expect(html).toContain('profile: work');
    expect(html).toContain('href="https://github.com/login/device"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('ABCD-1234');
    expect(html).toContain('Copy URL');
    expect(html).toContain('Plain Text');
    expect(html).toContain('B received');
    expect(html).toContain('Arrow Up');
    expect(html).toContain('Tab');
    expect(html).toContain('Shift+Tab');
    expect(html).toContain('Space');
    expect(html).toContain('Send');
    expect(html).toContain('Enter');
    expect(html).toContain('Esc');
    expect(html).toContain('Ctrl+C');
    expect(html).toContain('Ctrl');
    expect(html).toContain('More');
    expect(html).toContain('Restart');
    expect(html).toContain('Done');
    // xterm host must never be hidden (display: none breaks xterm.js cell measurement & fit)
    expect(html).toMatch(/data-testid="cli-login-xterm-host"[^>]*class="h-full w-full"/);
    expect(html).not.toMatch(/data-testid="cli-login-xterm-host"[^>]*\bhidden\b/);
  });

  it('renders ProviderFormModal with discovered model picker and requiresAuth sign-in prompt', () => {
    const cliAuthStatus: CliAuthStatusResponse = {
      runnerOnline: true,
      statuses: [{ harness: 'copilot', available: true, authenticated: true }],
      error: null,
    };

    const discoveryWithModels: DiscoverModelsResponse = {
      runnerOnline: true,
      harness: 'copilot',
      models: [
        {
          id: 'claude-sonnet-4.5',
          displayName: 'Claude Sonnet 4.5',
          description: 'Primary coding model',
          source: 'cli',
          contextWindowTokens: 1_000_000,
        },
        {
          id: 'gpt-5',
          displayName: 'GPT-5',
          source: 'alias',
          contextWindowTokens: 512_000,
        },
      ],
      requiresAuth: false,
      detail: null,
      error: null,
    };

    const htmlWithModels = renderToStaticMarkup(
      <ProviderFormModal
        provider={sampleProviderStatus.provider}
        cliAuthStatus={cliAuthStatus}
        onOpenCliLogin={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
        initialDiscovery={discoveryWithModels}
      />,
    );

    expect(htmlWithModels).toContain('requires no API key');
    expect(htmlWithModels).toContain('Sign in to copilot');
    expect(htmlWithModels).toContain('Discover Models');
    expect(htmlWithModels).toContain('Discovered Models (2)');
    expect(htmlWithModels).toContain('claude-sonnet-4.5');
    expect(htmlWithModels).toContain('Claude Sonnet 4.5');
    expect(htmlWithModels).toContain('Primary coding model');
    expect(htmlWithModels).toContain('1M ctx');
    expect(htmlWithModels).toContain('512k ctx');
    expect(htmlWithModels).toContain('gpt-5');

    const discoveryRequiresAuth: DiscoverModelsResponse = {
      runnerOnline: true,
      harness: 'copilot',
      models: [],
      requiresAuth: true,
      detail: 'Run copilot login first',
      error: null,
    };

    const htmlRequiresAuth = renderToStaticMarkup(
      <ProviderFormModal
        provider={null}
        cliAuthStatus={{
          runnerOnline: true,
          statuses: [{ harness: 'copilot', available: true, authenticated: false }],
          error: null,
        }}
        onOpenCliLogin={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
        initialDiscovery={discoveryRequiresAuth}
      />,
    );

    expect(htmlRequiresAuth).toContain('Sign in needed');
    expect(htmlRequiresAuth).toContain('Authentication required to list models');
    expect(htmlRequiresAuth).toContain('Run copilot login first');
    expect(htmlRequiresAuth).toContain('Sign in to discover models');
  });

  it('renders companion login card in RoutingConsole, companion mode in CliLoginModal, and wrapper/env fields in ProviderFormModal', () => {
    const cliAuthStatusWithCompanion: CliAuthStatusResponse = {
      runnerOnline: true,
      statuses: [{ harness: 'codex', available: true, authenticated: false }],
      companion: {
        configured: true,
        name: 'aip',
        available: true,
        authenticated: null,
        detail: 'Companion login configured',
      },
      error: null,
    };

    const consoleHtml = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[sampleProviderStatus]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onRefreshAll={vi.fn(async () => {})}
        onChangeWorkHours={vi.fn(async () => {})}
        initialCliAuthStatus={cliAuthStatusWithCompanion}
      />,
    );

    expect(consoleHtml).toContain('aip');
    expect(consoleHtml).toContain('companion');
    expect(consoleHtml).toContain('Configured');
    expect(consoleHtml).toContain('Sign in to aip');

    const companionModalHtml = renderToStaticMarkup(
      <CliLoginModal
        target="companion"
        companionName="aip"
        onClose={vi.fn()}
        onCompleted={vi.fn()}
        initialState={{
          status: 'running',
          output: 'Open https://aip.example.com/device and enter code: AIP1-2345',
        }}
      />,
    );

    expect(companionModalHtml).toContain('Sign in to aip');
    expect(companionModalHtml).toContain('https://aip.example.com/device');
    expect(companionModalHtml).toContain('AIP1-2345');

    const corruptModalHtml = renderToStaticMarkup(
      <CliLoginModal
        target="companion"
        companionName="aip"
        onClose={vi.fn()}
        onCompleted={vi.fn()}
        initialState={{
          status: 'exited',
          output: 'aip: credential corrupt storage',
          exitCode: 1,
        }}
      />,
    );
    expect(corruptModalHtml).toContain('Corrupt aip credential storage detected');
    expect(corruptModalHtml).toContain('Click Restart to clear the corrupt file');

    const wrapperProviderHtml = renderToStaticMarkup(
      <ProviderFormModal
        provider={{
          ...sampleProviderStatus.provider,
          harnessType: 'codex',
          commandPrefix: ['aip'],
          envKeys: ['AIP_ENV', 'CUSTOM_ENDPOINT'],
        }}
        cliAuthStatus={cliAuthStatusWithCompanion}
        onOpenCliLogin={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />,
    );

    expect(wrapperProviderHtml).toContain('CLI Companion (optional)');
    expect(wrapperProviderHtml).toContain('CLI Wrapper Override (optional)');
    expect(wrapperProviderHtml).toContain('Handled by wrapper (aip)');
    expect(wrapperProviderHtml).toContain('Custom Environment Variables (optional)');

    // Multi-line companion status + token quota bar rendering
    const multiCompanionAuth: CliAuthStatusResponse = {
      runnerOnline: true,
      statuses: [],
      companions: [
        {
          id: 'comp-aip',
          configured: true,
          name: 'AIP',
          binary: 'aip',
          source: 'db',
          installConfigured: true,
          available: true,
          authenticated: true,
          detail: 'signed in as ckchessmaster\ntokens used today: 0 of 100000000',
        },
      ],
      error: null,
    };
    const tokenQuotaProvider: ProviderStatusItem = {
      ...sampleProviderStatus,
      providerQuota: {
        providerId: sampleProviderStatus.provider.id,
        source: 'companion',
        supported: true,
        plan: 'aip',
        windows: [
          {
            id: 'companion_usage',
            label: 'Daily tokens',
            remainingPct: 100,
            used: 0,
            remaining: 100_000_000,
            limit: 100_000_000,
            unit: 'tokens',
            unlimited: false,
            resetsAt: null,
          },
        ],
        checkedAt: '2026-12-03T12:00:00.000Z',
      },
    };
    const multiHtml = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[tokenQuotaProvider]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onRefreshAll={vi.fn(async () => {})}
        onChangeWorkHours={vi.fn(async () => {})}
        initialCliAuthStatus={multiCompanionAuth}
      />,
    );
    expect(multiHtml).toContain('Add Companion');
    expect(multiHtml).toContain('signed in as ckchessmaster');
    expect(multiHtml).toContain('tokens used today: 0 of 100000000');
    expect(multiHtml).toContain('Daily tokens');
    expect(multiHtml).toContain('0 / 100.00M');
    expect(wrapperProviderHtml).toContain('AIP_ENV');
    expect(wrapperProviderHtml).toContain('CUSTOM_ENDPOINT');
  });

  it('renders global GitHub PATs in RoutingConsole and PAT selector in RepoModal', () => {
    const pats: GitHubPatDto[] = [
      {
        id: 'pat-1',
        name: 'Personal',
        isDefault: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'pat-2',
        name: 'Work Org',
        isDefault: false,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];

    const consoleHtml = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[sampleProviderStatus]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
        githubPats={pats}
        onRefreshGitHubPats={vi.fn(async () => {})}
        initialCliAuthStatus={{ runnerOnline: true, statuses: [], error: null }}
      />,
    );

    expect(consoleHtml).toContain('GitHub PATs (2)');
    expect(consoleHtml).toContain('Add GitHub PAT');
    expect(consoleHtml).toContain('Personal');
    expect(consoleHtml).toContain('Work Org');
    expect(consoleHtml).toContain('Used by repos set to Default');
    expect(consoleHtml).toContain('Set Default');

    const patModalHtml = renderToStaticMarkup(
      <GitHubPatFormModal
        pat={null}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />,
    );
    expect(patModalHtml).toContain('Add GitHub PAT');
    expect(patModalHtml).toContain('Set as default PAT for repositories');

    const repoModalHtml = renderToStaticMarkup(
      <RepoModal
        repo={{ ...sampleRepo, githubPatMode: 'specific', githubPatId: 'pat-2' }}
        githubPats={pats}
        onManageGitHubPats={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );

    expect(repoModalHtml).toContain('Use Global Default (Personal)');
    expect(repoModalHtml).toContain('Personal (Default)');
    expect(repoModalHtml).toContain('Work Org');
    expect(repoModalHtml).toContain('None (no GitHub PAT)');
    expect(repoModalHtml).toContain('Manage global PATs');
    expect(repoModalHtml).toContain('Create GitHub Release from AgentMesh');
    expect(repoModalHtml).not.toContain('type="password"');
  });

  it('renders Sidebar hybrid Chats + Projects tree, ProjectDashboard tabs, ReposView, and SideDrawer Context/Promote/Scratch states', () => {
    const sampleProject: ProjectDto = {
      id: 'proj-1',
      slug: 'home-server',
      name: 'Home Server',
      description: 'K8s and homelab automation',
      icon: 'server',
      color: '#10b981',
      instructions: 'Always verify K8s namespace before deploying.',
      links: [{ id: 'lnk-1', title: 'Grafana', url: 'https://grafana.local' }],
      defaultRoutingPreset: 'medium',
      homelabNamespaces: ['kube-system'],
      requiredLabels: [],
      preferredRunner: null,
      useWorktrees: true,
      securityScanEnabled: false,
      pinned: true,
      archivedAt: null,
      repoIds: ['repo-1'],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const projectSession: SessionDto = {
      ...sampleSession,
      id: 'sess-proj-1',
      projectId: 'proj-1',
      repoId: null,
      branchName: null,
      worktreePath: '/scratch/sess-proj-1',
      title: 'Cluster Upgrade Plan',
      projectContextSelection: {
        fileIds: ['file-1'],
        artifactIds: [],
        envKeys: ['CF_API_TOKEN'],
      },
    };

    const sidebarHtml = renderToStaticMarkup(
      <Sidebar
        open={true}
        onCloseMobile={vi.fn()}
        projects={[sampleProject]}
        activeProjectId="proj-1"
        repos={[sampleRepo]}
        sessions={[sampleSession, projectSession]}
        activeSessionId={sampleSession.id}
        activeView="project"
        onSelectSession={vi.fn()}
        onSelectProject={vi.fn()}
        onOpenNewProject={vi.fn()}
        onOpenNewSession={vi.fn()}
        onUpdateSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onOpenReposView={vi.fn()}
        onOpenRoutingConsole={vi.fn()}
        showSignOut={false}
        onSignOut={vi.fn()}
      />,
    );

    expect(sidebarHtml).toContain('Chats (1)');
    expect(sidebarHtml).toContain('Projects (1)');
    expect(sidebarHtml).toContain('Home Server');
    expect(sidebarHtml).toContain('Cluster Upgrade Plan');
    expect(sidebarHtml).toContain('New Project');
    expect(sidebarHtml).toContain('Repositories');

    const projectDetail: ProjectDetailResponse = {
      project: sampleProject,
      repos: [{ ...sampleRepo, isPrimary: true }],
      files: [
        {
          id: 'file-1',
          projectId: 'proj-1',
          filename: 'cluster-topology.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 2048,
          storageKey: 'sessions/project-proj-1/cluster-topology.pdf',
          url: '/api/attachments/sessions/project-proj-1/cluster-topology.pdf',
          sha256: null,
          createdAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      artifacts: [
        {
          id: 'art-1',
          projectId: 'proj-1',
          name: 'architecture.md',
          kind: 'spec',
          content: '# Architecture\n3 control-plane nodes',
          version: 1,
          sourceSessionId: 'sess-proj-1',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      envVars: [
        {
          id: 'env-1',
          projectId: 'proj-1',
          key: 'CF_API_TOKEN',
          isSecret: true,
          description: 'Cloudflare API token',
          hasValue: true,
          valuePreview: null,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ],
      usage: {
        since: null,
        until: null,
        totals: {
          turns: 4,
          successTurns: 4,
          failoverTurns: 0,
          errorTurns: 0,
          inputTokens: 1200,
          outputTokens: 600,
          costUsd: 0.04,
          durationMs: 1200,
        },
        byProvider: [],
        byDay: [],
        byPhase: [],
      },
      shipRuns: [],
    };

    const overviewHtml = renderToStaticMarkup(
      <ProjectDashboard
        detail={projectDetail}
        allRepos={[sampleRepo]}
        sessions={[sampleSession, projectSession]}
        providerStatuses={[sampleProviderStatus]}
        initialTab="overview"
        onSelectSession={vi.fn()}
        onCreateSession={vi.fn(async () => {})}
        onUpdateSession={vi.fn(async () => {})}
        onDeleteSession={vi.fn(async () => {})}
        onOpenNewRepoAndLink={vi.fn()}
        onOpenEditRepo={vi.fn()}
        onUpdateProject={vi.fn(async () => {})}
        onDeleteProject={vi.fn(async () => {})}
        onRefreshDetail={vi.fn(async () => {})}
      />,
    );
    expect(overviewHtml).toContain('Start a session in Home Server');
    expect(overviewHtml).toContain('Estimated Spend');
    expect(overviewHtml).toContain('$0.04');
    expect(overviewHtml).toContain('Linked Repos (1)');
    expect(overviewHtml).toContain('Grafana');

    const filesHtml = renderToStaticMarkup(
      <ProjectDashboard
        detail={projectDetail}
        allRepos={[sampleRepo]}
        sessions={[sampleSession, projectSession]}
        providerStatuses={[sampleProviderStatus]}
        initialTab="files"
        onSelectSession={vi.fn()}
        onCreateSession={vi.fn(async () => {})}
        onUpdateSession={vi.fn(async () => {})}
        onDeleteSession={vi.fn(async () => {})}
        onOpenNewRepoAndLink={vi.fn()}
        onOpenEditRepo={vi.fn()}
        onUpdateProject={vi.fn(async () => {})}
        onDeleteProject={vi.fn(async () => {})}
        onRefreshDetail={vi.fn(async () => {})}
      />,
    );
    expect(filesHtml).toContain('cluster-topology.pdf');
    expect(filesHtml).toContain('architecture.md');

    const settingsHtml = renderToStaticMarkup(
      <ProjectDashboard
        detail={projectDetail}
        allRepos={[sampleRepo]}
        sessions={[sampleSession, projectSession]}
        providerStatuses={[sampleProviderStatus]}
        initialTab="settings"
        onSelectSession={vi.fn()}
        onCreateSession={vi.fn(async () => {})}
        onUpdateSession={vi.fn(async () => {})}
        onDeleteSession={vi.fn(async () => {})}
        onOpenNewRepoAndLink={vi.fn()}
        onOpenEditRepo={vi.fn()}
        onUpdateProject={vi.fn(async () => {})}
        onDeleteProject={vi.fn(async () => {})}
        onRefreshDetail={vi.fn(async () => {})}
      />,
    );
    expect(settingsHtml).toContain('Custom Instructions');
    expect(settingsHtml).toContain('CF_API_TOKEN');
    expect(settingsHtml).toContain('secret ••••••');
    expect(settingsHtml).toContain('Delete Project');

    const reposViewHtml = renderToStaticMarkup(
      <ReposView
        repos={[sampleRepo]}
        projects={[sampleProject]}
        onOpenNewRepo={vi.fn()}
        onOpenEditRepo={vi.fn()}
        onOpenProject={vi.fn()}
      />,
    );
    expect(reposViewHtml).toContain('Shared Repository Registry');
    expect(reposViewHtml).toContain('agent-mesh');
    expect(reposViewHtml).toContain('Home Server');

    const drawerContextHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="context"
        onChangeTab={vi.fn()}
        session={projectSession}
        projectDetail={projectDetail}
        onUpdateProjectContextSelection={vi.fn(async () => {})}
        onPromoteArtifactToProject={vi.fn(async () => {})}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerContextHtml).toContain('Always verify K8s namespace before deploying.');
    expect(drawerContextHtml).toContain('cluster-topology.pdf');
    expect(drawerContextHtml).toContain('CF_API_TOKEN');

    const drawerScratchChangesHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="changes"
        onChangeTab={vi.fn()}
        session={projectSession}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerScratchChangesHtml).toContain('isolated scratch workspace');

    const drawerPromoteHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="spec"
        onChangeTab={vi.fn()}
        session={projectSession}
        projectDetail={projectDetail}
        onPromoteArtifactToProject={vi.fn(async () => {})}
        artifacts={[
          {
            id: 'sa-1',
            sessionId: projectSession.id,
            name: 'spec.md',
            kind: 'spec',
            content: '# Spec',
            version: 1,
            updatedAt: '2026-12-01T00:00:00.000Z',
          },
        ]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerPromoteHtml).toContain('Promote to Project');

    const drawerFailedShipHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="ship"
        onChangeTab={vi.fn()}
        session={sampleSession}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={{
          shipRun: {
            id: 'ship-failed-1',
            sessionId: projectSession.id,
            branchName: 'agentmesh/test',
            prNumber: 99,
            prUrl: 'https://github.com/o/r/pull/99',
            ciStatus: 'failing',
            ciFixAttempts: 3,
            status: 'failed',
            lastError: 'CI failed (test) after exhausting 3 automated fix attempt(s)',
            mergedAt: null,
            releaseTag: null,
            releaseUrl: null,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:05:00.000Z',
          },
          history: [],
        }}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
        onRetryShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerFailedShipHtml).toContain('Continue / Retry Ship (+3 CI retries)');

    const drawerFailedReleaseHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="ship"
        onChangeTab={vi.fn()}
        session={sampleSession}
        artifacts={[]}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        shipStatus={{
          shipRun: {
            id: 'ship-failed-release',
            sessionId: projectSession.id,
            branchName: 'agentmesh/test',
            prNumber: 99,
            prUrl: 'https://github.com/o/r/pull/99',
            ciStatus: 'passing',
            ciFixAttempts: 0,
            status: 'failed',
            lastError: 'Release workflow failed for v1.8.2',
            mergedAt: '2026-12-01T00:03:00.000Z',
            releaseTag: 'v1.8.2',
            releaseUrl: null,
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:05:00.000Z',
          },
          history: [],
        }}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
        onRetryShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerFailedReleaseHtml).toContain('Re-run Failed Jobs');
    expect(drawerFailedReleaseHtml).toContain('Fix Release with Agent');
    expect(drawerFailedReleaseHtml).toContain('Re-tag from main');
    expect(drawerFailedReleaseHtml).toContain('Reuse v1.8.2');
    expect(drawerFailedReleaseHtml).toContain('Bump next');
    expect(drawerFailedReleaseHtml).toContain('Skip Release');

    const drawerBumpedReleaseHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="ship"
        onChangeTab={vi.fn()}
        session={sampleSession}
        artifacts={[]}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        shipStatus={{
          shipRun: {
            id: 'ship-failed-release-bump',
            sessionId: projectSession.id,
            branchName: 'agentmesh/test',
            prNumber: 99,
            prUrl: 'https://github.com/o/r/pull/99',
            ciStatus: 'passing',
            ciFixAttempts: 0,
            status: 'failed',
            lastError: 'Release workflow failed for v1.8.2',
            mergedAt: '2026-12-01T00:03:00.000Z',
            releaseTag: 'v1.8.2',
            releaseUrl: null,
            pipelineDetails: {
              prHeadSha: null,
              prChecks: [],
              releaseTargetSha: null,
              releaseTaggedAt: null,
              releaseWorkflowStatus: 'failing',
              releaseWorkflowRuns: [],
              releasePublished: false,
              releaseDraft: false,
              releaseRecoveryTag: null,
              releaseTagStrategy: 'bump',
              releaseRerunRequestedAt: null,
              updatedAt: '2026-12-01T00:05:00.000Z',
            },
            createdAt: '2026-12-01T00:00:00.000Z',
            updatedAt: '2026-12-01T00:05:00.000Z',
          },
          history: [],
        }}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
        onRetryShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerBumpedReleaseHtml).toMatch(
      /class="[^"]*bg-indigo-600 text-white[^"]*">Bump next<\/button>/,
    );

    const skillsHtml = renderToStaticMarkup(
      <SkillsView
        initialData={{
          runnerOnline: true,
          runnerError: null,
          skills: [
            {
              id: 'agentmesh:grill-me',
              name: 'grill-me',
              description: 'Design-tree interview workflow for Plan mode.',
              source: 'agentmesh',
              sourceLabel: 'AgentMesh',
              scope: 'builtin',
              filePath: null,
              slashCommand: '/grill-me',
              content: '# Plan Mode Interview\nWork in rounds.',
            },
            {
              id: 'agy:swarm',
              name: 'swarm',
              description: 'Parallel swarm coordinator',
              source: 'agy',
              sourceLabel: 'Antigravity (agy)',
              scope: 'builtin',
              filePath: '/root/.gemini/antigravity-cli/builtin/skills/native_swarm/SKILL.md',
              slashCommand: null,
              content: '# Swarm',
            },
          ],
        }}
        onStartWithSkill={vi.fn()}
      />,
    );
    expect(skillsHtml).toContain('Skills &amp; Workflows');
    expect(skillsHtml).toContain('Runner online');
    expect(skillsHtml).toContain('grill-me');
    expect(skillsHtml).toContain('/grill-me');
    expect(skillsHtml).toContain('Antigravity (agy)');
    expect(skillsHtml).toContain('Plan Mode Interview');
    expect(skillsHtml).toContain('Run in Active Session');
  });

  it('renders NewSessionModal with file upload button and clipboard paste support', () => {
    const modalHtml = renderToStaticMarkup(
      <NewSessionModal
        projects={[]}
        defaultProjectId={null}
        repos={[sampleRepo]}
        defaultRepoId={sampleRepo.id}
        providerStatuses={[sampleProviderStatus]}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestAddRepo={vi.fn()}
      />,
    );

    expect(modalHtml).toContain('Initial Prompt (optional)');
    expect(modalHtml).toContain('Attach File');
    expect(modalHtml).toContain('paste screenshots');
    expect(modalHtml).toContain('type="file"');

    const imgFile = new File(['png'], 'screenshot.png', { type: 'image/png' });
    const txtFile = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    const fakeItems = [
      { kind: 'string', type: 'text/plain', getAsFile: () => null },
      { kind: 'file', type: 'image/png', getAsFile: () => imgFile },
      { kind: 'file', type: 'text/plain', getAsFile: () => txtFile },
    ];

    expect(extractClipboardFiles(fakeItems)).toEqual([imgFile, txtFile]);
    expect(extractClipboardImageFiles(fakeItems)).toEqual([imgFile]);
  });

  it('surfaces project file staging sizes, limits, and over-limit warnings across ProjectDashboard, SideDrawer, and the New Session file picker', () => {
    const maxAttachmentBytes = 1_048_576; // 1 MiB (the settings schema minimum)
    const stagingProject: ProjectDto = {
      id: 'proj-staging',
      slug: 'staging',
      name: 'Staging Project',
      description: '',
      icon: 'folder',
      color: '#6366f1',
      instructions: '',
      links: [],
      defaultRoutingPreset: null,
      homelabNamespaces: [],
      requiredLabels: [],
      preferredRunner: null,
      useWorktrees: true,
      securityScanEnabled: false,
      pinned: false,
      archivedAt: null,
      repoIds: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const smallFile = {
      id: 'file-small',
      projectId: 'proj-staging',
      filename: 'small-notes.md',
      mimeType: 'text/markdown',
      sizeBytes: 2048, // 2.0 KB — under the limit, opted in
      storageKey: 'sessions/project-proj-staging/small-notes.md',
      url: '/api/attachments/sessions/project-proj-staging/small-notes.md',
      sha256: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const bigFile = {
      id: 'file-big',
      projectId: 'proj-staging',
      filename: 'huge-spec.pdf',
      mimeType: 'application/pdf',
      sizeBytes: 2_097_152, // 2.0 MB — over the 1 MiB limit
      storageKey: 'sessions/project-proj-staging/huge-spec.pdf',
      url: '/api/attachments/sessions/project-proj-staging/huge-spec.pdf',
      sha256: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const uncheckedFile = {
      id: 'file-unchecked',
      projectId: 'proj-staging',
      filename: 'unchecked.txt',
      mimeType: 'text/plain',
      sizeBytes: 4096, // 4.0 KB — under the limit, NOT opted in
      storageKey: 'sessions/project-proj-staging/unchecked.txt',
      url: '/api/attachments/sessions/project-proj-staging/unchecked.txt',
      sha256: null,
      createdAt: '2026-12-01T00:00:00.000Z',
    };

    const stagingDetail: ProjectDetailResponse = {
      project: stagingProject,
      repos: [],
      files: [smallFile, bigFile, uncheckedFile],
      artifacts: [],
      envVars: [],
      usage: {
        since: null,
        until: null,
        totals: {
          turns: 0,
          successTurns: 0,
          failoverTurns: 0,
          errorTurns: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
          durationMs: 0,
        },
        byProvider: [],
        byDay: [],
        byPhase: [],
      },
      shipRuns: [],
      maxAttachmentBytes,
    };

    // --- ProjectDashboard Files tab: live limit copy + over-limit badge ---
    const dashboardFilesHtml = renderToStaticMarkup(
      <ProjectDashboard
        detail={stagingDetail}
        allRepos={[sampleRepo]}
        sessions={[]}
        providerStatuses={[]}
        initialTab="files"
        onSelectSession={vi.fn()}
        onCreateSession={vi.fn(async () => {})}
        onUpdateSession={vi.fn(async () => {})}
        onDeleteSession={vi.fn(async () => {})}
        onOpenNewRepoAndLink={vi.fn()}
        onOpenEditRepo={vi.fn()}
        onUpdateProject={vi.fn(async () => {})}
        onDeleteProject={vi.fn(async () => {})}
        onRefreshDetail={vi.fn(async () => {})}
      />,
    );
    expect(dashboardFilesHtml).toContain('up to 1.0 MB per file');
    expect(dashboardFilesHtml).toContain('small-notes.md');
    expect(dashboardFilesHtml).toContain('huge-spec.pdf');
    // Only the over-limit file is flagged; the two under-limit files are not.
    expect(dashboardFilesHtml).toContain('Exceeds 1.0 MB staging limit — will be skipped');
    expect(dashboardFilesHtml.match(/will be skipped/g)).toHaveLength(1);

    // --- SideDrawer Context tab: sizes, over-limit badge, and "Not opted in" ---
    const drawerSession: SessionDto = {
      ...sampleSession,
      id: 'sess-staging',
      projectId: 'proj-staging',
      repoId: null,
      branchName: null,
      worktreePath: '/scratch/sess-staging',
      title: 'Staging session',
      // Only the small file is opted in; the big + unchecked files are not.
      projectContextSelection: { fileIds: ['file-small'], artifactIds: [], envKeys: [] },
    };
    const drawerContextHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="context"
        onChangeTab={vi.fn()}
        session={drawerSession}
        projectDetail={stagingDetail}
        onUpdateProjectContextSelection={vi.fn(async () => {})}
        onPromoteArtifactToProject={vi.fn(async () => {})}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerContextHtml).toContain('max 1.0 MB each');
    expect(drawerContextHtml).toContain('2.0 KB'); // small file size
    expect(drawerContextHtml).toContain('2.0 MB'); // big file size
    expect(drawerContextHtml).toContain('Exceeds 1.0 MB limit — skipped on turn');
    // The SideDrawer renders its body twice (desktop pane + mobile sheet), so each
    // file row appears twice. Exactly one file per render is under-limit-and-unchecked
    // ("Not opted in") and exactly one is over-limit (badge) — and the over-limit file
    // must show the badge INSTEAD of "Not opted in". Equal counts prove neither label
    // leaks onto the checked file or the over-limit file.
    const notOptedCount = (drawerContextHtml.match(/Not opted in/g) ?? []).length;
    const overLimitBadgeCount = (
      drawerContextHtml.match(/Exceeds 1\.0 MB limit — skipped on turn/g) ?? []
    ).length;
    expect(notOptedCount).toBeGreaterThan(0);
    expect(overLimitBadgeCount).toBeGreaterThan(0);
    expect(notOptedCount).toBe(overLimitBadgeCount);

    // --- New Session file picker (extracted presentational component) ---
    const pickerHtml = renderToStaticMarkup(
      <ProjectContextFilePicker
        files={[smallFile, bigFile, uncheckedFile]}
        maxStagingBytes={maxAttachmentBytes}
        selectedFileIds={['file-small']}
        onToggleFile={vi.fn()}
        onSelectAll={vi.fn()}
        onClearAll={vi.fn()}
      />,
    );
    expect(pickerHtml).toContain('2.0 KB');
    expect(pickerHtml).toContain('2.0 MB');
    expect(pickerHtml).toContain('Over 1.0 MB limit');
    expect(pickerHtml).toContain('Files are opt-in and only checked items stage into');
    expect(pickerHtml).toContain('.agentmesh/project-files/');

    // The picker renders nothing when there are no files.
    const emptyPickerHtml = renderToStaticMarkup(
      <ProjectContextFilePicker
        files={[]}
        maxStagingBytes={maxAttachmentBytes}
        selectedFileIds={[]}
        onToggleFile={vi.fn()}
        onSelectAll={vi.fn()}
        onClearAll={vi.fn()}
      />,
    );
    expect(emptyPickerHtml).toBe('');
  });

  it('renders mobile-responsive TopBar navigation, SkillsView back bar, SideDrawer diff wrap toggle, scrollable modals, and wrapped markdown tables', () => {
    const skillsTopBarHtml = renderToStaticMarkup(
      <TopBar
        activeView="skills"
        onChangeView={vi.fn()}
        session={sampleSession}
        repo={sampleRepo}
        serverHealthy={true}
        streamConnection="connected"
        workHoursOverride="auto"
        workHoursBusy={false}
        onChangeWorkHours={vi.fn()}
        degradedProviderCount={1}
        pushState="unsubscribed"
        pushBusy={false}
        onTogglePush={vi.fn()}
        theme="dark"
        onToggleTheme={vi.fn()}
        onToggleSidebar={vi.fn()}
        rightDrawerOpen={false}
        onToggleRightDrawer={vi.fn()}
      />,
    );
    expect(skillsTopBarHtml).toContain('Open quick controls');
    expect(skillsTopBarHtml).toContain('Back to </span>Chat');

    const reposTopBarHtml = renderToStaticMarkup(
      <TopBar
        activeView="repos"
        onChangeView={vi.fn()}
        session={sampleSession}
        repo={sampleRepo}
        serverHealthy={true}
        streamConnection="connected"
        workHoursOverride="auto"
        workHoursBusy={false}
        onChangeWorkHours={vi.fn()}
        degradedProviderCount={0}
        pushState="unsubscribed"
        pushBusy={false}
        onTogglePush={vi.fn()}
        theme="dark"
        onToggleTheme={vi.fn()}
        onToggleSidebar={vi.fn()}
        rightDrawerOpen={false}
        onToggleRightDrawer={vi.fn()}
      />,
    );
    expect(reposTopBarHtml).toContain('Shared Repository Registry');
    expect(reposTopBarHtml).toContain('Chat');

    const skillsHtml = renderToStaticMarkup(
      <SkillsView
        initialData={{
          runnerOnline: true,
          runnerError: null,
          skills: [
            {
              id: 'agentmesh:grill-me',
              name: 'grill-me',
              description: 'Plan mode interview',
              source: 'agentmesh',
              sourceLabel: 'AgentMesh',
              scope: 'builtin',
              filePath: null,
              slashCommand: '/grill-me',
              content: '# Plan Mode',
            },
          ],
        }}
      />,
    );
    expect(skillsHtml).toContain('All Skills');

    const drawerHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="changes"
        onChangeTab={vi.fn()}
        session={sampleSession}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={{
          branchName: 'agentmesh/v3-pwa',
          baseBranch: 'main',
          files: [{ path: 'apps/web/src/App.tsx', status: 'modified', additions: 1, deletions: 1 }],
          patch: 'diff --git a/apps/web/src/App.tsx b/apps/web/src/App.tsx\n--- a/apps/web/src/App.tsx\n+++ b/apps/web/src/App.tsx\n@@ -1,1 +1,1 @@\n-old\n+new',
        }}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(drawerHtml).toContain('Wrap');
    expect(drawerHtml).toContain('w-full shadow-2xl sm:w-[92vw]');

    const projectModalHtml = renderToStaticMarkup(
      <ProjectModal repos={[sampleRepo]} onClose={vi.fn()} onCreated={vi.fn()} />,
    );
    expect(projectModalHtml).toContain('max-h-[92dvh]');
    expect(projectModalHtml).toContain('overflow-y-auto');

    const repoModalHtml = renderToStaticMarkup(
      <RepoModal repo={null} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    expect(repoModalHtml).toContain('max-h-[92dvh]');
    expect(repoModalHtml).toContain('overflow-y-auto');

    const mdTableHtml = renderToStaticMarkup(
      <MarkdownContent content={'| Col A | Col B |\n| --- | --- |\n| 1 | 2 |'} />,
    );
    expect(mdTableHtml).toContain('overflow-x-auto');
  });

  it('renders post-merge follow-up actions in Composer and SideDrawer and guards re-shipping merged branch', () => {
    const mergedShipStatus: ShipStatusResponse = {
      shipRun: {
        id: 'ship-merged-1',
        sessionId: sampleSession.id,
        branchName: 'agentmesh/v3-pwa',
        prNumber: 77,
        prUrl: 'https://github.com/ckingdon/agent-mesh/pull/77',
        ciStatus: 'passing',
        ciFixAttempts: 0,
        mergedAt: new Date().toISOString(),
        status: 'completed',
        updatedAt: new Date().toISOString(),
      },
      history: [],
    };

    const composerHtml = renderToStaticMarkup(
      <Composer
        session={sampleSession}
        providerStatuses={[]}
        isRunning={false}
        latestShipRun={mergedShipStatus.shipRun}
        onStartFollowUpPatch={vi.fn(async () => {})}
        onForkSession={vi.fn(async () => {})}
        onSend={vi.fn(async () => {})}
        onChangeMode={vi.fn(async () => {})}
        onChangeRouting={vi.fn(async () => {})}
        onToggleHomelab={vi.fn(async () => {})}
        onCancel={vi.fn(async () => {})}
      />,
    );
    expect(composerHtml).toContain('PR #77 merged');
    expect(composerHtml).toContain('Start Follow-up Patch');
    expect(composerHtml).toContain('Fork Session');

    const drawerHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="ship"
        onChangeTab={vi.fn()}
        session={sampleSession}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={mergedShipStatus}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
        onStartFollowUpPatch={vi.fn(async () => {})}
        onForkSession={vi.fn(async () => {})}
      />,
    );
    expect(drawerHtml).toContain('Merged &amp; Ready for Follow-up');
    expect(drawerHtml).toContain('Start Follow-up Patch');
    expect(drawerHtml).toContain('Start follow-up patch first');
  });

  it('renders Max Autopilot Continues field in ProviderFormModal for copilot providers', () => {
    const copilotModalHtml = renderToStaticMarkup(
      <ProviderFormModal
        provider={{
          ...sampleProviderStatus.provider,
          harnessType: 'copilot',
          maxAutopilotContinues: 20,
        }}
        cliAuthStatus={null}
        onOpenCliLogin={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />,
    );
    expect(copilotModalHtml).toContain('Max Autopilot Continues (optional)');
    expect(copilotModalHtml).toContain('value="20"');
    expect(copilotModalHtml).toContain('--max-autopilot-continues');

    const claudeModalHtml = renderToStaticMarkup(
      <ProviderFormModal
        provider={{
          ...sampleProviderStatus.provider,
          harnessType: 'claude',
        }}
        cliAuthStatus={null}
        onOpenCliLogin={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />,
    );
    expect(claudeModalHtml).not.toContain('Max Autopilot Continues');
  });

  it('renders Max Concurrent Turns field in ProviderFormModal for all provider kinds', () => {
    const claudeModalHtml = renderToStaticMarkup(
      <ProviderFormModal
        provider={{
          ...sampleProviderStatus.provider,
          harnessType: 'claude',
          maxConcurrentTurns: 3,
        }}
        cliAuthStatus={null}
        onOpenCliLogin={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />,
    );
    expect(claudeModalHtml).toContain('Max Concurrent Turns (optional)');
    expect(claudeModalHtml).toContain('value="3"');
    expect(claudeModalHtml).toContain('placeholder="Unlimited"');

    // Blank value renders as "Unlimited" placeholder for new providers too
    const createModalHtml = renderToStaticMarkup(
      <ProviderFormModal
        provider={null}
        cliAuthStatus={null}
        onOpenCliLogin={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />,
    );
    expect(createModalHtml).toContain('Max Concurrent Turns (optional)');
  });

  it('renders live concurrency badge on provider cards in RoutingConsole', () => {
    const withConcurrency: ProviderStatusItem = {
      ...sampleProviderStatus,
      concurrency: { activeTurns: 1, maxConcurrentTurns: 2, queuedTurns: 1 },
    };

    const html = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[withConcurrency]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
      />,
    );

    expect(html).toContain('1 / 2 active · 1 queued');

    // No badge when the server does not report concurrency data
    const plainHtml = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[sampleProviderStatus]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
      />,
    );
    expect(plainHtml).not.toContain(' active');
  });

  it('renders CompanionFormModal models/health commands and ProviderFormModal custom discovery hints', () => {
    const sampleCompanion: CliCompanionDto = {
      id: 'comp-1',
      name: 'AIP',
      binary: 'aip',
      installCommand: null,
      requiredRunnerLabels: [],
      loginCommand: 'aip login',
      authCheckCommand: 'aip status',
      modelsCommand: 'aip models',
      healthCheckCommand: 'aip status',
      quotaCommand: null,
      quotaRegex: null,
      quotaLabel: null,
      quotaUnit: null,
      stateDirs: ['.aip'],
      enabled: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const companionHtml = renderToStaticMarkup(
      <CompanionFormModal
        companion={sampleCompanion}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />,
    );
    expect(companionHtml).toContain('Models Command (optional)');
    expect(companionHtml).toContain('Health Check Command (optional)');
    expect(companionHtml).toContain('value="aip models"');
    expect(companionHtml).toContain('value="aip status"');

    const providerHtml = renderToStaticMarkup(
      <ProviderFormModal
        provider={{
          ...sampleProviderStatus.provider,
          harnessType: 'codex',
          companionId: 'comp-1',
          baseUrl: null,
        }}
        companions={[sampleCompanion]}
        cliAuthStatus={null}
        onOpenCliLogin={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
        initialDiscovery={{
          runnerOnline: true,
          harness: 'codex',
          models: [],
          requiresAuth: false,
          detail: 'No Models Command configured on companion "AIP".',
        }}
      />,
    );
    expect(providerHtml).toContain('No Models Command configured on companion');
    expect(providerHtml).toContain('AIP');
  });

  it('renders first-class OpenRouter Provider Type UI in ProviderFormModal', () => {
    const openRouterModalHtml = renderToStaticMarkup(
      <ProviderFormModal
        provider={{
          ...sampleProviderStatus.provider,
          id: 'my-fallback-provider',
          name: 'OpenRouter Fallback',
          kind: 'openrouter',
          harnessType: 'claude',
          baseUrl: 'https://openrouter.ai/api',
          modelId: 'anthropic/claude-sonnet-4.5',
        }}
        cliAuthStatus={null}
        onOpenCliLogin={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />,
    );

    expect(openRouterModalHtml).toContain('Provider Type');
    expect(openRouterModalHtml).toContain('CLI / Companion');
    expect(openRouterModalHtml).toContain('OpenRouter');
    expect(openRouterModalHtml).toContain('Custom Endpoint');
    expect(openRouterModalHtml).toContain('First-class OpenRouter provider');
    expect(openRouterModalHtml).toContain('OpenRouter Base URL');
    expect(openRouterModalHtml).toContain('OpenRouter API Key');
    expect(openRouterModalHtml).toContain('Poll OpenRouter API Balance');
    expect(openRouterModalHtml).not.toContain('Sign in to claude');
  });

  it('renders HTTP Request Timeout and Fallback Provider fields in ProviderFormModal and badges in RoutingConsole', () => {
    const localProvider = {
      ...sampleProviderStatus.provider,
      id: 'local-workstation-1',
      name: 'Local Workstation LLM',
      kind: 'custom' as const,
      harnessType: 'codex' as const,
      baseUrl: 'http://my-workstation:8080/v1',
      modelId: 'local-model',
      httpTimeoutMs: 180_000,
      fallbackProviderId: 'openrouter-sonnet',
    };
    const fallbackProvider = {
      ...sampleProviderStatus.provider,
      id: 'openrouter-sonnet',
      name: 'OpenRouter Sonnet',
      kind: 'openrouter' as const,
      harnessType: 'claude' as const,
      baseUrl: 'https://openrouter.ai/api',
      modelId: 'anthropic/claude-sonnet-4.5',
    };

    const modalHtml = renderToStaticMarkup(
      <ProviderFormModal
        provider={localProvider}
        allProviders={[localProvider, fallbackProvider]}
        cliAuthStatus={null}
        onOpenCliLogin={vi.fn()}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />,
    );
    expect(modalHtml).toContain('HTTP Request Timeout (ms, optional)');
    expect(modalHtml).toContain('value="180000"');
    expect(modalHtml).toContain('Fallback Provider (optional)');
    expect(modalHtml).toContain('OpenRouter Sonnet (claude)');
    // Self is excluded from fallback dropdown options
    expect(modalHtml).not.toContain('Local Workstation LLM (codex)');

    const consoleHtml = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[
          { ...sampleProviderStatus, provider: localProvider },
          { ...sampleProviderStatus, provider: fallbackProvider },
        ]}
        policy={null}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
      />,
    );
    expect(consoleHtml).toContain('timeout: 180s');
    expect(consoleHtml).toContain('Fallback → OpenRouter Sonnet');
  });

  it('renders RunnersPanel with local/pooled badges, version, disk free, labels, accepting-work switch, and empty state', () => {
    const emptyHtml = renderToStaticMarkup(<RunnersPanel runners={[]} />);
    expect(emptyHtml).toContain('No runners connected');

    const runners: RunnerDto[] = [
      {
        runnerId: 'homelab-runner-1',
        hostname: 'homelab-runner-1',
        platform: 'linux',
        version: '3.6.3',
        role: 'pooled',
        labels: ['linux', 'k8s'],
        priority: 100,
        dedicated: false,
        agentExecution: true,
        capabilities: [{ harness: 'claude', available: true }],
        activeTurnIds: ['turn-1'],
        connectedAt: '2026-12-01T00:00:00.000Z',
        lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
        diskFreeMb: 12_288,
        gpuInference: false,
        gpus: [],
        strataInstances: [],
      },
      {
        runnerId: 'win-godot-01',
        hostname: 'DESKTOP-GODOT',
        platform: 'win32',
        version: '3.6.3',
        role: 'local',
        labels: ['godot', 'windows'],
        priority: 10,
        dedicated: false,
        agentExecution: true,
        authTokenId: 'desktop-win',
        capabilities: [{ harness: 'claude', available: true }],
        activeTurnIds: [],
        connectedAt: '2026-12-01T00:00:00.000Z',
        lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
        diskFreeMb: 800,
        gpuInference: false,
        gpus: [],
        strataInstances: [],
      },
    ];

    const panelHtml = renderToStaticMarkup(
      <RunnersPanel
        runners={runners}
        runnerTokens={[
          {
            id: 'rtok_1',
            name: 'win-godot-pc',
            tokenPrefix: 'amr_abcdefgh…',
            lastUsedAt: '2026-12-01T00:00:00.000Z',
            lastRunnerId: 'win-godot-01',
            createdAt: '2026-12-01T00:00:00.000Z',
          } satisfies RunnerTokenDto,
        ]}
        onCreateRunnerToken={vi.fn(async () => ({
          runnerToken: {
            id: 'rtok_2',
            name: 'laptop',
            tokenPrefix: 'amr_xyz…',
            createdAt: '2026-12-01T00:00:00.000Z',
          },
          token: 'amr_xyz_plain',
        }))}
        onDeleteRunnerToken={vi.fn(async () => {})}
        initialRevealedToken={{ name: 'win-godot-pc', token: 'amr_one_time_secret' }}
      />,
    );
    expect(panelHtml).toContain('2 online');
    expect(panelHtml).toContain('homelab-runner-1');
    expect(panelHtml).toContain('pooled');
    expect(panelHtml).toContain('DESKTOP-GODOT');
    expect(panelHtml).toContain('win-godot-01');
    expect(panelHtml).toContain('local');
    expect(panelHtml).toContain('win32');
    expect(panelHtml).toContain('v3.6.3');
    expect(panelHtml).toContain('godot');
    expect(panelHtml).toContain('windows');
    expect(panelHtml).toContain('12.0 GB free');

    const concurrencyHtml = renderToStaticMarkup(
      <RunnersPanel
        runners={[
          {
            ...runners[0]!,
            maxConcurrentTurns: 12,
            reportedMaxConcurrentTurns: 8,
            maxConcurrentTurnsSource: 'server',
            queuedTurns: 3,
          },
        ]}
        onUpdateConcurrency={vi.fn(async () => {})}
      />,
    );
    expect(concurrencyHtml).toContain('1 / 12');
    expect(concurrencyHtml).toContain('3 queued');
    expect(concurrencyHtml).toContain('server override');
    expect(concurrencyHtml).toContain('Edit concurrency for');
    expect(panelHtml).toContain('800 MB free');
    // No matching token row for this runner, so the raw token name badge remains
    expect(panelHtml).toContain('token:desktop-win');
    expect(panelHtml).not.toContain('role="switch"');
    expect(panelHtml).not.toContain('Paused');
    expect(panelHtml).not.toContain('Accepting work');
    // Unified list: the standalone "Local Runner Tokens" section is gone; the
    // unconnected token renders as an offline runner card in the same list.
    expect(panelHtml).not.toContain('Local Runner Tokens');
    expect(panelHtml).toContain('Create Runner');
    expect(panelHtml).toContain('1 offline');
    expect(panelHtml).toContain('win-godot-pc');
    expect(panelHtml).toContain('amr_abcdefgh…');
    expect(panelHtml).toContain('Offline');
    expect(panelHtml).toContain('Last used');
    expect(panelHtml).toContain('Revoke');
    // initialRevealedToken opens the Create Runner modal in the revealed state
    expect(panelHtml).toContain('role="dialog"');
    expect(panelHtml).toContain('amr_one_time_secret');
    expect(panelHtml).toContain('RUNNER_TOKEN=amr_one_time_secret');
  });

  it('merges local runner tokens into the unified Runners list with token-prefixed cards, inline Edit/Revoke, and offline rows', () => {
    const onlineRunner: RunnerDto = {
      runnerId: 'laptop-01',
      hostname: 'CHRIS-LAPTOP',
      platform: 'win32',
      version: '3.24.0',
      role: 'local',
      labels: ['windows'],
      priority: 10,
      dedicated: false,
      agentExecution: true,
      authTokenId: 'laptop-token',
      capabilities: [{ harness: 'claude', available: true }],
      activeTurnIds: [],
      connectedAt: '2026-12-16T00:00:00.000Z',
      lastHeartbeatAt: '2026-12-16T00:00:00.000Z',
      gpuInference: false,
      gpus: [],
      strataInstances: [],
    };
    const pooledRunner: RunnerDto = {
      ...onlineRunner,
      runnerId: 'homelab-runner-1',
      hostname: 'homelab-runner-1',
      platform: 'linux',
      role: 'pooled',
      authTokenId: undefined,
    };
    const html = renderToStaticMarkup(
      <RunnersPanel
        runners={[onlineRunner, pooledRunner]}
        runnerTokens={[
          {
            id: 'rtok_laptop',
            name: 'laptop-token',
            tokenPrefix: 'amr_lap…',
            lastUsedAt: '2026-12-16T00:00:00.000Z',
            lastRunnerId: 'laptop-01',
            labels: ['windows', 'godot'],
            priority: 40,
            createdAt: '2026-12-16T00:00:00.000Z',
          },
          {
            id: 'rtok_desk',
            name: 'desktop-pc',
            tokenPrefix: 'amr_desk2…',
            createdAt: '2026-12-16T00:00:00.000Z',
          },
        ]}
        onCreateRunnerToken={vi.fn(async () => ({
          runnerToken: {
            id: 'rtok_new',
            name: 'new-box',
            tokenPrefix: 'amr_new…',
            createdAt: '2026-12-16T00:00:00.000Z',
          },
          token: 'amr_new_secret',
        }))}
        onUpdateRunnerToken={vi.fn(async () => ({
          id: 'rtok_laptop',
          name: 'laptop-token',
          tokenPrefix: 'amr_lap…',
          labels: ['windows'],
          createdAt: '2026-12-16T00:00:00.000Z',
        }))}
        onDeleteRunnerToken={vi.fn(async () => {})}
      />,
    );

    // Header: Create Runner action + online/offline count badges
    expect(html).toContain('Create Runner');
    expect(html).toContain('2 online');
    expect(html).toContain('1 offline');
    // The standalone token section is gone
    expect(html).not.toContain('Local Runner Tokens');

    // Online local runner matched to its token: prefix badge + inline Edit/Revoke
    expect(html).toContain('amr_lap…');
    expect(html).toContain('Local runner token laptop-token');
    expect(html).toContain('>Edit<');
    expect(html).toContain('>Revoke');

    // Unconnected token renders as a muted offline runner card in the same list
    const offlineSection = html.split('desktop-pc')[1] ?? '';
    expect(offlineSection).toContain('Never connected');
    expect(offlineSection).toContain('Never used');
    expect(offlineSection).toContain('Uses runner .env labels');
    expect(offlineSection).toContain('amr_desk2…');
    expect(offlineSection).toContain('>Edit<');
    expect(offlineSection).toContain('>Revoke');
  });

  it('renders project runner label input, advertised label suggestions, and useWorktrees toggle with helper text', () => {
    const html = renderToStaticMarkup(
      <RunnerSettingsFields
        requiredLabels={['godot']}
        onChangeRequiredLabels={vi.fn()}
        useWorktrees={false}
        onChangeUseWorktrees={vi.fn()}
        availableRunnerLabels={['godot', 'windows', 'gpu:rtx']}
      />,
    );

    expect(html).toContain('Required runner labels');
    expect(html).toContain('godot');
    expect(html).toContain('+ windows');
    expect(html).toContain('+ gpu:rtx');
    expect(html).toContain('Use git worktrees');
    expect(html).toContain(
      'Off = agents work directly in one persistent checkout; good for game projects opened in an editor',
    );
  });

  it('renders RunnersPanel CLI harness capability badges and the zero-harness warning', () => {
    const runners: RunnerDto[] = [
      {
        runnerId: 'win-cli-01',
        hostname: 'DESKTOP-CLI',
        platform: 'win32',
        version: '3.6.3',
        role: 'local',
        labels: ['windows'],
        priority: 100,
        dedicated: false,
        agentExecution: true,
        capabilities: [
          {
            harness: 'claude',
            available: true,
            version: 'claude 2.0.9',
            binaryPath: 'C:\\\\Users\\\\chris\\\\AppData\\\\Roaming\\\\npm\\\\claude.cmd',
          },
          { harness: 'codex', available: false, binaryPath: null },
        ],
        activeTurnIds: [],
        connectedAt: '2026-12-01T00:00:00.000Z',
        lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
        gpuInference: false,
        gpus: [],
        strataInstances: [],
      },
      {
        runnerId: 'win-no-cli-01',
        hostname: 'DESKTOP-NOCLI',
        platform: 'win32',
        version: '3.6.3',
        role: 'local',
        labels: ['windows'],
        priority: 100,
        dedicated: false,
        agentExecution: true,
        capabilities: [],
        activeTurnIds: [],
        connectedAt: '2026-12-01T00:00:00.000Z',
        lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
        gpuInference: false,
        gpus: [],
        strataInstances: [],
      },
      {
        runnerId: 'strata-only-01',
        hostname: 'CHRIS-DESKTOP',
        platform: 'win32',
        version: '3.6.3',
        role: 'local',
        labels: ['windows'],
        priority: 100,
        dedicated: false,
        agentExecution: false,
        capabilities: [],
        activeTurnIds: [],
        connectedAt: '2026-12-01T00:00:00.000Z',
        lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
        gpuInference: true,
        gpus: [],
        strataInstances: [],
      },
    ];

    const html = renderToStaticMarkup(<RunnersPanel runners={runners} />);
    // Detected harnesses render a badge with version + binary path tooltip.
    expect(html).toContain('claude 2.0.9');
    expect(html).toContain('claude.cmd');
    // A runner with zero detected harnesses shows the amber warning...
    expect(html).toContain('No CLI harnesses detected');
    // ...while Strata-only (inference-only) runners skip capability badges entirely.
    const strataOnlyCard = html.split('strata-only-01')[1] ?? '';
    expect(strataOnlyCard).not.toContain('No CLI harnesses detected');
  });

  it('renders RunnersPanel token label overrides, SideDrawer computerUse toggle + screenshot viewer, and ChatView screenshot gallery', () => {
    const runnersHtml = renderToStaticMarkup(
      <RunnersPanel
        runners={[
          {
            runnerId: 'win-cu-1',
            hostname: 'DESKTOP-CU',
            platform: 'win32',
            version: '3.7.0',
            role: 'local',
            labels: ['computer-use', 'windows'],
            reportedLabels: ['godot'],
            labelSource: 'token',
            priority: 50,
            prioritySource: 'token',
            dedicated: true,
            agentExecution: true,
            authTokenId: 'win-cu-pc',
            capabilities: [{ harness: 'claude', available: true }],
            activeTurnIds: [],
            connectedAt: '2026-12-01T00:00:00.000Z',
            lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
            gpuInference: false,
            gpus: [],
            strataInstances: [],
          },
        ]}
        runnerTokens={[
          {
            id: 'rtok_cu',
            name: 'win-cu-pc',
            tokenPrefix: 'amr_cu…',
            labels: ['computer-use', 'windows'],
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ]}
        onUpdateRunnerToken={vi.fn(async () => ({
          id: 'rtok_cu',
          name: 'win-cu-pc',
          tokenPrefix: 'amr_cu…',
          labels: ['computer-use'],
          createdAt: '2026-12-01T00:00:00.000Z',
        }))}
      />,
    );
    expect(runnersHtml).toContain('token override');
    // The matched online runner card carries the token prefix badge + inline Edit action
    expect(runnersHtml).toContain('amr_cu…');
    expect(runnersHtml).toContain('Local runner token win-cu-pc');
    expect(runnersHtml).toContain('>Edit<');
    expect(runnersHtml).toContain('computer-use');

    const cuSession: SessionDto = {
      ...sampleSession,
      computerUse: true,
    };

    const contextDrawerHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="context"
        onChangeTab={vi.fn()}
        session={cuSession}
        onToggleComputerUse={vi.fn(async () => {})}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(contextDrawerHtml).toContain('Computer Use (Desktop &amp; Browser)');
    expect(contextDrawerHtml).toContain('aria-checked="true"');
    expect(contextDrawerHtml).toContain('view your screen');

    const screenshotArtifact = {
      id: 'art-shot-1',
      sessionId: cuSession.id,
      name: 'screenshots/notepad.png',
      kind: 'screenshot' as const,
      content: 'data:image/png;base64,iVBORw0KGgo=',
      version: 1,
      updatedAt: '2026-12-06T12:00:00.000Z',
    };

    const specScreenshotHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="spec"
        onChangeTab={vi.fn()}
        session={cuSession}
        artifacts={[screenshotArtifact]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={null}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
      />,
    );
    expect(specScreenshotHtml).toContain('<img src="data:image/png;base64,iVBORw0KGgo="');
    expect(specScreenshotHtml).toContain('Download');
    // Verify tab order: Ship -> Artifacts -> Changes -> Context
    const shipIdx = specScreenshotHtml.indexOf('>Ship<');
    const artifactsIdx = specScreenshotHtml.indexOf('>Artifacts<');
    const changesIdx = specScreenshotHtml.indexOf('>Changes<');
    const contextIdx = specScreenshotHtml.indexOf('>Context<');
    expect(shipIdx).toBeGreaterThan(-1);
    expect(artifactsIdx).toBeGreaterThan(shipIdx);
    expect(changesIdx).toBeGreaterThan(artifactsIdx);
    expect(contextIdx).toBeGreaterThan(changesIdx);

    const chatHtml = renderToStaticMarkup(
      <ChatView
        session={cuSession}
        repo={sampleRepo}
        reposCount={1}
        messages={[
          {
            id: 'msg-shot-1',
            sessionId: cuSession.id,
            role: 'assistant',
            content: 'Took a screenshot.',
            attachments: [],
            providerId: 'acct-1',
            modelId: 'gpt-5',
            toolEvents: [],
            createdAt: '2026-12-06T12:00:05.000Z',
          },
        ]}
        artifacts={[screenshotArtifact]}
        streamState={createInitialStreamState()}
        loading={false}
        onQuickPrompt={vi.fn()}
        onOpenNewSession={vi.fn()}
        onOpenNewRepo={vi.fn()}
      />,
    );
    expect(chatHtml).not.toContain('Captured Screenshots (1)');
    expect(chatHtml).toContain('screenshots/notepad.png');
  });

  it('renders RunnersPanel priority badges, dedicated (label-only) badges, and token override chips', () => {
    const html = renderToStaticMarkup(
      <RunnersPanel
        runners={[
          {
            runnerId: 'chris-desktop',
            hostname: 'CHRIS-DESKTOP',
            platform: 'win32',
            version: '3.7.0',
            role: 'local',
            labels: ['windows', 'godot'],
            priority: 900,
            prioritySource: 'token',
            dedicated: true,
            dedicatedSource: 'token',
            reportedPriority: 10,
            agentExecution: true,
            authTokenId: 'desktop-token',
            capabilities: [{ harness: 'claude', available: true }],
            activeTurnIds: [],
            connectedAt: '2026-12-01T00:00:00.000Z',
            lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
            gpuInference: false,
            gpus: [],
            strataInstances: [],
          },
          {
            runnerId: 'homelab-runner-1',
            hostname: 'homelab-runner-1',
            platform: 'linux',
            version: '3.7.0',
            role: 'pooled',
            labels: ['linux'],
            priority: 100,
            dedicated: false,
            agentExecution: true,
            capabilities: [{ harness: 'claude', available: true }],
            activeTurnIds: [],
            connectedAt: '2026-12-01T00:00:00.000Z',
            lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
            gpuInference: false,
            gpus: [],
            strataInstances: [],
          },
        ]}
        runnerTokens={[
          {
            id: 'rtok_desktop',
            name: 'desktop-token',
            tokenPrefix: 'amr_desk…',
            priority: 900,
            dedicated: true,
            createdAt: '2026-12-01T00:00:00.000Z',
          },
        ]}
        onUpdateRunnerToken={vi.fn(async () => ({
          id: 'rtok_desktop',
          name: 'desktop-token',
          tokenPrefix: 'amr_desk…',
          priority: 900,
          dedicated: true,
          createdAt: '2026-12-01T00:00:00.000Z',
        }))}
      />,
    );

    // Runner card badges (token-sourced overrides get a "· token" suffix)
    expect(html).toContain('Priority 900');
    expect(html).toContain('· token');
    expect(html).toContain('Dedicated (label-only)');
    // Pooled runner shows its role default priority without an override marker
    expect(html).toContain('Priority 100');
    // The matched local runner card surfaces its token + inline Edit action
    expect(html).toContain('Local runner token desktop-token');
    expect(html).toContain('amr_desk…');
    expect(html).toContain('>Edit<');
    expect(html).toContain('desktop-token');
  });

  it('renders RunnersPanel Desktop Locked badge, Update button, live update progress, and failure state', () => {
    const html = renderToStaticMarkup(
      <RunnersPanel
        runners={[
          {
            runnerId: 'win-update-ready',
            hostname: 'WIN-UPDATE',
            platform: 'win32',
            arch: 'x64',
            version: '3.6.3',
            role: 'local',
            labels: ['computer-use'],
            priority: 10,
            dedicated: false,
            agentExecution: true,
            capabilities: [],
            activeTurnIds: [],
            connectedAt: '2026-12-01T00:00:00.000Z',
            lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
            selfUpdateSupported: true,
            desktopLocked: true,
            gpuInference: false,
            gpus: [],
            strataInstances: [],
          },
          {
            runnerId: 'win-updating',
            hostname: 'WIN-BUSY',
            platform: 'win32',
            arch: 'x64',
            version: '3.6.3',
            role: 'local',
            labels: [],
            priority: 10,
            dedicated: false,
            agentExecution: true,
            capabilities: [],
            activeTurnIds: ['turn-1'],
            connectedAt: '2026-12-01T00:00:00.000Z',
            lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
            selfUpdateSupported: true,
            gpuInference: false,
            gpus: [],
            strataInstances: [],
            updateStatus: {
              state: 'downloading',
              targetVersion: '3.6.4',
              progressPct: 65,
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          },
          {
            runnerId: 'win-failed',
            hostname: 'WIN-FAIL',
            platform: 'win32',
            arch: 'x64',
            version: '3.6.3',
            role: 'local',
            labels: [],
            priority: 10,
            dedicated: false,
            agentExecution: true,
            capabilities: [],
            activeTurnIds: [],
            connectedAt: '2026-12-01T00:00:00.000Z',
            lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
            selfUpdateSupported: true,
            gpuInference: false,
            gpus: [],
            strataInstances: [],
            updateStatus: {
              state: 'failed',
              targetVersion: '3.6.4',
              message: 'SHA-256 verification failed',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          },
        ]}
        latestRelease={{
          tag: 'v3.6.4',
          version: '3.6.4',
          assets: [
            {
              target: 'win32-x64',
              filename: 'agentmesh-runner-win32-x64.exe',
              downloadUrl:
                'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe',
            },
          ],
        }}
        onTriggerRunnerUpdate={vi.fn(async () => {})}
      />,
    );

    expect(html).toContain('Desktop Locked');
    expect(html).toContain('Update to v3.6.4');
    expect(html).toContain('Downloading 65%');
    expect(html).toContain('SHA-256 verification failed');
    expect(html).toContain('Retry v3.6.4');

    const emptyAssetsHtml = renderToStaticMarkup(
      <RunnersPanel
        runners={[
          {
            runnerId: 'win-empty-assets',
            hostname: 'WIN-EMPTY',
            platform: 'win32',
            arch: 'x64',
            version: '3.6.3',
            role: 'local',
            labels: [],
            priority: 10,
            dedicated: false,
            agentExecution: true,
            capabilities: [],
            activeTurnIds: [],
            connectedAt: '2026-12-01T00:00:00.000Z',
            lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
            selfUpdateSupported: true,
            gpuInference: false,
            gpus: [],
            strataInstances: [],
          },
        ]}
        latestRelease={{
          tag: 'v3.6.4',
          version: '3.6.4',
          assets: [],
        }}
        onTriggerRunnerUpdate={vi.fn(async () => {})}
      />,
    );
    expect(emptyAssetsHtml).not.toContain('Update to v3.6.4');

    const mismatchHtml = renderToStaticMarkup(
      <RunnersPanel
        runners={[
          {
            runnerId: 'win-only',
            hostname: 'WIN-ONLY',
            platform: 'win32',
            arch: 'x64',
            version: '3.6.3',
            role: 'local',
            labels: [],
            priority: 10,
            dedicated: false,
            agentExecution: true,
            capabilities: [],
            activeTurnIds: [],
            connectedAt: '2026-12-01T00:00:00.000Z',
            lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
            selfUpdateSupported: true,
            gpuInference: false,
            gpus: [],
            strataInstances: [],
          },
        ]}
        latestRelease={{
          tag: 'v3.6.4',
          version: '3.6.4',
          assets: [
            {
              target: 'linux-x64',
              filename: 'agentmesh-runner-linux-x64',
              downloadUrl: 'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-linux-x64',
            },
          ],
        }}
        onTriggerRunnerUpdate={vi.fn(async () => {})}
      />,
    );
    expect(mismatchHtml).not.toContain('Update to v3.6.4');

    const stagedExecPath = 'C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.new.exe';
    const stagedHtml = renderToStaticMarkup(
      <RunnersPanel
        runners={[
          {
            runnerId: 'win-staged',
            hostname: 'CHRIS-DESKTOP',
            platform: 'win32',
            arch: 'x64',
            version: '3.29.5',
            role: 'local',
            labels: [],
            priority: 10,
            dedicated: false,
            agentExecution: true,
            capabilities: [],
            activeTurnIds: [],
            connectedAt: '2026-12-01T00:00:00.000Z',
            lastHeartbeatAt: '2026-12-01T00:00:00.000Z',
            selfUpdateSupported: true,
            execPath: stagedExecPath,
            stagedBinary: true,
            gpuInference: false,
            gpus: [],
            strataInstances: [],
          },
        ]}
        latestRelease={{
          tag: 'v3.30.0',
          version: '3.30.0',
          assets: [
            {
              target: 'win32-x64',
              filename: 'agentmesh-runner-win32-x64.exe',
              downloadUrl:
                'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.30.0/agentmesh-runner-win32-x64.exe',
            },
          ],
        }}
        onTriggerRunnerUpdate={vi.fn(async () => {})}
      />,
    );
    expect(stagedHtml).toContain('Staged Binary');
    expect(stagedHtml).toContain('Running from temporary staged binary');
    expect(stagedHtml).toContain(stagedExecPath);
    expect(stagedHtml).toContain('disabled=""');
    expect(stagedHtml).toContain('Update to v3.30.0');

    expect(html).not.toContain('Staged Binary');
  });

  it('renders SkillsView custom skill controls, CustomSkillModal, and Composer slash-command menu options', () => {
    const projectA: ProjectDto = {
      id: 'proj-a',
      slug: 'alpha',
      name: 'Alpha App',
      description: '',
      icon: 'folder',
      color: '#6366f1',
      instructions: '',
      links: [],
      defaultRoutingPreset: null,
      homelabNamespaces: [],
      requiredLabels: [],
      preferredRunner: null,
      useWorktrees: true,
      securityScanEnabled: false,
      pinned: false,
      archivedAt: null,
      repoIds: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const customSkillInfo = {
      id: 'custom:cs-1',
      name: 'Security Audit',
      description: 'Audit auth checks',
      source: 'agentmesh' as const,
      sourceLabel: 'AgentMesh (Custom)',
      scope: 'custom' as const,
      filePath: null,
      slashCommand: '/sec-audit',
      content: '# Security Audit\nCheck routes.',
      editable: true,
      customSkillId: 'cs-1',
      projectId: 'proj-a',
      modeHint: 'grill_me' as const,
      autoInject: true,
      enabled: true,
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const skillsHtml = renderToStaticMarkup(
      <SkillsView
        projects={[projectA]}
        activeProjectId="proj-a"
        initialData={{
          runnerOnline: false,
          runnerError: null,
          skills: [
            customSkillInfo,
            {
              id: 'agentmesh:grill-me',
              name: 'grill-me',
              description: 'Plan mode interview',
              source: 'agentmesh',
              sourceLabel: 'AgentMesh',
              scope: 'builtin',
              filePath: null,
              slashCommand: '/grill-me',
              content: '# Plan Mode',
            },
          ],
        }}
        onStartWithSkill={vi.fn()}
      />,
    );

    expect(skillsHtml).toContain('New Skill');
    expect(skillsHtml).toContain('Custom (1)');
    expect(skillsHtml).toContain('Security Audit');
    expect(skillsHtml).toContain('Alpha App');
    expect(skillsHtml).toContain('Always inject');
    expect(skillsHtml).toContain('Export SKILL.md');
    expect(skillsHtml).toContain('Edit');
    expect(skillsHtml).toContain('Delete');

    const autoSkillHtml = renderToStaticMarkup(
      <SkillsView
        projects={[projectA]}
        activeProjectId="proj-a"
        initialData={{
          runnerOnline: false,
          runnerError: null,
          skills: [
            {
              ...customSkillInfo,
              triggerMode: 'auto' as const,
              autoInject: false,
            },
          ],
        }}
        onStartWithSkill={vi.fn()}
      />,
    );
    expect(autoSkillHtml).toContain('Auto-trigger');

    const modalHtml = renderToStaticMarkup(
      <CustomSkillModal
        projects={[projectA]}
        defaultProjectId="proj-a"
        editingSkill={customSkillInfo}
        onClose={vi.fn()}
        onSaved={vi.fn()}
      />,
    );
    expect(modalHtml).toContain('Edit Custom Skill');
    expect(modalHtml).toContain('Import SKILL.md');
    expect(modalHtml).toContain('Security Audit');
    expect(modalHtml).toContain('/sec-audit');
    expect(modalHtml).toContain('Activation');
    expect(modalHtml).toContain('Auto-trigger (when relevant)');
    expect(modalHtml).toContain('Always inject (every turn)');

    const slashOptions = buildSlashMenuOptions(
      [
        customSkillInfo,
        {
          ...customSkillInfo,
          id: 'custom:cs-other',
          name: 'Other Project Skill',
          slashCommand: '/other-only',
          projectId: 'proj-other',
        },
        {
          ...customSkillInfo,
          id: 'custom:cs-disabled',
          name: 'Disabled Skill',
          slashCommand: '/disabled-cmd',
          projectId: null,
          enabled: false,
        },
      ],
      'proj-a',
      [projectA],
    );
    expect(slashOptions.map((o) => o.command)).toContain('/grill-me');
    expect(slashOptions.map((o) => o.command)).toContain('/ship');
    expect(slashOptions.map((o) => o.command)).toContain('/patch');
    expect(slashOptions.map((o) => o.command)).toContain('/sec-audit');
    expect(slashOptions.map((o) => o.command)).not.toContain('/other-only');
    expect(slashOptions.map((o) => o.command)).not.toContain('/disabled-cmd');
    expect(slashOptions.find((o) => o.command === '/sec-audit')?.scopeLabel).toBe('Alpha App');
  });

  it('renders Strata controls, warnings, and toggles in RunnersPanel and matching RoutingConsole provider cards', () => {
    const strataRunner = {
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      arch: 'x64',
      version: '3.14.0',
      role: 'local' as const,
      labels: ['windows'],
      priority: 10,
      dedicated: false,
      agentExecution: true,
      capabilities: [],
      activeTurnIds: [],
      connectedAt: '2026-12-10T00:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T00:00:00.000Z',
      gpuInference: true,
      gpus: [],
      strataInstances: [],
      strata: {
        installed: true,
        managed: true,
        gpuEligible: true,
        installedModels: [],
        state: 'misconfigured' as const,
        preset: 'qwen4-lan',
        availablePresets: ['qwen4-lan', 'qwen4-local'],
        expectedAccess: 'lan' as const,
        configuredAccess: 'local' as const,
        port: 8080,
        lanAddresses: ['192.168.20.159'],
        endpoints: ['http://192.168.20.159:8080'],
        bindStatus: 'loopback_only' as const,
        bindOk: false,
        listenAddresses: ['127.0.0.1:8080'],
        healthOk: false,
        modelsOk: false,
        modelId: 'qwen4-35b-a3b-gsq-rco-iq2_s',
        availableModels: ['qwen4-35b-a3b-gsq-rco-iq2_s'],
        contextTokens: 262144,
        expectedContextTokens: 262144,
        freeMemoryMb: 24576,
        firewallRuleOk: false,
        autoStartEnabled: true,
        idleStopMinutes: 30,
        warnings: ['No enabled inbound Windows Firewall Allow rule detected for TCP port 8080.'],
        lastError: 'Strata is bound to loopback only (127.0.0.1:8080) on port 8080; expected LAN access.',
        checkedAt: '2026-12-10T00:00:00.000Z',
      },
    };
    const plainRunner = {
      runnerId: 'pooled-k8s',
      hostname: 'k8s-runner-0',
      platform: 'linux',
      version: '3.14.0',
      role: 'pooled' as const,
      labels: [],
      priority: 100,
      dedicated: false,
      agentExecution: true,
      capabilities: [],
      activeTurnIds: [],
      connectedAt: '2026-12-10T00:00:00.000Z',
      lastHeartbeatAt: '2026-12-10T00:00:00.000Z',
      gpuInference: false,
      gpus: [],
      strataInstances: [],
      strata: null,
    };

    const panelHtml = renderToStaticMarkup(
      <RunnersPanel
        runners={[strataRunner, plainRunner]}
      />,
    );
    expect(panelHtml).toContain('CHRIS-DESKTOP');
    expect(panelHtml).toContain('k8s-runner-0');
    expect(panelHtml).not.toContain('Strata Local LLM');
    expect(panelHtml).not.toContain('Misconfigured (Loopback only)');

    const fleetHtml = renderToStaticMarkup(
      <FleetView
        runners={[strataRunner, plainRunner]}
        onControlRunnerStrata={vi.fn(async () => {})}
        onUpdateRunnerStrataConfig={vi.fn(async () => {})}
      />,
    );
    expect(fleetHtml).toContain('CHRIS-DESKTOP');
    expect(fleetHtml).toContain('k8s-runner-0');
    // Unified Fleet page renders RunnersPanel directly without Strata/Runners tab buttons
    expect(fleetHtml).not.toContain('Strata</button>');
    expect(fleetHtml).not.toContain('Runners</button>');

    const strataProvider: ProviderStatusItem = {
      ...sampleProviderStatus,
      provider: {
        ...sampleProviderStatus.provider,
        id: 'strata-qwen4',
        name: 'Strata Qwen4',
        kind: 'strata',
        harnessType: 'codex',
        baseUrl: null,
        strataRunnerId: 'chris-desktop',
        strataInstanceId: 'default',
        modelId: 'qwen4-35b-a3b',
      },
    };
    const unrelatedProvider: ProviderStatusItem = {
      ...sampleProviderStatus,
      provider: {
        ...sampleProviderStatus.provider,
        id: 'cloud-openrouter',
        name: 'Cloud OpenRouter',
        kind: 'openrouter',
        harnessType: 'claude',
        baseUrl: 'https://openrouter.ai/api/v1',
      },
    };

    const consoleHtml = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[strataProvider, unrelatedProvider]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
        onOpenFleet={vi.fn()}
      />,
    );
    expect(consoleHtml).toContain('Strata');
    expect(consoleHtml).toContain('runner: chris-desktop · instance: default');
    expect(consoleHtml).toContain('Open in Fleet');

    const fleetInstance: StrataInstanceDto = {
      ...strataRunner.strata,
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      instanceId: 'default',
      displayName: 'Qwen4 35B',
      state: 'running',
      expectedAccess: 'local',
      bindStatus: 'loopback_only',
      bindOk: true,
      healthOk: true,
      modelsOk: true,
      lastError: null,
      warnings: [],
    };
    const fleetSample: StrataTelemetrySample = {
      instanceId: 'default',
      capturedAt: '2026-12-10T00:00:00.000Z',
      state: 'running',
      modelId: 'qwen4-35b-a3b',
      gpu: {
        name: 'RTX 4090',
        loadPct: 72,
        vramUsedMb: 18432,
        vramTotalMb: 24576,
      },
      memoryUsedMb: 32768,
      memoryTotalMb: 65536,
      decodeTokensPerSec: 48.2,
      prefillTokensPerSec: 310.5,
      contextTokens: 16384,
      contextWindowTokens: 262144,
    };
    const fleetReq: StrataRequestRecord = {
      requestId: 'req-1',
      runnerId: 'chris-desktop',
      instanceId: 'default',
      method: 'POST',
      path: '/v1/chat/completions',
      model: 'qwen4-35b-a3b',
      httpStatus: 200,
      durationMs: 1240,
      promptTokens: 500,
      outputTokens: 120,
      decodeTokensPerSec: 48.2,
      startedAt: '2026-12-10T00:00:00.000Z',
      finishedAt: '2026-12-10T00:00:01.240Z',
    };

    const overviewHtml = renderToStaticMarkup(
      <StrataFleetOverview
        instances={[fleetInstance]}
        loading={false}
        error={null}
        latestSampleFor={() => fleetSample}
        latestRequestFor={() => fleetReq}
        onControl={vi.fn(async () => {})}
        onUpdateConfig={vi.fn(async () => {})}
        onSelect={vi.fn()}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    expect(overviewHtml).toContain('Qwen4 35B');
    expect(overviewHtml).toContain('CHRIS-DESKTOP');
    expect(overviewHtml).toContain('Settings');

    const detailHtml = renderToStaticMarkup(
      <StrataMonitorDetail
        instance={fleetInstance}
        allInstances={[
          fleetInstance,
          {
            ...fleetInstance,
            runnerId: 'beeline-laptop',
            hostname: 'Beeline Laptop',
            installedModels: [],
            modelId: null,
          },
        ]}
        samples={[fleetSample]}
        requests={[fleetReq]}
        onControl={vi.fn(async () => {})}
        onUpdateConfig={vi.fn(async () => {})}
        onBack={vi.fn()}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    expect(detailHtml).toContain('Qwen4 35B');
    expect(detailHtml).toContain('qwen4-35b-a3b');
    expect(detailHtml).toContain('Installed Models');
    expect(detailHtml).toContain('Install Model from PolyStrata Catalog');
    expect(detailHtml).toContain('Instance Settings');
    expect(detailHtml).toContain('Default Model');
    expect(detailHtml).toContain('Model Data Directory');
    expect(detailHtml).toContain('Default Context Window');
    expect(detailHtml).toContain('Switch model on request');
    expect(detailHtml).toContain('Save &amp; Restart');
    expect(overviewHtml).toContain('role="button"');

    const idleInstance = { ...fleetInstance, contextTokens: 262144, expectedContextTokens: 262144 };
    const idleOverviewHtml = renderToStaticMarkup(
      <StrataFleetOverview
        instances={[idleInstance]}
        loading={false}
        error={null}
        latestSampleFor={() => undefined}
        latestRequestFor={() => undefined}
        onControl={vi.fn(async () => {})}
        onUpdateConfig={vi.fn(async () => {})}
        onSelect={vi.fn()}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    expect(idleOverviewHtml).toContain('0k / 256k');
    expect(idleOverviewHtml).not.toContain('256k / 256k');

    const idleDetailHtml = renderToStaticMarkup(
      <StrataMonitorDetail
        instance={{
          ...idleInstance,
          runnerId: 'beeline-laptop',
          hostname: 'Beeline Laptop',
          installedModels: [],
          modelId: null,
        }}
        allInstances={[
          {
            ...fleetInstance,
            runnerId: 'chris-desktop',
            hostname: 'CHRIS-DESKTOP',
            installed: true,
            installedModels: [
              {
                id: 'qwen4-gsq-iq2_s',
                configName: 'strata-qwen4-gsq-iq2_s.json',
                vision: false,
                ready: true,
                active: true,
                missingFiles: [],
              },
            ],
          },
        ]}
        samples={[]}
        requests={[]}
        onControl={vi.fn(async () => {})}
        onUpdateConfig={vi.fn(async () => {})}
        onBack={vi.fn()}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    expect(idleDetailHtml).toContain('0%');
    expect(idleDetailHtml).toContain('0k / 256k');
    expect(idleDetailHtml).not.toContain('100%');
    expect(idleDetailHtml).toContain('Copy Model from Another Runner (LAN)');
    expect(idleDetailHtml).toContain('CHRIS-DESKTOP: qwen4-gsq-iq2_s');

    // Uninstalled GPU-eligible runner renders Set Up PolyStrata card + live bootstrap progress
    const uninstalledHtml = renderToStaticMarkup(
      <StrataFleetOverview
        instances={[
          {
            ...fleetInstance,
            installed: false,
            gpuEligible: true,
            state: 'uninstalled',
            installedModels: [],
            activeJob: {
              jobId: 'job-boot-1',
              kind: 'bootstrap',
              state: 'running',
              stepTitle: 'Creating PolyStrata virtual environment',
              startedAt: '2026-12-15T00:00:00.000Z',
              updatedAt: '2026-12-15T00:00:01.000Z',
            },
          },
        ]}
        loading={false}
        error={null}
        latestSampleFor={() => undefined}
        latestRequestFor={() => undefined}
        onControl={vi.fn(async () => {})}
        onUpdateConfig={vi.fn(async () => {})}
        onSelect={vi.fn()}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    expect(uninstalledHtml).toContain('Not Installed');
    expect(uninstalledHtml).toContain('Install PolyStrata');
    expect(uninstalledHtml).toContain('Creating PolyStrata virtual environment');

    // Installed card with running model install shows message, pulses indeterminate bar, and avoids duplicate "(model)"
    const installingHtml = renderToStaticMarkup(
      <StrataFleetOverview
        instances={[
          {
            ...fleetInstance,
            installed: true,
            state: 'installing_model',
            installedModels: [],
            modelId: null,
            activeJob: {
              jobId: 'job-install-1',
              kind: 'install_model',
              state: 'running',
              model: 'IQ2_S',
              stepTitle: 'Installing IQ2_S',
              message: 'Preparing installation in E:\\AI\\LLM\\PolyStrata-data…',
              startedAt: '2026-12-15T00:00:00.000Z',
              updatedAt: '2026-12-15T00:00:01.000Z',
            },
          },
        ]}
        loading={false}
        error={null}
        latestSampleFor={() => undefined}
        latestRequestFor={() => undefined}
        onControl={vi.fn(async () => {})}
        onUpdateConfig={vi.fn(async () => {})}
        onSelect={vi.fn()}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    expect(installingHtml).toContain('Installing IQ2_S');
    expect(installingHtml).not.toContain('Installing IQ2_S (IQ2_S)');
    expect(installingHtml).toContain('Preparing installation in E:\\AI\\LLM\\PolyStrata-data…');
    expect(installingHtml).toContain('animate-pulse');

    // Failed install job error is surfaced on the fleet card instead of silently disappearing
    const failedJobHtml = renderToStaticMarkup(
      <StrataFleetOverview
        instances={[
          {
            ...fleetInstance,
            installed: true,
            state: 'stopped',
            installedModels: [],
            modelId: null,
            activeJob: {
              jobId: 'job-install-fail',
              kind: 'install_model',
              state: 'failed',
              model: 'IQ2_S',
              stepTitle: 'Installing IQ2_S',
              error: 'ENOENT: no such file or directory, mkdir E:\\AI\\LLM\\PolyStrata-data',
              startedAt: '2026-12-15T00:00:00.000Z',
              updatedAt: '2026-12-15T00:00:01.000Z',
            },
          },
        ]}
        loading={false}
        error={null}
        latestSampleFor={() => undefined}
        latestRequestFor={() => undefined}
        onControl={vi.fn(async () => {})}
        onUpdateConfig={vi.fn(async () => {})}
        onSelect={vi.fn()}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    expect(failedJobHtml).toContain('ENOENT: no such file or directory');

    // Dropdown selects active installed model key even when live modelId is a different model_name
    const activeModelHtml = renderToStaticMarkup(
      <StrataFleetOverview
        instances={[
          {
            ...fleetInstance,
            modelId: 'Qwen4-35B-A3B',
            configuredModel: 'qwen4-ud-iq4_xs',
            installedModels: [
              {
                id: 'qwen4-gsq-iq2_s',
                configName: 'strata-qwen4-gsq-iq2_s.json',
                vision: false,
                ready: true,
                active: false,
                missingFiles: [],
              },
              {
                id: 'qwen4-ud-iq4_xs',
                configName: 'strata-qwen4-ud-iq4_xs.json',
                vision: false,
                ready: true,
                active: true,
                missingFiles: [],
              },
            ],
          },
        ]}
        loading={false}
        error={null}
        latestSampleFor={() => undefined}
        latestRequestFor={() => undefined}
        onControl={vi.fn(async () => {})}
        onUpdateConfig={vi.fn(async () => {})}
        onSelect={vi.fn()}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    expect(activeModelHtml).toContain('<option value="qwen4-ud-iq4_xs" selected=""');

    // RunnersPanel workload selector, GPU badges, and .env snippet
    const gpuRunnerHtml = renderToStaticMarkup(
      <RunnersPanel
        runners={[
          {
            ...strataRunner,
            gpuInference: true,
            gpuInferenceSource: 'token',
            gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060 Ti', vramMb: 8192 }],
          },
        ]}
        onCreateRunnerToken={vi.fn(async () => ({
          runnerToken: {
            id: 'rtok_gpu',
            name: 'chris-desktop',
            tokenPrefix: 'amr_gpu…',
            gpuInference: true,
            agentExecution: true,
            createdAt: '2026-12-15T00:00:00.000Z',
          },
          token: 'amr_gpu_secret',
        }))}
        initialRevealedToken={{
          name: 'chris-desktop',
          token: 'amr_gpu_secret',
          workloadMode: 'both',
        }}
      />,
    );
    expect(gpuRunnerHtml).toContain('GPU + Projects');
    expect(gpuRunnerHtml).toContain('NVIDIA GeForce RTX 3060 Ti');
    expect(gpuRunnerHtml).toContain('RUNNER_WORKLOAD_MODE=both');
    expect(gpuRunnerHtml).toContain('RUNNER_STRATA_DATA_DIR=E:\\AI\\LLM\\PolyStrata-data');
    // initialRevealedToken opens the Create Runner modal directly in the revealed-token view
    expect(gpuRunnerHtml).toContain('copy it now (shown once)');
    expect(gpuRunnerHtml).toContain('Copy .env');
  });
});

describe('ChatView queued steering prompt controls', () => {
  it('renders Send now and discard buttons for each queued prompt', () => {
    const html = renderToStaticMarkup(
      <ChatView
        session={{
          ...sampleSession,
          status: 'running',
          queuedPrompts: [
            { id: 'qp-1', content: 'Queued one', createdAt: '2026-12-01T15:00:00.000Z' },
            { id: 'qp-2', content: 'Queued two', createdAt: '2026-12-01T15:00:01.000Z' },
          ],
        }}
        repo={sampleRepo}
        reposCount={1}
        messages={[]}
        streamState={createInitialStreamState()}
        loading={false}
        onQuickPrompt={vi.fn()}
        onSendQueuedPromptNow={vi.fn(async () => {})}
        onRemoveQueuedPrompt={vi.fn(async () => {})}
        onOpenNewSession={vi.fn()}
        onOpenNewRepo={vi.fn()}
      />,
    );

    expect(html).toContain('Queued steering (2)');
    expect(html).toContain('Queued one');
    expect(html).toContain('Queued two');
    expect(html).toContain('Send now');
    expect(html).toContain('Stop the current turn and run this prompt immediately');
    expect(html).toContain('Discard queued prompt');
  });

  it('omits the send-now/discard controls when handlers are not provided', () => {
    const html = renderToStaticMarkup(
      <ChatView
        session={{
          ...sampleSession,
          status: 'running',
          queuedPrompts: [
            { id: 'qp-1', content: 'Queued one', createdAt: '2026-12-01T15:00:00.000Z' },
          ],
        }}
        repo={sampleRepo}
        reposCount={1}
        messages={[]}
        streamState={createInitialStreamState()}
        loading={false}
        onQuickPrompt={vi.fn()}
        onOpenNewSession={vi.fn()}
        onOpenNewRepo={vi.fn()}
      />,
    );

    expect(html).toContain('Queued steering (1)');
    expect(html).toContain('Queued one');
    expect(html).not.toContain('Send now');
    expect(html).not.toContain('Discard queued prompt');
  });
});

describe('Interactive Visual Benchmarks & Arena UI', () => {
  it('renders Standardized Visual Presets and VLM judge options in BenchmarkConfigEditor', () => {
    const html = renderToStaticMarkup(
      <BenchmarkConfigEditor
        providers={[sampleProviderStatus.provider]}
        repos={[sampleRepo]}
        runners={[]}
        onRunNow={vi.fn(async () => {})}
        onSaveSuite={vi.fn(async () => {})}
      />,
    );

    expect(html).toContain('Standardized Visual Presets');
    expect(html).toContain('Load Full 5-Pack Suite');
    expect(html).toContain('3D Interactive Rubik' + '&#x27;s Cube');
    expect(html).toContain('Bouncing Balls in Rotating Hexagon');
    expect(html).toContain('Interactive 3D Solar System Sandbox');
    expect(html).toContain('Animated SVG: Pelican Riding a Bicycle');
    expect(html).toContain('WebAudio Step Sequencer &amp; Drum Machine');
  });

  it('renders ArtifactPreviewFrame with strict allow-scripts sandbox and truncation warning', () => {
    const html = renderToStaticMarkup(
      <ArtifactPreviewFrame
        htmlContent={`<!DOCTYPE html><html><head></head><body><canvas id="c"></canvas></body></html>`}
        title="Cube Preview"
        truncatedOutputWarning={true}
      />,
    );

    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain('allow-same-origin');
    expect(html).toContain('0 errors');
    expect(html).toContain('Truncated output');
    expect(html).toContain('src="/artifact-sandbox.html"');
    expect(html).not.toContain('srcDoc="');
  });

  it('renders Comparative Podium, structured Judge Scorecard, and Blind Arena masking in BenchmarkRunDetail', () => {
    const now = '2026-12-11T00:00:00.000Z';
    const cells = [
      {
        id: 'cell-1',
        runId: 'run-arena-1',
        targetId: 't-alpha',
        targetLabel: 'Secret Alpha Provider',
        providerId: 'p1',
        modelId: 'claude-sonnet-secret',
        promptId: 'rubiks-cube-3d',
        promptLabel: '3D Cube',
        contextLength: 0,
        repeatIndex: 0,
        status: 'completed' as const,
        outputText: '<html></html>',
        artifact: {
          kind: 'html' as const,
          source: 'output_text' as const,
          htmlContent: '<!DOCTYPE html><html><body><div>Cube</div></body></html>',
          truncatedOutputWarning: false,
          captureStatus: 'captured' as const,
          screenshots: [],
          consoleLogs: [],
          runtimeErrorCount: 0,
          nonEmptyRender: true,
          animationDeltaPct: 18.5,
        },
        judgeResult: {
          score: 9.2,
          maxScore: 10,
          rationale: 'Smooth rotations and clean cubie colors.',
          visualSummary: 'Rendered crisp 3x3x3 cube.',
          usedVision: true,
          providerId: 'p-judge',
          modelId: 'vlm-judge',
          judgedAt: now,
          criteriaScores: [
            { criterionId: 'visual-clarity', name: '3D Visual Clarity', score: 23, maxScore: 25, notes: 'Sharp bevels' },
          ],
        },
        createdAt: now,
      },
      {
        id: 'cell-2',
        runId: 'run-arena-1',
        targetId: 't-beta',
        targetLabel: 'Secret Beta Provider',
        providerId: 'p2',
        modelId: 'gpt-secret',
        promptId: 'rubiks-cube-3d',
        promptLabel: '3D Cube',
        contextLength: 0,
        repeatIndex: 0,
        status: 'completed' as const,
        outputText: '<html></html>',
        createdAt: now,
      },
    ];

    const run = {
      id: 'run-arena-1',
      name: 'Arena Test',
      mode: 'inference' as const,
      status: 'completed' as const,
      configSnapshot: {
        targets: [
          { id: 't-alpha', providerId: 'p1', modelId: 'claude-sonnet-secret' },
          { id: 't-beta', providerId: 'p2', modelId: 'gpt-secret' },
        ],
      },
      summary: {
        totalCells: 2,
        completedCells: 2,
        failedCells: 0,
        cancelledCells: 0,
        totalCostUsd: 0.02,
        aggregates: [
          {
            targetId: 't-alpha',
            targetLabel: 'Secret Alpha Provider',
            providerId: 'p1',
            modelId: 'claude-sonnet-secret',
            contextLength: 0,
            totalCells: 1,
            completedCells: 1,
            failedCells: 0,
            avgJudgeScore: 9.2,
            totalCostUsd: 0.01,
          },
          {
            targetId: 't-beta',
            targetLabel: 'Secret Beta Provider',
            providerId: 'p2',
            modelId: 'gpt-secret',
            contextLength: 0,
            totalCells: 1,
            completedCells: 1,
            failedCells: 0,
            avgJudgeScore: 7.1,
            totalCostUsd: 0.01,
          },
        ],
        comparativeRankings: [
          {
            promptId: 'rubiks-cube-3d',
            promptLabel: '3D Cube',
            providerId: 'p-judge',
            modelId: 'vlm-judge',
            usedVision: true,
            verdict: 'Alpha won on rotation accuracy.',
            rankings: [
              { rank: 1, cellId: 'cell-1', targetLabel: 'Secret Alpha Provider', score: 9.2, summary: 'Crisp cube' },
              { rank: 2, cellId: 'cell-2', targetLabel: 'Secret Beta Provider', score: 7.1, summary: 'Slower' },
            ],
            judgedAt: now,
          },
        ],
      },
      createdAt: now,
    };

    const normalHtml = renderToStaticMarkup(
      <BenchmarkRunDetail
        initialRun={run}
        initialCells={cells}
        allRuns={[]}
        providers={[sampleProviderStatus.provider]}
        onBack={vi.fn()}
        onRerun={vi.fn()}
      />,
    );
    expect(normalHtml).toContain('Judge Comparative Podium');
    expect(normalHtml).toContain('Secret Alpha Provider');
    expect(normalHtml).toContain('VLM Vision');
    expect(normalHtml).toContain('3D Visual Clarity');
    expect(normalHtml).toContain('23/25');
    expect(normalHtml).toContain('Capture Visuals');

    const blindMap = buildBlindLabelMap(run.id, cells);
    expect(blindMap.get('t-alpha')).toMatch(/^Model [AB]$/);
    expect(blindMap.get('t-beta')).toMatch(/^Model [AB]$/);
    expect(blindMap.get('t-alpha')).not.toBe(blindMap.get('t-beta'));

    const blindHtml = renderToStaticMarkup(
      <BenchmarkRunDetail
        initialRun={run}
        initialCells={cells}
        allRuns={[]}
        providers={[sampleProviderStatus.provider]}
        initialBlindMode={true}
        onBack={vi.fn()}
        onRerun={vi.fn()}
      />,
    );
    expect(blindHtml).toContain('Reveal Identities');
    expect(blindHtml).toContain('Model A');
    expect(blindHtml).toContain('Model B');
    expect(blindHtml).not.toContain('Secret Alpha Provider');
    expect(blindHtml).not.toContain('Secret Beta Provider');
    expect(blindHtml).not.toContain('claude-sonnet-secret');
  });

  it('renders ModelSelectorDropdown with pinned default, catalog truncation, and Custom fallback, plus CLI judges in Benchmarks', () => {
    const manyModels = Array.from({ length: 210 }, (_, idx) => ({
      id: `openrouter/model-${idx + 1}`,
      displayName: `Model ${idx + 1}`,
      source: 'api' as const,
      contextWindowTokens: 131_072,
    }));

    const dropdownHtml = renderToStaticMarkup(
      <ModelSelectorDropdown
        value=""
        onChange={vi.fn()}
        provider={{
          ...sampleProviderStatus.provider,
          kind: 'openrouter',
          modelId: 'deepseek/deepseek-v4.1-flash-1017',
        }}
        models={manyModels}
        initialOpen={true}
        allowEmpty={true}
      />,
    );
    expect(dropdownHtml).toContain('deepseek/deepseek-v4.1-flash-1017');
    expect(dropdownHtml).toContain('Default');
    expect(dropdownHtml).toContain('Search models');
    expect(dropdownHtml).toContain('Custom…');
    expect(dropdownHtml).toContain('Showing 150 of 211 models');

    const cliProvider = {
      ...sampleProviderStatus.provider,
      id: 'cli-agy',
      name: 'Gemini Antigravity',
      kind: 'cli' as const,
      harnessType: 'agy' as const,
      modelId: 'gemini-pro-orchestrator-neon',
    };

    const editorHtml = renderToStaticMarkup(
      <BenchmarkConfigEditor
        providers={[cliProvider]}
        repos={[sampleRepo]}
        runners={[]}
        initialSuite={{
          id: 'suite-cli-judge',
          name: 'CLI Judge Suite',
          description: '',
          tags: [],
          mode: 'agentic',
          targets: [{ id: 't1', providerId: cliProvider.id, modelId: 'gemini-pro-orchestrator-neon' }],
          config: {
            prompts: [{ id: 'p1', label: 'Task', content: 'Build' }],
            repoId: null,
            baseBranch: null,
            verifyCommand: null,
            verifyTimeoutMs: 60000,
            cleanupWorktree: true,
            mode: 'autopilot',
            requiredLabels: [],
            repeats: 1,
          },
          judgeConfig: {
            enabled: true,
            providerId: cliProvider.id,
            rubric: 'Score',
            scaleMax: 10,
            includeScreenshots: true,
            runComparativeRanking: true,
          },
          createdAt: '2026-12-11T00:00:00.000Z',
          updatedAt: '2026-12-11T00:00:00.000Z',
        }}
        onRunNow={vi.fn(async () => {})}
        onSaveSuite={vi.fn(async () => {})}
      />,
    );
    expect(editorHtml).toContain('Gemini Antigravity (cli · agy');
    expect(editorHtml).toContain('aria-haspopup="listbox"');
    expect(editorHtml).toContain('Judge Model (opt.)');

    const runDetailHtml = renderToStaticMarkup(
      <BenchmarkRunDetail
        initialRun={{
          id: 'run-cli-judge',
          name: 'CLI Judge Run',
          mode: 'agentic',
          status: 'completed',
          configSnapshot: {
            targets: [{ id: 't1', providerId: cliProvider.id, modelId: 'gemini-pro-orchestrator-neon' }],
          },
          createdAt: '2026-12-11T00:00:00.000Z',
        }}
        initialCells={[]}
        allRuns={[]}
        providers={[cliProvider]}
        onBack={vi.fn()}
        onRerun={vi.fn()}
      />,
    );
    expect(runDetailHtml).toContain('Gemini Antigravity (cli · agy');
    expect(runDetailHtml).toContain('aria-label="Judge Model"');
  });

  it('configures Tailwind dark variant, high-contrast light tokens, and paired component classes', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/index.css'), 'utf8');
    expect(css).toContain('@custom-variant dark (&:where(.dark, .dark *));');
    expect(css).toContain('--bg-canvas: #f1f5f9;');
    expect(css).toContain('--border-subtle: #d5dde8;');
    expect(css).toContain('--text-muted: #475569;');

    const indexHtml = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
    expect(indexHtml).toContain('content="#f1f5f9" media="(prefers-color-scheme: light)"');

    const benchmarksHtml = renderToStaticMarkup(
      <BenchmarksView
        providers={[sampleProviderStatus.provider]}
        repos={[sampleRepo]}
        runners={[]}
      />,
    );
    expect(benchmarksHtml).toContain('border-[var(--border-subtle)]');
    expect(benchmarksHtml).toContain('text-indigo-700 dark:text-indigo-300');
    expect(benchmarksHtml).not.toMatch(/\bbg-zinc-(?:800|900|950)\b/);
    expect(benchmarksHtml).not.toMatch(/\btext-zinc-(?:100|200|300|400|500)\b/);

    const galleryHtml = renderToStaticMarkup(<BenchmarkScreenshotGallery screenshots={[]} />);
    expect(galleryHtml).toContain('border-[var(--border-subtle)]');
    expect(galleryHtml).not.toContain('bg-zinc-950');

    const previewHtml = renderToStaticMarkup(<ArtifactPreviewFrame htmlContent="<p>ok</p>" />);
    expect(previewHtml).toContain('text-emerald-700 dark:text-emerald-300');
    expect(previewHtml).not.toContain('bg-zinc-950');

    const detailHtml = renderToStaticMarkup(
      <StrataMonitorDetail
        instance={{
          installed: true,
          managed: true,
          gpuEligible: true,
          installedModels: [],
          runnerId: 'r1',
          hostname: 'host',
          instanceId: 'default',
          displayName: 'Local',
          state: 'running',
          preset: 'qwen4-local',
          availablePresets: ['qwen4-local'],
          expectedAccess: 'local',
          configuredAccess: 'local',
          port: 8080,
          lanAddresses: [],
          endpoints: ['http://127.0.0.1:8080'],
          bindStatus: 'loopback_only',
          bindOk: true,
          listenAddresses: ['127.0.0.1:8080'],
          healthOk: true,
          modelsOk: true,
          modelId: 'm1',
          availableModels: ['m1'],
          contextTokens: 8192,
          expectedContextTokens: 8192,
          freeMemoryMb: 16384,
          firewallRuleOk: true,
          autoStartEnabled: false,
          idleStopMinutes: 30,
          lastError: null,
          warnings: [],
          checkedAt: '2026-12-10T00:00:00.000Z',
        }}
        samples={[
          {
            instanceId: 'default',
            capturedAt: '2026-12-10T00:00:00.000Z',
            state: 'running',
            modelId: 'm1',
            gpu: { name: 'RTX', loadPct: 50, vramUsedMb: 1000, vramTotalMb: 2000 },
            memoryUsedMb: 1000,
            memoryTotalMb: 2000,
            decodeTokensPerSec: 40,
            prefillTokensPerSec: 200,
            contextTokens: 1000,
            contextWindowTokens: 8192,
          },
          {
            instanceId: 'default',
            capturedAt: '2026-12-10T00:00:05.000Z',
            state: 'running',
            modelId: 'm1',
            gpu: { name: 'RTX', loadPct: 55, vramUsedMb: 1100, vramTotalMb: 2000 },
            memoryUsedMb: 1100,
            memoryTotalMb: 2000,
            decodeTokensPerSec: 42,
            prefillTokensPerSec: 210,
            contextTokens: 1200,
            contextWindowTokens: 8192,
          },
        ]}
        requests={[]}
        onControl={vi.fn(async () => {})}
        onUpdateConfig={vi.fn(async () => {})}
        onBack={vi.fn()}
        onRefresh={vi.fn(async () => {})}
      />,
    );
    expect(detailHtml).toContain('stroke-cyan-700 dark:stroke-cyan-400');
    expect(detailHtml).not.toContain('stroke="#22d3ee"');
  });

  it('renders dedicated scroll containers on full-page views inside the locked Main Column', () => {
    const benchmarksHtml = renderToStaticMarkup(
      <BenchmarksView
        providers={[sampleProviderStatus.provider]}
        repos={[sampleRepo]}
        runners={[]}
        onOpenSession={vi.fn()}
      />,
    );
    expect(benchmarksHtml).toMatch(
      /^<div class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">/,
    );

    const fleetHtml = renderToStaticMarkup(<FleetView runners={[]} />);
    expect(fleetHtml).toMatch(
      /^<div class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain">/,
    );

    const memoriesHtml = renderToStaticMarkup(
      <MemoriesView projects={[]} onOpenProject={vi.fn()} onOpenSession={vi.fn()} />,
    );
    expect(memoriesHtml).toMatch(
      /^<div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto overscroll-contain">/,
    );

    const embeddedMemoriesHtml = renderToStaticMarkup(
      <MemoriesView
        projects={[]}
        projectId="proj-1"
        hideScopeFilter
        defaultScope="project"
        embedded
      />,
    );
    expect(embeddedMemoriesHtml).toMatch(/^<div class="min-w-0 space-y-4">/);
    expect(embeddedMemoriesHtml).not.toContain('overflow-y-auto');
    expect(embeddedMemoriesHtml).not.toContain('overscroll-contain');

    const routingHtml = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[sampleProviderStatus]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
      />,
    );
    expect(routingHtml).toMatch(
      /^<div class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain/,
    );
  });

  it('sorts memory tags by cross-list frequency with insertion-order tiebreak', () => {
    const frequency = new Map([
      ['gamma', 5],
      ['epsilon', 4],
      ['alpha', 1],
    ]);
    expect(sortTagsByFrequency(['alpha', 'beta', 'gamma', 'delta', 'epsilon'], frequency)).toEqual([
      'gamma',
      'epsilon',
      'alpha',
      'beta',
      'delta',
    ]);
  });

  it('caps card tag pills at 3 behind a +N pill and reveals all when expanded', () => {
    const tags = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'];
    const frequency = new Map([
      ['gamma', 5],
      ['epsilon', 4],
      ['alpha', 1],
    ]);
    const collapsed = renderToStaticMarkup(
      <MemoryTagPills
        tags={tags}
        frequency={frequency}
        expanded={false}
        activeTag={null}
        onSelectTag={() => {}}
        onOverflowClick={() => {}}
      />,
    );
    // Most frequent tag first; only the top 3 pills render, the rest collapse behind +2.
    expect(collapsed.indexOf('>gamma<')).toBeLessThan(collapsed.indexOf('>epsilon<'));
    expect(collapsed).toContain('>alpha<');
    expect(collapsed).toContain('+2');
    expect(collapsed).not.toContain('>beta<');
    expect(collapsed).not.toContain('>delta<');

    const expanded = renderToStaticMarkup(
      <MemoryTagPills
        tags={tags}
        frequency={frequency}
        expanded
        activeTag={null}
        onSelectTag={() => {}}
        onOverflowClick={() => {}}
      />,
    );
    for (const tag of tags) expect(expanded).toContain(`>${tag}<`);
    expect(expanded).not.toContain('+2');
  });

  it('caps the tag filter strip at the top 10 with a more toggle and keeps the active tag visible', () => {
    const knownTags = Array.from({ length: 12 }, (_, i) => `tag-${String(i + 1).padStart(2, '0')}`);
    const collapsed = renderToStaticMarkup(
      <MemoryTagFilterStrip
        knownTags={knownTags}
        activeTag={null}
        showAll={false}
        onSelectTag={() => {}}
        onToggleShowAll={() => {}}
      />,
    );
    expect(collapsed).toContain('>tag-10<');
    expect(collapsed).not.toContain('>tag-11<');
    expect(collapsed).toContain('more ▾ (2)');

    const expandedStrip = renderToStaticMarkup(
      <MemoryTagFilterStrip
        knownTags={knownTags}
        activeTag={null}
        showAll
        onSelectTag={() => {}}
        onToggleShowAll={() => {}}
      />,
    );
    expect(expandedStrip).toContain('>tag-12<');
    expect(expandedStrip).toContain('less ▴');

    // An active filter outside the top 10 stays visible so the selection is never hidden.
    const withActive = renderToStaticMarkup(
      <MemoryTagFilterStrip
        knownTags={knownTags}
        activeTag="tag-12"
        showAll={false}
        onSelectTag={() => {}}
        onToggleShowAll={() => {}}
      />,
    );
    expect(withActive).toContain('>tag-12<');
    expect(withActive).toContain('>tag-10<');
  });

  it('renders bootingRunners startup progress cards in RunnersPanel and multi-runner selector in RoutingConsole', () => {
    const booting: RunnerStartupStatus[] = [
      {
        runnerId: 'homelab-runner-1',
        stage: 'restoring_state',
        detail: 'Restoring CLI auth and config files',
        progressPct: 45,
        hostname: 'agent-mesh-runner-xyz',
        version: '3.18.4',
        startedAt: '2026-12-11T14:00:00.000Z',
        updatedAt: '2026-12-11T14:00:02.000Z',
      },
    ];
    const panelHtml = renderToStaticMarkup(
      <RunnersPanel runners={[]} bootingRunners={booting} />,
    );
    expect(panelHtml).toContain('0 online');
    expect(panelHtml).toContain('1 starting');
    expect(panelHtml).toContain('homelab-runner-1');
    expect(panelHtml).toContain('Starting up');
    expect(panelHtml).toContain('Restoring state');
    expect(panelHtml).toContain('Restoring CLI auth and config files');
    expect(panelHtml).toContain('45%');
    expect(panelHtml).not.toContain('No runners connected');

    const runners: RunnerDto[] = [
      {
        runnerId: 'homelab-runner-1',
        hostname: 'homelab-runner-1',
        platform: 'linux',
        version: '3.18.4',
        role: 'pooled',
        labels: [],
        priority: 100,
        dedicated: false,
        agentExecution: true,
        capabilities: [{ harness: 'copilot', available: true }],
        activeTurnIds: [],
        connectedAt: '2026-12-11T14:00:00.000Z',
        lastHeartbeatAt: '2026-12-11T14:00:00.000Z',
        gpuInference: false,
        gpus: [],
        strataInstances: [],
      },
      {
        runnerId: 'Chris Desktop',
        hostname: 'CHRIS-DESKTOP',
        platform: 'win32',
        version: '3.18.4',
        role: 'local',
        labels: ['windows'],
        priority: 10,
        dedicated: false,
        agentExecution: true,
        capabilities: [{ harness: 'copilot', available: true }],
        activeTurnIds: [],
        connectedAt: '2026-12-11T14:00:00.000Z',
        lastHeartbeatAt: '2026-12-11T14:00:00.000Z',
        gpuInference: false,
        gpus: [],
        strataInstances: [],
      },
    ];

    const routingHtml = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[sampleProviderStatus]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
        runners={runners}
        initialCliAuthStatus={{
          runnerOnline: true,
          runnerId: 'Chris Desktop',
          statuses: [
            {
              harness: 'copilot',
              available: true,
              authenticated: true,
              authMethod: 'keyring',
              detail: 'Signed in as chris_personal (OS keyring) · 1.0.124',
            },
          ],
          error: null,
        }}
      />,
    );
    expect(routingHtml).toContain('Target runner for CLI authentication');
    expect(routingHtml).toContain('homelab-runner-1');
    expect(routingHtml).toContain('Chris Desktop');
    expect(routingHtml).toContain('Signed in as chris_personal (OS keyring)');
  });

  it('lists installed Fleet PolyStrata devices in BenchmarkConfigEditor Inference mode and skips cli initial target', () => {
    const cliOnlyProvider = {
      ...sampleProviderStatus.provider,
      id: 'cli-copilot',
      name: 'Copilot CLI',
      kind: 'cli' as const,
      harnessType: 'copilot' as const,
      modelId: 'gpt-5',
    };
    const fleetRunner: RunnerDto = {
      runnerId: 'custom-gpu-box',
      hostname: 'CUSTOM-GPU-BOX',
      platform: 'win32',
      version: '3.18.4',
      role: 'local',
      labels: [],
      priority: 10,
      dedicated: false,
      agentExecution: true,
      capabilities: [{ harness: 'copilot', available: true }],
      activeTurnIds: [],
      connectedAt: '2026-12-15T00:00:00.000Z',
      lastHeartbeatAt: '2026-12-15T00:00:00.000Z',
      gpuInference: true,
      gpus: [],
      strataInstances: [
        {
          instanceId: 'default',
          installed: true,
          managed: true,
          gpuEligible: true,
          state: 'stopped',
          preset: 'qwen4-35b',
          availablePresets: ['qwen4-35b', 'gemma4-26b'],
          expectedAccess: 'lan',
          configuredAccess: 'lan',
          port: 8080,
          lanAddresses: ['192.168.1.50'],
          endpoints: ['http://192.168.1.50:8080'],
          bindStatus: 'not_listening',
          bindOk: false,
          listenAddresses: [],
          healthOk: false,
          modelsOk: false,
          modelId: null,
          configuredModel: 'qwen4-35b-iq4',
          availableModels: ['qwen4-35b-iq4'],
          installedModels: [
            {
              id: 'qwen4-35b-iq4',
              configName: 'strata-qwen4.json',
              vision: false,
              ready: true,
              active: false,
              missingFiles: [],
            },
          ],
          contextTokens: null,
          expectedContextTokens: 262144,
          freeMemoryMb: 32768,
          firewallRuleOk: true,
          autoStartEnabled: false,
          idleStopMinutes: 30,
          warnings: [],
          lastError: null,
          checkedAt: '2026-12-15T00:00:00.000Z',
        },
      ],
    };

    const html = renderToStaticMarkup(
      <BenchmarkConfigEditor
        providers={[cliOnlyProvider]}
        repos={[sampleRepo]}
        runners={[fleetRunner]}
        onRunNow={vi.fn(async () => {})}
        onSaveSuite={vi.fn(async () => {})}
      />,
    );
    expect(html).toContain('Fleet PolyStrata Devices');
    expect(html).toContain('CUSTOM-GPU-BOX (strata · Fleet [stopped])');
    expect(html).toContain('strata::custom-gpu-box::default');
    expect(html).toContain('qwen4-35b-iq4');
    // CLI provider must not be selected as an Inference target
    expect(html).not.toContain('Copilot CLI (cli · copilot)');
  });

  it('renders RAM readout, unified Clear RAM controls, and ClearMemoryFeedback across panels', () => {
    const runnerWithRam: RunnerDto = {
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.18.4',
      role: 'local',
      labels: ['windows'],
      priority: 10,
      dedicated: false,
      agentExecution: true,
      capabilities: [{ harness: 'copilot', available: true }],
      activeTurnIds: [],
      connectedAt: '2026-12-15T00:00:00.000Z',
      lastHeartbeatAt: '2026-12-15T00:00:00.000Z',
      freeMemoryMb: 12288,
      totalMemoryMb: 65536,
      diskFreeMb: 102400,
      gpuInference: true,
      gpus: [],
      strataInstances: [],
    };
    const panelHtml = renderToStaticMarkup(<RunnersPanel runners={[runnerWithRam]} />);
    expect(panelHtml).toContain('RAM: 12.0 GB / 64.0 GB free');
    expect(panelHtml).toContain('Clear RAM');
    expect(panelHtml).not.toContain('>Deep<');

    const strataInstance: StrataInstanceDto = {
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      instanceId: 'default',
      installed: true,
      managed: true,
      gpuEligible: true,
      installedModels: [],
      state: 'running',
      preset: 'qwen4-lan',
      availablePresets: ['qwen4-lan', 'qwen4-local'],
      expectedAccess: 'lan',
      configuredAccess: 'lan',
      port: 8080,
      lanAddresses: ['192.168.1.50'],
      endpoints: ['http://192.168.1.50:8080/v1'],
      bindStatus: 'lan',
      bindOk: true,
      listenAddresses: ['0.0.0.0:8080'],
      healthOk: true,
      modelsOk: true,
      modelId: 'qwen4-35b-a3b',
      availableModels: ['qwen4-35b-a3b'],
      contextTokens: 262144,
      expectedContextTokens: 262144,
      freeMemoryMb: 12288,
      firewallRuleOk: true,
      autoStartEnabled: true,
      idleStopMinutes: 0,
      warnings: [],
      lastError: null,
      checkedAt: '2026-12-16T00:00:00.000Z',
    };

    const overviewHtml = renderToStaticMarkup(
      <StrataFleetOverview
        instances={[strataInstance]}
        loading={false}
        error={null}
        latestSampleFor={() => undefined}
        latestRequestFor={() => undefined}
        onControl={async () => undefined}
        onUpdateConfig={async () => undefined}
        onSelect={() => undefined}
        onRefresh={async () => undefined}
      />,
    );
    expect(overviewHtml).toContain('Clear RAM');
    expect(overviewHtml).not.toContain('>Deep<');

    const detailHtml = renderToStaticMarkup(
      <StrataMonitorDetail
        instance={strataInstance}
        samples={[]}
        requests={[]}
        onControl={async () => undefined}
        onUpdateConfig={async () => undefined}
        onBack={() => undefined}
        onRefresh={async () => undefined}
      />,
    );
    expect(detailHtml).toContain('Clear RAM');
    expect(detailHtml).not.toContain('>Deep<');

    const feedbackHtml = renderToStaticMarkup(
      <ClearMemoryFeedback
        result={{
          ok: true,
          mode: 'aggressive',
          beforeFreeMb: 8192,
          afterFreeMb: 14336,
          freedMb: 6144,
          totalMemoryMb: 65536,
          actions: ['Closed idle apps: chrome', 'Trimmed working sets for 20 process(es)'],
          closedProcesses: ['chrome'],
          strataUnloaded: false,
          warnings: [
            'Standby list purge was skipped: it requires SeProfileSingleProcessPrivilege (admin/SYSTEM)...',
          ],
          error: null,
          durationMs: 250,
        }}
      />,
    );
    expect(feedbackHtml).toContain('6.0 GB freed');
    expect(feedbackHtml).toContain('14.0 GB of 64 GB free');
    expect(feedbackHtml).toContain('Closed idle apps: chrome');
    expect(feedbackHtml).toContain('--install-ram-helper');

    const enrichedFeedbackHtml = renderToStaticMarkup(
      <ClearMemoryFeedback
        result={{
          ok: true,
          mode: 'aggressive',
          beforeFreeMb: 4300,
          afterFreeMb: 4300,
          freedMb: 0,
          totalMemoryMb: 32472,
          actions: [
            'Purged Windows Standby Page List via elevated helper task',
            'Trimmed working sets for 15 process(es)',
          ],
          closedProcesses: ['Creative Cloud'],
          strataUnloaded: false,
          warnings: [],
          error: null,
          durationMs: 420,
          standbyCacheBeforeMb: 4100,
          standbyCacheAfterMb: 600,
          standbyPurgedMb: 3500,
          commitUsedBeforeMb: 41165,
          commitUsedAfterMb: 40200,
          commitLimitMb: 42400,
          commitFreedMb: 1850,
          topProtectedProcess: {
            name: 'strata-poly',
            memoryMb: 16200,
            privateMemoryMb: 23500,
          },
        }}
      />,
    );
    expect(enrichedFeedbackHtml).toContain('1.8 GB commit freed');
    expect(enrichedFeedbackHtml).toContain('already counted in Windows Available RAM');
    expect(enrichedFeedbackHtml).toContain('Protected: strata-poly holding 15.8 GB (22.9 GB committed)');
    expect(enrichedFeedbackHtml).toContain('95%');
  });

  it('detects PolyStrata busy 409 errors for inline Force Stop confirmation', () => {
    expect(
      isStrataBusyError('PolyStrata is busy with an active inference request; cannot unload right now.'),
    ).toBe(true);
    expect(isStrataBusyError('HTTP 409 Conflict')).toBe(true);
    expect(isStrataBusyError('Runner disconnected')).toBe(false);
  });

  it('renders RunnersPanel harness sync progress, deferred state, unreachable companion badge, Sync CLIs/Update All CLIs buttons, and CompanionFormModal cross-platform fields', () => {
    const runners: RunnerDto[] = [
      {
        runnerId: 'runner-syncing',
        hostname: 'SYNC-BOX',
        platform: 'linux',
        version: '3.23.5',
        role: 'pooled',
        labels: ['linux'],
        priority: 100,
        dedicated: false,
        agentExecution: true,
        capabilities: [{ harness: 'claude', available: true, version: '2.1.0' }],
        activeTurnIds: [],
        connectedAt: '2026-12-16T00:00:00.000Z',
        lastHeartbeatAt: '2026-12-16T00:00:00.000Z',
        gpuInference: false,
        gpus: [],
        strataInstances: [],
        harnessSyncStatus: {
          state: 'running',
          enabled: true,
          currentTarget: 'codex',
          items: [
            { kind: 'harness', id: 'claude', name: 'claude', state: 'up_to_date', version: '2.1.0' },
            { kind: 'harness', id: 'codex', name: 'codex', state: 'installing', detail: 'Installing codex…' },
            {
              kind: 'companion',
              id: 'comp-aip',
              name: 'aip',
              state: 'unreachable',
              detail: 'DNS lookup failed',
              nextRetryAt: '2026-12-16T01:00:00.000Z',
            },
          ],
        },
      },
      {
        runnerId: 'runner-deferred',
        hostname: 'BUSY-BOX',
        platform: 'win32',
        version: '3.23.5',
        role: 'local',
        labels: ['windows'],
        priority: 10,
        dedicated: false,
        agentExecution: true,
        capabilities: [{ harness: 'claude', available: true }],
        activeTurnIds: ['turn-1'],
        connectedAt: '2026-12-16T00:00:00.000Z',
        lastHeartbeatAt: '2026-12-16T00:00:00.000Z',
        gpuInference: false,
        gpus: [],
        strataInstances: [],
        harnessSyncStatus: {
          state: 'deferred',
          enabled: true,
          reason: 'active_turns',
          items: [],
        },
      },
      {
        runnerId: 'runner-gpu-only',
        hostname: 'GPU-BOX',
        platform: 'win32',
        version: '3.23.5',
        role: 'local',
        labels: ['gpu'],
        priority: 10,
        dedicated: false,
        agentExecution: false,
        capabilities: [],
        activeTurnIds: [],
        connectedAt: '2026-12-16T00:00:00.000Z',
        lastHeartbeatAt: '2026-12-16T00:00:00.000Z',
        gpuInference: true,
        gpus: [],
        strataInstances: [],
      },
    ];

    const panelHtml = renderToStaticMarkup(<RunnersPanel runners={runners} />);
    expect(panelHtml).toContain('Update All CLIs');
    expect(panelHtml).toContain('Sync CLIs');
    expect(panelHtml).toContain('Syncing codex…');
    expect(panelHtml).toContain('CLI update queued');
    expect(panelHtml).toContain('aip unreachable (network)');
    const gpuOnlySection = panelHtml.split('GPU-BOX')[1] ?? '';
    expect(gpuOnlySection).not.toContain('Sync CLIs');

    const modalHtml = renderToStaticMarkup(
      <CompanionFormModal
        companion={{
          id: 'comp-aip',
          name: 'AIP',
          binary: 'aip',
          installCommand: 'curl -fsSL https://corp.internal/aip.sh | bash',
          installCommandWindows: 'irm https://corp.internal/aip.ps1 | iex',
          requiredRunnerLabels: ['tailscale', 'corp-vpn'],
          stateDirs: ['.aip'],
          enabled: true,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        }}
        onClose={vi.fn()}
        onSaved={vi.fn(async () => {})}
      />,
    );
    expect(modalHtml).toContain('Linux / macOS Install / Update Command (bash, optional)');
    expect(modalHtml).toContain('Windows Install / Update Command (PowerShell, optional)');
    expect(modalHtml).toContain('irm https://corp.internal/aip.ps1 | iex');
    expect(modalHtml).toContain('Required Runner Labels (optional)');
    expect(modalHtml).toContain('tailscale');
    expect(modalHtml).toContain('corp-vpn');

    const consoleHtml = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[sampleProviderStatus]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onRefreshAll={vi.fn(async () => {})}
        onChangeWorkHours={vi.fn(async () => {})}
        initialCompanions={[
          {
            id: 'comp-win',
            name: 'WinAIP',
            binary: 'aip',
            installCommand: null,
            installCommandWindows: 'irm https://corp.internal/aip.ps1 | iex',
            requiredRunnerLabels: ['tailscale'],
            stateDirs: ['.aip'],
            enabled: true,
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:00:00.000Z',
          },
        ]}
        initialCliAuthStatus={{
          runnerOnline: true,
          statuses: [],
          companions: [
            {
              id: 'comp-win',
              configured: true,
              name: 'WinAIP',
              binary: 'aip',
              source: 'db',
              installConfigured: true,
              available: false,
              authenticated: null,
              detail: 'aip binary not found in PATH',
            },
          ],
          error: null,
        }}
      />,
    );
    expect(consoleHtml).toContain('Install / Update All');
    expect(consoleHtml).toContain('tailscale');
  });

  it('renders PR review session navigation, fix/rerun/skip actions, and Trigger Ship review toggle', () => {
    const failedReviewStatus: ShipStatusResponse = {
      shipRun: {
        id: 'ship-rev-1',
        sessionId: 'sess-1',
        branchName: 'agentmesh/v3-pwa',
        prNumber: 216,
        prUrl: 'https://github.com/ckingdon/agent-mesh/pull/216',
        ciStatus: 'passing',
        ciFixAttempts: 0,
        reviewSessionId: '0ff10b35-acf9-4c8f-bcac-ee608c0f08ba',
        reviewFixAttempts: 2,
        status: 'failed',
        lastError: 'PR review requested changes on PR #216 after exhausting 2 automated fix attempt(s)',
        pipelineDetails: {
          prChecks: [],
          releaseWorkflowStatus: 'none',
          releaseWorkflowRuns: [],
          releasePublished: false,
          releaseDraft: false,
          reviewSessionId: '0ff10b35-acf9-4c8f-bcac-ee608c0f08ba',
          reviewVerdict: 'request_changes',
        },
        updatedAt: '2026-12-16T00:00:00.000Z',
      },
      history: [],
    };

    const drawerHtml = renderToStaticMarkup(
      <SideDrawer
        open={true}
        onClose={vi.fn()}
        activeTab="ship"
        onChangeTab={vi.fn()}
        session={sampleSession}
        artifacts={[]}
        onSaveArtifact={vi.fn(async () => {})}
        onExecuteAutopilot={vi.fn(async () => {})}
        diff={null}
        diffLoading={false}
        diffError={null}
        onRefreshDiff={vi.fn(async () => {})}
        shipStatus={failedReviewStatus}
        shipLoading={false}
        shipError={null}
        onRefreshShip={vi.fn(async () => {})}
        onStartShip={vi.fn(async () => {})}
        onCancelShip={vi.fn(async () => {})}
        onRetryShip={vi.fn(async () => {})}
        onSkipPrReview={vi.fn(async () => {})}
        onSelectSession={vi.fn()}
      />,
    );

    expect(drawerHtml).toContain('View review session (0ff10b35)');
    expect(drawerHtml).toContain('Fix Review Issues &amp; Continue');
    expect(drawerHtml).toContain('Re-run Review');
    expect(drawerHtml).toContain('Skip Review &amp; Finish');
    expect(drawerHtml).toContain('Run automated PR review');

    const reviewChatHtml = renderToStaticMarkup(
      <ChatView
        session={{
          ...sampleSession,
          id: '0ff10b35-acf9-4c8f-bcac-ee608c0f08ba',
          sessionKind: 'pr_review',
          parentSessionId: 'sess-1',
          phase: 'pr_review',
          mode: 'interactive',
          title: 'PR Review: Test',
        }}
        repo={sampleRepo}
        reposCount={1}
        messages={[]}
        streamState={createInitialStreamState()}
        loading={false}
        onQuickPrompt={vi.fn()}
        onSelectSession={vi.fn()}
        onOpenNewSession={vi.fn()}
        onOpenNewRepo={vi.fn()}
      />,
    );

    expect(reviewChatHtml).toContain('Read-only automated PR review session');
    expect(reviewChatHtml).toContain('← Back to parent session');
  });

  it('uses server-resolved effectivePolicy retry limits in the Ship tab', () => {
    const baseProps = {
      open: true,
      onClose: vi.fn(),
      activeTab: 'ship' as const,
      onChangeTab: vi.fn(),
      session: sampleSession,
      artifacts: [],
      onSaveArtifact: vi.fn(async () => {}),
      onExecuteAutopilot: vi.fn(async () => {}),
      diff: null,
      diffLoading: false,
      diffError: null,
      onRefreshDiff: vi.fn(async () => {}),
      shipLoading: false,
      shipError: null,
      onRefreshShip: vi.fn(async () => {}),
      onStartShip: vi.fn(async () => {}),
      onCancelShip: vi.fn(async () => {}),
      onRetryShip: vi.fn(async () => {}),
      onSkipPrReview: vi.fn(async () => {}),
      onSelectSession: vi.fn(),
    };

    // The PR review fix stepper shows the effective review-fix max.
    const fixingHtml = renderToStaticMarkup(
      <SideDrawer
        {...baseProps}
        shipStatus={{
          shipRun: {
            id: 'ship-eff-1',
            sessionId: 'sess-1',
            branchName: 'agentmesh/v3-pwa',
            prNumber: 55,
            prUrl: 'https://github.com/ckingdon/agent-mesh/pull/55',
            ciStatus: 'passing',
            ciFixAttempts: 0,
            reviewFixAttempts: 1,
            status: 'pr_review_fixing',
            updatedAt: '2026-12-16T00:00:00.000Z',
          },
          history: [],
          effectivePolicy: { maxCiFixAttempts: 3, maxReviewFixAttempts: 4 },
        }}
      />,
    );
    expect(fixingHtml).toContain('Fixing review findings (attempt 1/4)…');

    // With review fixes disabled (0), a failed request_changes run offers the
    // plain retry button instead of "Fix Review Issues & Continue".
    const disabledReviewHtml = renderToStaticMarkup(
      <SideDrawer
        {...baseProps}
        shipStatus={{
          shipRun: {
            id: 'ship-eff-2',
            sessionId: 'sess-1',
            branchName: 'agentmesh/v3-pwa',
            prNumber: 56,
            prUrl: 'https://github.com/ckingdon/agent-mesh/pull/56',
            ciStatus: 'passing',
            ciFixAttempts: 0,
            status: 'failed',
            lastError: 'PR review requested changes',
            mergedAt: null,
            releaseTag: null,
            releaseUrl: null,
            pipelineDetails: {
              prChecks: [],
              releaseWorkflowStatus: 'none',
              releaseWorkflowRuns: [],
              releasePublished: false,
              releaseDraft: false,
              reviewVerdict: 'request_changes',
            },
            createdAt: '2026-12-16T00:00:00.000Z',
            updatedAt: '2026-12-16T00:05:00.000Z',
          },
          history: [],
          effectivePolicy: { maxCiFixAttempts: 3, maxReviewFixAttempts: 0 },
        }}
      />,
    );
    expect(disabledReviewHtml).toContain('Continue / Retry Ship');
    expect(disabledReviewHtml).not.toContain('Fix Review Issues &amp; Continue');

    // The CI retry suffix on the retry button follows the effective CI max,
    // with singular/plural forms and a bare label when CI fixes are disabled.
    const failedCiRun = {
      id: 'ship-eff-3',
      sessionId: 'sess-1',
      branchName: 'agentmesh/v3-pwa',
      prNumber: 57,
      prUrl: 'https://github.com/ckingdon/agent-mesh/pull/57',
      ciStatus: 'failing' as const,
      ciFixAttempts: 2,
      status: 'failed' as const,
      lastError: 'CI failed (test) after exhausting automated fix attempt(s)',
      mergedAt: null,
      releaseTag: null,
      releaseUrl: null,
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:05:00.000Z',
    };
    const ciFiveHtml = renderToStaticMarkup(
      <SideDrawer
        {...baseProps}
        shipStatus={{
          shipRun: { ...failedCiRun },
          history: [],
          effectivePolicy: { maxCiFixAttempts: 5, maxReviewFixAttempts: 2 },
        }}
      />,
    );
    expect(ciFiveHtml).toContain('Continue / Retry Ship (+5 CI retries)');

    const ciOneHtml = renderToStaticMarkup(
      <SideDrawer
        {...baseProps}
        shipStatus={{
          shipRun: { ...failedCiRun },
          history: [],
          effectivePolicy: { maxCiFixAttempts: 1, maxReviewFixAttempts: 2 },
        }}
      />,
    );
    expect(ciOneHtml).toContain('Continue / Retry Ship (+1 CI retry)');
    expect(ciOneHtml).not.toContain('(+1 CI retries)');

    const ciZeroHtml = renderToStaticMarkup(
      <SideDrawer
        {...baseProps}
        shipStatus={{
          shipRun: { ...failedCiRun },
          history: [],
          effectivePolicy: { maxCiFixAttempts: 0, maxReviewFixAttempts: 2 },
        }}
      />,
    );
    expect(ciZeroHtml).toContain('Continue / Retry Ship');
    expect(ciZeroHtml).not.toContain('CI retries');
  });
});

describe('UpdateToast', () => {
  it('renders an accessible floating card with title, subtitle, Reload, and dismiss controls', () => {
    const html = renderToStaticMarkup(
      <UpdateToast version="3.1.0" onReload={vi.fn()} onDismiss={vi.fn()} />,
    );

    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('New version available');
    expect(html).toContain('Reload to apply the latest AgentMesh update.');
    expect(html).toContain('Reload');
    expect(html).toContain('aria-label="Dismiss update notification"');
    expect(html).toContain('title="Version 3.1.0"');
  });

  it('positions mobile top-center below the TopBar and desktop bottom-right above z-40 drawers', () => {
    const html = renderToStaticMarkup(
      <UpdateToast version={null} onReload={vi.fn()} onDismiss={vi.fn()} />,
    );

    // Layering: above TopBar (z-20) / popovers (z-30) / drawers (z-40),
    // below blocking modals (z-50 / z-[60]).
    expect(html).toContain('z-[45]');
    // Mobile: anchored below the h-14 TopBar with safe-area awareness.
    expect(html).toContain('top-[calc(3.5rem+env(safe-area-inset-top,0px)+0.5rem)]');
    expect(html).toContain('left-1/2');
    expect(html).toContain('-translate-x-1/2');
    // Desktop: bottom-right corner.
    expect(html).toContain('sm:top-auto');
    expect(html).toContain('sm:bottom-5');
    expect(html).toContain('sm:left-auto');
    expect(html).toContain('sm:right-5');
    expect(html).toContain('sm:translate-x-0');
    expect(html).toContain('am-toast-in');
  });
});

describe('update-toast deployment config', () => {
  it('serves /version.json with no-store caching from both Docker and Helm nginx configs', () => {
    const dockerConf = readFileSync(
      resolve(process.cwd(), '../../deploy/docker/nginx.web.conf'),
      'utf8',
    );
    const helmConf = readFileSync(
      resolve(process.cwd(), '../../deploy/helm/agent-mesh/templates/configmap-web.yaml'),
      'utf8',
    );

    for (const conf of [dockerConf, helmConf]) {
      expect(conf).toMatch(/location = \/version\.json \{[\s\S]*?no-cache, no-store, must-revalidate/);
    }
  });

  it('keeps strict script-src self on index.html and serves /artifact-sandbox.html with its own preview CSP', () => {
    const dockerConf = readFileSync(
      resolve(process.cwd(), '../../deploy/docker/nginx.web.conf'),
      'utf8',
    );
    const helmConf = readFileSync(
      resolve(process.cwd(), '../../deploy/helm/agent-mesh/templates/configmap-web.yaml'),
      'utf8',
    );
    const helmHelpers = readFileSync(
      resolve(process.cwd(), '../../deploy/helm/agent-mesh/templates/_helpers.tpl'),
      'utf8',
    );
    const sandboxHtml = readFileSync(resolve(process.cwd(), 'public/artifact-sandbox.html'), 'utf8');
    const sandboxJs = readFileSync(resolve(process.cwd(), 'public/artifact-sandbox.js'), 'utf8');

    expect(sandboxHtml).toContain('<script src="/artifact-sandbox.js"></script>');
    expect(sandboxJs).toContain('event.source !== window.parent');
    expect(sandboxJs).toContain('__agentmeshBenchInit');

    const dockerIndexMatch = dockerConf.match(/location = \/index\.html \{[\s\S]*?\n\s*\}/);
    expect(dockerIndexMatch?.[0]).toContain("script-src 'self';");
    expect(dockerIndexMatch?.[0]).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(dockerConf).toMatch(/location = \/artifact-sandbox\.js \{[\s\S]*?script-src 'self';/);

    const webCspHelperStart = helmHelpers.indexOf('{{- define "agent-mesh.webCsp" -}}');
    expect(webCspHelperStart).toBeGreaterThan(-1);
    const nextDefine = helmHelpers.indexOf('{{- define ', webCspHelperStart + 1);
    const webCspHelper =
      nextDefine === -1
        ? helmHelpers.slice(webCspHelperStart)
        : helmHelpers.slice(webCspHelperStart, nextDefine);
    expect(webCspHelper).toContain("script-src 'self';");
    expect(webCspHelper).not.toMatch(/script-src[^;]*unsafe-inline/);

    expect(helmConf).toContain('{{- $webCsp := include "agent-mesh.webCsp" . -}}');
    const helmIndexMatch = helmConf.match(/location = \/index\.html \{[\s\S]*?\n\s*\}/);
    expect(helmIndexMatch?.[0]).toContain('add_header Content-Security-Policy "{{ $webCsp }}" always;');
    const helmSandboxJsMatch = helmConf.match(/location = \/artifact-sandbox\.js \{[\s\S]*?\n\s*\}/);
    expect(helmSandboxJsMatch?.[0]).toContain('add_header Content-Security-Policy "{{ $webCsp }}" always;');

    for (const conf of [dockerConf, helmConf]) {
      const sandboxMatch = conf.match(/location = \/artifact-sandbox\.html \{[\s\S]*?\n\s*\}/);
      expect(sandboxMatch?.[0]).toContain("script-src 'self' 'unsafe-inline'");
      expect(sandboxMatch?.[0]).toContain("frame-ancestors 'self'");
      expect(sandboxMatch?.[0]).toContain("base-uri 'none'");
      expect(sandboxMatch?.[0]).toContain("form-action 'none'");
      expect(sandboxMatch?.[0]).toContain('no-cache, no-store, must-revalidate');
    }
  });
});

describe('InstallNpxSkillModal Harvest Skills button state', () => {
  it('shows Harvest Skills only while terminalStatus is running and hides it after exit', () => {
    const runningHtml = renderToStaticMarkup(
      <InstallNpxSkillModal
        projects={[]}
        npxSkillInstallAvailable={true}
        onClose={vi.fn()}
        onInstalled={vi.fn()}
        initialState={{
          step: 'terminal',
          terminalStatus: 'running',
          command: 'npx modern-web-guidance@latest install',
        }}
      />,
    );
    expect(runningHtml).toContain('Harvest Skills');

    const exitedHtml = renderToStaticMarkup(
      <InstallNpxSkillModal
        projects={[]}
        npxSkillInstallAvailable={true}
        onClose={vi.fn()}
        onInstalled={vi.fn()}
        initialState={{
          step: 'terminal',
          terminalStatus: 'exited',
          terminalExitCode: 0,
          command: 'npx modern-web-guidance@latest install',
        }}
      />,
    );
    expect(exitedHtml).not.toContain('Harvest Skills');
    expect(exitedHtml).toContain('Exited (0)');
  });

  it('renders TerminalKeyBar in interactive terminal step with all essential keys', () => {
    const html = renderToStaticMarkup(
      <InstallNpxSkillModal
        projects={[]}
        npxSkillInstallAvailable={true}
        onClose={vi.fn()}
        onInstalled={vi.fn()}
        initialState={{
          step: 'terminal',
          terminalStatus: 'running',
          command: 'npx modern-web-guidance@latest install',
        }}
      />,
    );

    // Verify TerminalKeyBar renders with primary keys
    expect(html).toContain('Keys:');
    expect(html).toContain('Arrow Up');
    expect(html).toContain('Arrow Down');
    expect(html).toContain('Arrow Left');
    expect(html).toContain('Arrow Right');
    expect(html).toContain('Esc');
    expect(html).toContain('Tab');
    expect(html).toContain('Shift+Tab');
    expect(html).toContain('Space');
    expect(html).toContain('Enter');
    expect(html).toContain('Ctrl');
    expect(html).toContain('Ctrl+C');
    expect(html).toContain('More');

    // Verify the terminal container is present
    expect(html).toContain('modern-web-guidance');
    expect(html).toContain('Running');
  });
});

describe('MCP servers UI', () => {
  const mcpProject: ProjectDto = {
    id: 'proj-mcp',
    slug: 'mcp-app',
    name: 'MCP App',
    description: '',
    icon: 'folder',
    color: '#6366f1',
    instructions: '',
    links: [],
    defaultRoutingPreset: null,
    homelabNamespaces: [],
    requiredLabels: [],
    preferredRunner: null,
    useWorktrees: true,
    pinned: false,
    archivedAt: null,
    repoIds: [],
    securityScanEnabled: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };

  const globalServer: McpServerDto = {
    id: 'srv-global',
    scope: 'global',
    projectId: null,
    name: 'github-mcp',
    description: 'GitHub tools',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-github'],
    url: null,
    enabled: true,
    allowInPlanMode: false,
    approvalMode: 'off',
    toolPolicies: [],
    allowDelegation: false,
    delegatedAllowedTools: [],
    delegatedToolPrefix: null,
    env: [
      {
        id: 'env-1',
        kind: 'env',
        key: 'GITHUB_TOKEN',
        value: null,
        hasValue: true,
        isSecret: true,
      },
    ],
    headers: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };

  const projectServer: McpServerDto = {
    ...globalServer,
    id: 'srv-project',
    scope: 'project',
    projectId: 'proj-mcp',
    name: 'github-mcp',
    description: 'Project override',
    transport: 'http',
    command: null,
    args: [],
    url: 'https://mcp.example.com/mcp',
    env: [],
    headers: [
      {
        id: 'hdr-1',
        kind: 'header',
        key: 'Authorization',
        value: null,
        hasValue: true,
        isSecret: true,
      },
    ],
  };

  it('computes override badges and summaries for project-scoped lists', () => {
    const overridden = computeOverriddenGlobalNames(
      [globalServer, projectServer],
      'proj-mcp',
    );
    expect(overridden.has('github-mcp')).toBe(true);
    expect(computeOverriddenGlobalNames([globalServer], null).size).toBe(0);
    expect(computeOverriddenGlobalNames([globalServer], 'other').size).toBe(0);

    expect(serverSummary(globalServer)).toBe('npx -y @modelcontextprotocol/server-github');
    expect(serverSummary(projectServer)).toBe('https://mcp.example.com/mcp');
  });

  it('renders the McpServersView shell in global and project scope', () => {
    const globalHtml = renderToStaticMarkup(<McpServersView projects={[mcpProject]} />);
    expect(globalHtml).toContain('MCP Servers');
    expect(globalHtml).toContain('New Server');
    expect(globalHtml).toContain('Global MCP servers available to every project');

    const projectHtml = renderToStaticMarkup(
      <McpServersView projects={[mcpProject]} projectId="proj-mcp" embedded />,
    );
    expect(projectHtml).toContain('Project servers plus inherited global servers');
    expect(projectHtml).toContain('New Server');
  });

  it('renders the MCP server modal create form with transport fields', () => {
    const createHtml = renderToStaticMarkup(
      <McpServerModal projects={[mcpProject]} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    expect(createHtml).toContain('New MCP Server');
    expect(createHtml).toContain('Name *');
    expect(createHtml).toContain('Local command (stdio)');
    expect(createHtml).toContain('Remote URL (streamable HTTP)');
    expect(createHtml).toContain('Command *');
    expect(createHtml).toContain('Environment Variables');
    expect(createHtml).toContain('Enabled');
    expect(createHtml).toContain('Allow in Plan Mode');
    expect(createHtml).toContain('playwright');
    expect(createHtml).toContain('Create Server');

    const remoteHtml = renderToStaticMarkup(
      <McpServerModal
        projects={[mcpProject]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        editing={{
          ...projectServer,
          name: '',
          command: null,
          url: '',
          env: [],
          headers: [],
          scope: 'global',
          projectId: null,
        }}
      />,
    );
    // Editing a remote server shows URL + headers editors, not command/env.
    expect(remoteHtml).toContain('Edit MCP Server');
    expect(remoteHtml).toContain('URL *');
    expect(remoteHtml).toContain('HTTP Headers');
    expect(remoteHtml).not.toContain('Command *');
    expect(remoteHtml).not.toContain('Environment Variables');
  });

  it('masks stored secret entries when editing', () => {
    const editHtml = renderToStaticMarkup(
      <McpServerModal
        projects={[mcpProject]}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        editing={globalServer}
      />,
    );
    expect(editHtml).toContain('Edit MCP Server');
    expect(editHtml).toContain('github-mcp');
    expect(editHtml).toContain('GITHUB_TOKEN');
    expect(editHtml).toContain('stored');
    // The secret value itself is never present in the DOM.
    expect(editHtml).not.toContain('super-secret');
  });

  it('renders the Skills & MCP workspace with all three tabs', () => {
    const html = renderToStaticMarkup(
      <SkillsAndMcpView
        projects={[mcpProject]}
        initialData={{
          runnerOnline: false,
          runnerError: null,
          skills: [
            {
              id: 'agentmesh:grill-me',
              name: 'grill-me',
              description: 'Plan mode interview',
              source: 'agentmesh',
              sourceLabel: 'AgentMesh',
              scope: 'builtin',
              filePath: null,
              slashCommand: '/grill-me',
              content: '# Plan Mode',
            },
          ],
        }}
      />,
    );
    expect(html).toContain('Skills');
    expect(html).toContain('MCP Servers');
    expect(html).toContain('MCP Keys');
    expect(html).toContain('grill-me');
    // Skills tab is active by default; the MCP list is one click away.
    expect(html).toContain('Skills &amp; Workflows');
  });

  it('renders the McpKeysPanel with endpoint guidance and New Key action', () => {
    const html = renderToStaticMarkup(<McpKeysPanel projects={[mcpProject]} />);
    expect(html).toContain('MCP Keys');
    expect(html).toContain('/mcp');
    expect(html).toContain('amm_...');
    expect(html).toContain('New Key');
  });

  it('renders the McpOAuthClientsPanel with heading and New OAuth Client action', () => {
    const html = renderToStaticMarkup(<McpOAuthClientsPanel projects={[mcpProject]} />);
    expect(html).toContain('OAuth Clients (Authentik)');
    expect(html).toContain('New OAuth Client');
    expect(html).toContain('Refresh');
  });

  it('renders DelegatedMcpAccessFields with scope badges for global and project servers', () => {
    const delegatableGlobal: McpServerDto = {
      ...globalServer,
      transport: 'http',
      command: null,
      args: [],
      url: 'https://mcp.example.com/mcp',
      allowDelegation: true,
      delegatedAllowedTools: [
        { name: 'list_hosts', access: 'read' },
        { name: 'reboot_host', access: 'write' },
      ],
    };
    const delegatableProject: McpServerDto = {
      ...delegatableGlobal,
      id: 'srv-deleg-project',
      scope: 'project',
      projectId: mcpProject.id,
      name: 'homelab-project',
    };
    const html = renderToStaticMarkup(
      <DelegatedMcpAccessFields
        servers={[delegatableGlobal, delegatableProject, globalServer]}
        selectedServerIds={new Set([delegatableGlobal.id])}
        toolAllowlist={{ [delegatableGlobal.id]: ['list_hosts'] }}
        onToggleServer={() => {}}
        onToggleRestrictTools={() => {}}
        onToggleTool={() => {}}
      />,
    );
    // Both scopes are visible and labeled so project-scoped delegated servers
    // are not invisible in key/OAuth grant UIs.
    expect(html).toContain('github-mcp');
    expect(html).toContain('homelab-project');
    expect(html).toContain('>global<');
    expect(html).toContain('>project<');
    // Non-delegatable servers stay filtered out (one "(N tools)" label each).
    expect((html.match(/\d+ tools?\)/g) ?? []).length).toBe(2);

    expect(
      normalizeDelegatedToolAllowlistForSubmit(new Set([delegatableGlobal.id]), {
        [delegatableGlobal.id]: ['list_hosts'],
        'srv-unselected': ['x'],
      }),
    ).toEqual({ [delegatableGlobal.id]: ['list_hosts'] });
  });

  it('renders McpScopeFields with presets, scope codes when enabled, and project allowlist', () => {
    const html = renderToStaticMarkup(
      <McpScopeFields
        preset="read_only"
        selectedScopes={new Set(['memories:read', 'skills:read'])}
        selectedProjectIds={new Set([mcpProject.id])}
        projects={[mcpProject]}
        showScopeCodes
        onApplyPreset={() => {}}
        onToggleScope={() => {}}
        onToggleProject={() => {}}
        idPrefix="test-scope"
      />,
    );
    expect(html).toContain('Read-only');
    expect(html).toContain('Standard Agent');
    expect(html).toContain('memories:read');
    expect(html).toContain('Read memories');
    expect(html).toContain(mcpProject.name);
  });

  it('builds MCP key update payloads while preserving expiresAt when unchanged', () => {
    const kept = buildMcpKeyUpdatePayload({
      name: '  Renamed Key  ',
      scopes: ['memories:read', 'sessions:plan'],
      projectIds: [],
      expirationMode: 'keep',
    });
    expect(kept).toEqual({
      name: 'Renamed Key',
      scopes: ['memories:read', 'sessions:plan'],
      allowedProjectIds: null,
    });
    expect('expiresAt' in kept).toBe(false);

    const cleared = buildMcpKeyUpdatePayload({
      name: 'Never Key',
      scopes: ['memories:read'],
      projectIds: ['proj-1'],
      expirationMode: 'never',
    });
    expect(cleared.expiresAt).toBeNull();
    expect(cleared.allowedProjectIds).toEqual(['proj-1']);

    const fixedNow = Date.UTC(2026, 11, 25, 12, 0, 0);
    const extended = buildMcpKeyUpdatePayload({
      name: '7d Key',
      scopes: ['memories:read'],
      projectIds: [],
      expirationMode: '7',
      nowMs: fixedNow,
    });
    expect(extended.expiresAt).toBe(new Date(fixedNow + 7 * 24 * 60 * 60 * 1000).toISOString());
  });

  it('merges existing Authentik groups and builds OAuth client update payloads', () => {
    const merged = mergeAuthentikGroupNames(
      [
        { pk: '1', name: 'admins' },
        { pk: '2', name: 'developers' },
      ],
      ['developers', 'legacy-mcp-users'],
    );
    expect(merged).toEqual(['admins', 'developers', 'legacy-mcp-users']);

    const payload = buildMcpOAuthClientUpdatePayload({
      name: '  Gemini Web  ',
      redirectUrisText: 'https://a.example/cb\nhttps://b.example/cb, https://c.example/cb',
      scopes: ['memories:read', 'projects:read'],
      projectIds: [],
      groups: ['legacy-mcp-users'],
    });
    expect(payload).toEqual({
      name: 'Gemini Web',
      redirectUris: ['https://a.example/cb', 'https://b.example/cb', 'https://c.example/cb'],
      scopes: ['memories:read', 'projects:read'],
      allowedProjectIds: null,
      allowedGroups: ['legacy-mcp-users'],
    });
  });
});

describe('McpApprovalCard (SSR render)', () => {
  const pendingApproval = {
    requestId: 'req-1',
    turnId: 't1',
    serverId: 'srv-1',
    serverName: 'github-mcp',
    toolName: 'create_issue',
    argsHash: 'a'.repeat(64),
    redactedArgs: { title: 'Hello', api_key: '***redacted***' },
    status: 'pending' as const,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
    timestamp: '2026-12-30T00:00:00.000Z',
  };

  it('renders the pending card with all four decision actions', () => {
    const html = renderToStaticMarkup(
      createElement(McpApprovalCard, { approval: pendingApproval, onDecide: () => {} }),
    );
    expect(html).toContain('MCP approval required');
    expect(html).toContain('github-mcp');
    expect(html).toContain('create_issue');
    expect(html).toContain('Approve once');
    expect(html).toContain('Approve for this session');
    expect(html).toContain('Always approve');
    expect(html).toContain('Deny');
    // Secret-redacted args are shown, never raw values.
    expect(html).toContain('***redacted***');
  });

  it('renders a resolved card without action buttons', () => {
    const html = renderToStaticMarkup(
      createElement(McpApprovalCard, {
        approval: { ...pendingApproval, status: 'approved' as const, decision: 'approve_once' as const },
      }),
    );
    expect(html).toContain('Approved');
    expect(html).not.toContain('Approve once');
    expect(html).not.toContain('Send denial');
  });
});

describe('McpApprovalsPanel ApprovalRow (SSR render)', () => {
  const pendingDto = {
    id: 'req-1',
    sessionId: 'sess-1',
    turnId: 't1',
    serverId: 'srv-1',
    serverName: 'github-mcp',
    toolName: 'create_issue',
    argsHash: 'a'.repeat(64),
    redactedArgs: { title: 'Hello' },
    status: 'pending' as const,
    decision: null,
    reason: null,
    outcome: null,
    createdAt: '2026-12-30T00:00:00.000Z',
    decidedAt: null,
    expiresAt: '2026-12-30T00:10:00.000Z',
  };

  it('renders all four decision actions plus a denial-reason input for pending rows', () => {
    const html = renderToStaticMarkup(
      createElement(ApprovalRow, { approval: pendingDto, busy: false, onDecide: async () => {} }),
    );
    expect(html).toContain('create_issue');
    expect(html).toContain('Pending');
    expect(html).toContain('Approve');
    expect(html).toContain('Session');
    expect(html).toContain('Always');
    expect(html).toContain('Deny');
    expect(html).toContain('Denial reason (optional)');
  });

  it('renders resolved rows without decision controls', () => {
    const html = renderToStaticMarkup(
      createElement(ApprovalRow, {
        approval: { ...pendingDto, status: 'denied' as const, reason: 'too risky' },
        busy: false,
        onDecide: async () => {},
      }),
    );
    expect(html).toContain('Denied');
    expect(html).toContain('too risky');
    expect(html).not.toContain('Denial reason (optional)');
    expect(html).not.toContain('>Approve<');
  });
});

describe('McpServerModal tool-policy rows (SSR render)', () => {
  const gatedServer: McpServerDto = {
    id: 'srv-gated',
    scope: 'global',
    projectId: null,
    name: 'gated-mcp',
    description: '',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'gated'],
    url: null,
    enabled: true,
    allowInPlanMode: false,
    approvalMode: 'gate_writes',
    toolPolicies: [
      { name: 'read_file', policy: 'read' },
      { name: 'danger_tool', policy: 'deny' },
    ],
    allowDelegation: false,
    delegatedAllowedTools: [],
    delegatedToolPrefix: null,
    env: [],
    headers: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };

  it('renders one input row per stored tool policy with stable values', () => {
    const html = renderToStaticMarkup(
      createElement(McpServerModal, {
        projects: [],
        onClose: () => {},
        onSaved: () => {},
        editing: gatedServer,
      }),
    );
    expect(html).toContain('Tool policies');
    // Each stored policy renders a name input carrying its value, so rows are
    // data-driven (keyed by a stable rowId, not by the mutable name).
    expect(html).toContain('value="read_file"');
    expect(html).toContain('value="danger_tool"');
    expect(html).toContain('Policy for read_file');
    expect(html).toContain('Policy for danger_tool');
  });
});
