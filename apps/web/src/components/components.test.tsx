import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  ProviderStatusItem,
  RepoDto,
  RoutingPolicyDto,
  SessionDto,
  ShipStatusResponse,
} from '../api/types';
import { createInitialStreamState } from '../hooks/streamReducer';
import { ChatView } from './ChatView';
import { Composer } from './Composer';
import { RoutingConsole } from './RoutingConsole';
import { SideDrawer } from './SideDrawer';
import { TopBar } from './TopBar';

const sampleRepo: RepoDto = {
  id: 'repo-1',
  slug: 'agent-mesh',
  name: 'agent-mesh',
  cloneUrl: 'https://github.com/ckingdon/agent-mesh.git',
  defaultBranch: 'main',
  hasGithubPat: true,
  defaultRoutingPreset: null,
  homelabNamespaces: ['agentmesh'],
  releaseConfig: {},
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

const sampleSession: SessionDto = {
  id: 'sess-1',
  repoId: 'repo-1',
  parentSessionId: null,
  title: 'Build v3 Chat PWA',
  mode: 'grill_me',
  phase: 'grill_me',
  status: 'running',
  routingOverride: null,
  activeProviderId: 'copilot',
  nativeSessionMap: {},
  branchName: 'agentmesh/v3-pwa',
  worktreePath: '/worktrees/agent-mesh/sess-1',
  homelabContextEnabled: true,
  shipPolicy: { mode: 'auto_merge' },
  queuedPrompts: [],
  consecutiveFailures: 0,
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
    heavy: ['antigravity', 'copilot'],
    workhorse: ['copilot', 'spence-qwen'],
    'local-fast': ['spence-qwen'],
    budget: ['openrouter-deepseek'],
  },
  phaseMap: {
    chat: 'local-fast',
    grill_me: 'heavy',
    triage: 'heavy',
    implement: 'workhorse',
    ci_fix: 'local-fast',
    ship: 'local-fast',
    qa: 'local-fast',
  },
  escalationConfig: {
    enabled: true,
    consecutiveFailureThreshold: 2,
    escalateToTier: 'heavy',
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
        onOpenBatchDispatch={vi.fn()}
      />,
    );

    expect(html).toContain('Auto-switched spence-qwen → openrouter-deepseek (503)');
    expect(html).toContain('edit_file');
    expect(html).toContain('<strong>PWA</strong>');
  });

  it('renders Composer with mode chips, Homelab K8s toggle, Stop and Queue / Steer when running', () => {
    const html = renderToStaticMarkup(
      <Composer
        session={sampleSession}
        providerStatuses={[sampleProviderStatus]}
        isRunning={true}
        onSend={vi.fn(async () => {})}
        onChangeMode={vi.fn(async () => {})}
        onChangeRouting={vi.fn(async () => {})}
        onToggleHomelab={vi.fn(async () => {})}
        onCancel={vi.fn(async () => {})}
      />,
    );

    expect(html).toContain('/grill-me');
    expect(html).toContain('Autopilot');
    expect(html).toContain('Homelab K8s (RO)');
    expect(html).toContain('Queue / Steer');
    expect(html).toContain('Stop');
  });

  it('renders SideDrawer Ship stepper and Spec Execute in Autopilot card', () => {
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

    expect(specHtml).toContain('Execute in Autopilot');
    expect(specHtml).toContain('Start Autopilot Execution');
  });

  it('renders RoutingConsole with provider schedule window and Reset Health', () => {
    const html = renderToStaticMarkup(
      <RoutingConsole
        providerStatuses={[sampleProviderStatus]}
        policy={samplePolicy}
        workHoursOverride="auto"
        onChangeWorkHours={vi.fn(async () => {})}
        onRefreshAll={vi.fn(async () => {})}
      />,
    );

    expect(html).toContain('GitHub Copilot');
    expect(html).toContain('Mon–Fri 08:00–17:00 America/Toronto');
    expect(html).toContain('Reset Health');
    expect(html).toContain('Routing Policy &amp; Failover Order');
  });
});
