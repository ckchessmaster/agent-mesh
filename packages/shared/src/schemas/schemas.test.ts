import { describe, expect, it } from 'vitest';
import {
  appendActivityThought,
  AnalyticsRangeSchema,
  ArtifactKindSchema,
  AuthVaultBundleMetadataSchema,
  AuthVaultBundlePayloadSchema,
  BenchmarkPresetSchema,
  CliCompanionSchema,
  CompanionProbeSpecSchema,
  FleetHarnessSyncResponseSchema,
  InstallCompanionInputSchema,
  InstallCompanionRunnerResultSchema,
  RunnerHarnessSyncStatusSchema,
  ServerInstallCompanionMessageSchema,
  ServerSyncRunnerStateMessageSchema,
  ServerUpdateRunnerConfigMessageSchema,
  SetRunnerConcurrencyInputSchema,
  SetRunnerConcurrencyResponseSchema,
  TriggerHarnessSyncInputSchema,
  TriggerHarnessSyncResponseSchema,
  formatAuthVaultBundleKey,
  BUILTIN_BENCHMARK_PRESETS,
  extractRenderableArtifact,
  MAX_BENCHMARK_ARTIFACT_BYTES,
  RunnerBenchmarkCaptureResultMessageSchema,
  ServerBenchmarkCaptureMessageSchema,
  DEFAULT_LOCAL_RUNNER_PRIORITY,
  DEFAULT_POOLED_RUNNER_PRIORITY,
  BUILTIN_AGENTMESH_SKILLS,
  buildPlanModePrompt,
  CliHarnessAuthStatusSchema,
  CompanionAuthStatusSchema,
  compareSemver,
  CreateCustomSkillSchema,
  CreateProjectInputSchema,
  UpdateProjectInputSchema,
  EphemeralDbEnvVarSchema,
  isAllowedEphemeralDbEnvVar,
  CreateProviderAccountInputSchema,
  CreateRepoInputSchema,
  CreateRunnerTokenInputSchema,
  CreateRunnerTokenResponseSchema,
  CreateMemoryInputSchema,
  CreateMcpKeyInputSchema,
  UpdateMcpKeyInputSchema,
  MCP_KEY_PREFIX,
  MCP_KEY_SCOPES,
  MCP_KEY_PRESET_SCOPES,
  McpKeyScopeSchema,
  mcpKeyPresetScopes,
  mcpKeyScopesToPreset,
  CreateSessionInputSchema,
  CustomSkillSchema,
  MEMORY_TAGS_MAX_COUNT,
  MEMORY_TAGS_SOFT_CAP,
  MemorySearchQuerySchema,
  CreateMcpServerInputSchema,
  McpServerDtoSchema,
  RESERVED_MCP_SERVER_NAMES,
  RunnerTestMcpServerResultMessageSchema,
  ServerTestMcpServerRequestMessageSchema,
  TestMcpServerResultSchema,
  TurnArtifactContextSchema,
  TurnMcpServerSpecSchema,
  TurnProjectContextSchema,
  UpdateMcpServerInputSchema,
  validateMcpServerName,
  validateMcpServerUrl,
  demotePendingTextToNote,
  DiscoveredModelSchema,
  extractAgentMeshArtifactsFromText,
  finalizeTurnActivity,
  formatProviderModelOverride,
  formatSkillMarkdown,
  getDefaultOpenRouterBaseUrl,
  isAutopilotMode,
  isCustomEndpointBaseUrl,
  MAX_PROVIDER_HTTP_TIMEOUT_MS,
  MIN_PROVIDER_HTTP_TIMEOUT_MS,
  ProviderHttpTimeoutMsSchema,
  isNewerVersion,
  isOpenRouterBaseUrl,
  isOpenRouterProvider,
  MessageActivityItemSchema,
  normalizeMemoryTags,
  normalizeRoutingTier,
  normalizeSessionMode,
  normalizeSlashCommand,
  parseRoutingOverride,
  parseSemver,
  parseSkillFrontmatter,
  ProjectContextSelectionSchema,
  ProjectSchema,
  ProviderHealthReportItemSchema,
  ProviderKindSchema,
  ProviderQuotaSnapshotSchema,
  resolveProviderKind,
  RoutingTierInputSchema,
  RunnerHelloMessageSchema,
  RunnerHeartbeatMessageSchema,
  RunnerInfoSchema,
  RunnerLabelSchema,
  RunnerLastUpdateResultSchema,
  RunnerLatestReleaseResponseSchema,
  RunnerListResponseSchema,
  RunnerReleaseInfoSchema,
  RUNNER_TARGET_POOLED,
  RunnerRoleSchema,
  RunnerTargetSchema,
  formatRunnerTarget,
  normalizeRunnerTarget,
  parseRunnerTarget,
  RunnerStrataStatusSchema,
  RunnerToServerMessageSchema,
  StrataControlInputSchema,
  StrataControlResponseSchema,
  UpdateRunnerStrataConfigInputSchema,
  UpdateRunnerStrataConfigResponseSchema,
  RunnerTokenListResponseSchema,
  RunnerTokenSchema,
  RunnerTurnEventSchema,
  RunnerUpdateStatusSchema,
  ServerClearUpdateResultMessageSchema,
  ServerDispatchTurnMessageSchema,
  ServerToRunnerMessageSchema,
  SessionSchema,
  ShipPipelineDetailsSchema,
  ShipPolicySchema,
  shouldCheckOpenRouterBalance,
  SkillInfoSchema,
  TriggerRunnerUpdateInputSchema,
  TriggerRunnerUpdateResponseSchema,
  UpdateCustomSkillSchema,
  UpdateProjectInputSchema,
  UpdateRunnerTokenInputSchema,
  UpdateRunnerTokenResponseSchema,
  upsertActivityToolCall,
  upsertActivityToolResult,
} from '../index.js';

describe('shared Zod contracts', () => {
  it('validates repo, provider account, and session creation inputs with defaults', () => {
    const repo = CreateRepoInputSchema.parse({
      name: 'agent-mesh',
      remoteUrl: 'https://github.com/org/agent-mesh.git',
      localPath: '/home/dev/agent-mesh',
    });
    expect(repo.defaultBranch).toBe('main');

    const account = CreateProviderAccountInputSchema.parse({
      name: 'Claude Work',
      harness: 'claude',
      tier: 'high',
      model: 'claude-sonnet-4-5',
      scheduleWindows: [
        {
          daysOfWeek: [1, 2, 3, 4, 5],
          startHour: 9,
          endHour: 17,
          timezone: 'America/New_York',
        },
      ],
      quotaConfig: {
        dailyTurnSoftCap: 100,
        cooldownSecondsOn429: 300,
      },
    });
    expect(account.scheduleWindows?.[0]?.startMinute).toBe(0);

    const session = CreateSessionInputSchema.parse({
      repoId: 'repo_1',
    });
    expect(session.mode).toBe('interactive');
    expect(session.phase).toBe('chat');
  });

  it('accepts the 14d analytics range alongside 7d/30d/90d and rejects unknown ranges', () => {
    expect(AnalyticsRangeSchema.parse('14d')).toBe('14d');
    expect(AnalyticsRangeSchema.parse('7d')).toBe('7d');
    expect(AnalyticsRangeSchema.parse('30d')).toBe('30d');
    expect(AnalyticsRangeSchema.parse('90d')).toBe('90d');
    expect(AnalyticsRangeSchema.safeParse('365d').success).toBe(false);
  });

  it('parses discriminated RunnerTurnEvent and WebSocket RPC messages', () => {
    const now = new Date().toISOString();

    const event = RunnerTurnEventSchema.parse({
      type: 'failover_notice',
      sessionId: 'sess_1',
      turnId: 'turn_1',
      timestamp: now,
      fromAccountId: 'acct_1',
      toAccountId: 'acct_2',
      fromHarness: 'claude',
      toHarness: 'codex',
      reason: 'HTTP 429 rate limited',
      httpStatus: 429,
      cooldownSeconds: 300,
      attempt: 1,
    });
    expect(event.type).toBe('failover_notice');

    const runnerMsg = RunnerToServerMessageSchema.parse({
      type: 'turn_event',
      runnerId: 'runner_1',
      event,
    });
    expect(runnerMsg.type).toBe('turn_event');

    const shipMsg = ServerToRunnerMessageSchema.parse({
      type: 'request_ship_action',
      requestId: 'req_1',
      shipRunId: 'ship_1',
      sessionId: 'sess_1',
      worktreePath: '/tmp/wt',
      branchName: 'feat/v3',
      baseBranch: 'main',
      action: 'full_ship',
      policy: ShipPolicySchema.parse({ mode: 'auto_merge' }),
    });
    expect(shipMsg.type).toBe('request_ship_action');
  });

  it('rejects invalid harness and schedule window values', () => {
    expect(() =>
      CreateProviderAccountInputSchema.parse({
        name: 'Bad',
        harness: 'unknown-cli',
        tier: 'high',
        model: 'x',
      }),
    ).toThrow();

    expect(() =>
      CreateProviderAccountInputSchema.parse({
        name: 'Bad Window',
        harness: 'codex',
        tier: 'medium',
        model: 'gpt-5',
        scheduleWindows: [
          { daysOfWeek: [7], startHour: 9, endHour: 17, timezone: 'UTC' },
        ],
      }),
    ).toThrow();

    expect(() =>
      CreateProviderAccountInputSchema.parse({
        name: 'Bad Timezone',
        harness: 'codex',
        tier: 'medium',
        model: 'gpt-5',
        scheduleWindows: [
          { daysOfWeek: [1, 2, 3], startHour: 9, endHour: 17, timezone: 'Not/A_Timezone' },
        ],
      }),
    ).toThrow();
  });

  it('parses CLI auth status, model discovery, baseUrl health reports, and PTY login terminal RPC messages', () => {
    const now = new Date().toISOString();

    const healthReport = ProviderHealthReportItemSchema.parse({
      harness: 'agy',
      baseUrl: 'http://127.0.0.1:8080/v1',
      healthState: 'healthy',
      checkedAt: now,
    });
    expect(healthReport.baseUrl).toBe('http://127.0.0.1:8080/v1');

    const authStatus = CliHarnessAuthStatusSchema.parse({
      harness: 'claude',
      available: true,
      authenticated: true,
      authMethod: 'oauth',
      cliProfile: 'work',
    });
    expect(authStatus.authenticated).toBe(true);

    const model = DiscoveredModelSchema.parse({ id: 'claude-sonnet-4-5' });
    expect(model.source).toBe('cli');
    expect(model.contextWindowTokens).toBeUndefined();

    const modelWithWindow = DiscoveredModelSchema.parse({
      id: 'qwen4-35b-a3b',
      source: 'api',
      contextWindowTokens: 512_000,
    });
    expect(modelWithWindow.contextWindowTokens).toBe(512_000);
    expect(() =>
      DiscoveredModelSchema.parse({ id: 'bad', contextWindowTokens: 0 }),
    ).toThrow();

    const authReq = ServerToRunnerMessageSchema.parse({
      type: 'cli_auth_status_request',
      requestId: 'req_auth_1',
      harnesses: ['claude', 'codex'],
      cliProfile: 'work',
    });
    expect(authReq.type).toBe('cli_auth_status_request');

    const authRes = RunnerToServerMessageSchema.parse({
      type: 'cli_auth_status_result',
      requestId: 'req_auth_1',
      statuses: [authStatus],
    });
    expect(authRes.type).toBe('cli_auth_status_result');
    if (authRes.type === 'cli_auth_status_result') {
      expect(authRes.statuses).toHaveLength(1);
    }

    const discoverReq = ServerToRunnerMessageSchema.parse({
      type: 'discover_models_request',
      requestId: 'req_disc_1',
      harness: 'agy',
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKey: 'sk-test',
    });
    expect(discoverReq.type).toBe('discover_models_request');

    const discoverRes = RunnerToServerMessageSchema.parse({
      type: 'discover_models_result',
      requestId: 'req_disc_1',
      harness: 'agy',
      models: [{ id: 'gpt-5', source: 'api' }],
    });
    expect(discoverRes.type).toBe('discover_models_result');
    if (discoverRes.type === 'discover_models_result') {
      expect(discoverRes.requiresAuth).toBe(false);
      expect(discoverRes.models[0]?.source).toBe('api');
    }

    const loginTerminalOpen = ServerToRunnerMessageSchema.parse({
      type: 'terminal_open',
      requestId: 'req_term_1',
      terminalId: 'term_1',
      sessionId: 'cli-login',
      pty: true,
      cliLoginHarness: 'copilot',
      cliProfile: 'default',
    });
    expect(loginTerminalOpen.type).toBe('terminal_open');
    if (loginTerminalOpen.type === 'terminal_open') {
      expect(loginTerminalOpen.cwd).toBeUndefined();
      expect(loginTerminalOpen.pty).toBe(true);
      expect(loginTerminalOpen.cliLoginHarness).toBe('copilot');
    }

    const companionLoginOpen = ServerToRunnerMessageSchema.parse({
      type: 'terminal_open',
      requestId: 'req_term_2',
      terminalId: 'term_2',
      sessionId: 'cli-login-companion',
      pty: true,
      cliLoginCompanion: true,
    });
    expect(companionLoginOpen.type).toBe('terminal_open');
    if (companionLoginOpen.type === 'terminal_open') {
      expect(companionLoginOpen.cliLoginCompanion).toBe(true);
      expect(companionLoginOpen.cliLoginHarness).toBeUndefined();
    }

    const companionStatus = CompanionAuthStatusSchema.parse({
      configured: true,
      name: 'aip',
      available: true,
      authenticated: null,
      detail: 'Companion login configured',
    });
    const authResWithCompanion = RunnerToServerMessageSchema.parse({
      type: 'cli_auth_status_result',
      requestId: 'req_auth_2',
      statuses: [authStatus],
      companion: companionStatus,
    });
    if (authResWithCompanion.type === 'cli_auth_status_result') {
      expect(authResWithCompanion.companion?.name).toBe('aip');
      expect(authResWithCompanion.companion?.authenticated).toBeNull();
    }

    const wrappedTurn = ServerToRunnerMessageSchema.parse({
      type: 'dispatch_turn',
      requestId: 'req_turn_wrap',
      sessionId: 'sess_1',
      turnId: 'turn_wrap',
      worktreePath: '/workspaces/wt',
      harness: 'codex',
      accountId: 'acct_aip',
      model: 'gpt-5',
      tier: 'medium',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Fix tests',
      commandPrefix: ['aip'],
    });
    if (wrappedTurn.type === 'dispatch_turn') {
      expect(wrappedTurn.commandPrefix).toEqual(['aip']);
    }

    expect(() =>
      ServerToRunnerMessageSchema.parse({
        type: 'dispatch_turn',
        requestId: 'req_turn_bad_wrap',
        sessionId: 'sess_1',
        turnId: 'turn_bad',
        worktreePath: '/workspaces/wt',
        harness: 'codex',
        accountId: 'acct_aip',
        model: 'gpt-5',
        tier: 'workhorse',
        phase: 'implement',
        mode: 'autopilot',
        prompt: 'Fix tests',
        commandPrefix: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'],
      }),
    ).toThrow();
  });

  it('validates Project schemas, nullable repoId sessions, and projectContext dispatch turns', () => {
    const now = new Date().toISOString();
    const createProject = CreateProjectInputSchema.parse({
      name: 'Home Server',
      description: 'K8s and homelab automation',
      repoIds: ['repo_1', 'repo_2'],
    });
    expect(createProject.name).toBe('Home Server');

    const project = ProjectSchema.parse({
      id: 'proj_1',
      slug: 'home-server',
      name: 'Home Server',
      createdAt: now,
      updatedAt: now,
    });
    expect(project.icon).toBe('folder');
    expect(project.color).toBe('#6366f1');
    expect(project.links).toEqual([]);

    const selection = ProjectContextSelectionSchema.parse({});
    expect(selection).toEqual({ fileIds: [], artifactIds: [], envKeys: [] });

    const repoLessInput = CreateSessionInputSchema.parse({
      projectId: 'proj_1',
      repoId: null,
      title: 'Cluster planning',
    });
    expect(repoLessInput.repoId).toBeNull();

    const repoLessSession = SessionSchema.parse({
      id: 'sess_repoless',
      projectId: null,
      repoId: null,
      title: 'Quick chat',
      createdAt: now,
      updatedAt: now,
    });
    expect(repoLessSession.pinned).toBe(false);
    expect(repoLessSession.projectContextSelection).toEqual({
      fileIds: [],
      artifactIds: [],
      envKeys: [],
    });

    const dispatch = ServerToRunnerMessageSchema.parse({
      type: 'dispatch_turn',
      requestId: 'req_proj_1',
      sessionId: 'sess_repoless',
      turnId: 'turn_proj_1',
      repoLocalPath: null,
      repoRemoteUrl: null,
      worktreePath: '/workspaces/scratch/sess_repoless',
      branchName: null,
      baseBranch: null,
      harness: 'claude',
      accountId: 'acct_1',
      model: 'claude-sonnet-4-5',
      tier: 'medium',
      phase: 'chat',
      mode: 'interactive',
      prompt: 'Hello world',
      projectContext: {
        projectId: 'proj_1',
        projectName: 'Home Server',
        instructions: 'Always check k8s namespace before editing manifests.',
        files: [{ filename: 'architecture.md', contentUtf8: '# Arch' }],
      },
    });
    expect(dispatch.type).toBe('dispatch_turn');
    if (dispatch.type === 'dispatch_turn') {
      expect(dispatch.projectContext?.files).toHaveLength(1);
      // skippedFiles defaults to an empty array when the server omits it, so
      // older servers (pre-skippedFiles) keep validating cleanly.
      expect(dispatch.projectContext?.skippedFiles).toEqual([]);
      expect(dispatch.repoLocalPath).toBeNull();
    }

    // Round-trip a projectContext that carries skippedFiles entries.
    const withSkipped = TurnProjectContextSchema.parse({
      projectId: 'proj_1',
      projectName: 'Home Server',
      instructions: null,
      files: [],
      skippedFiles: [
        { filename: 'big-spec.pdf', reason: 'exceeds max staging size (31457280 > 26214400 bytes)' },
        { filename: 'missing.pdf', reason: 'file object not found in storage' },
      ],
    });
    expect(withSkipped.files).toEqual([]);
    expect(withSkipped.skippedFiles).toEqual([
      { filename: 'big-spec.pdf', reason: 'exceeds max staging size (31457280 > 26214400 bytes)' },
      { filename: 'missing.pdf', reason: 'file object not found in storage' },
    ]);
    // Re-serializing preserves the skipped files for the runner.
    expect(TurnProjectContextSchema.parse(JSON.parse(JSON.stringify(withSkipped))).skippedFiles).toHaveLength(2);
  });

  it('validates MessageActivityItem, githubPat RPC fields, mode normalization, and turn activity accumulation', () => {
    const now = new Date().toISOString();

    expect(normalizeSessionMode('interactive')).toBe('grill_me');
    expect(normalizeSessionMode('grill_me')).toBe('grill_me');
    expect(normalizeSessionMode('autopilot')).toBe('autopilot');
    expect(isAutopilotMode('autopilot')).toBe(true);
    expect(isAutopilotMode('interactive')).toBe(false);

    const parsedThought = MessageActivityItemSchema.parse({
      id: 'thought-1',
      kind: 'thought',
      text: 'Inspecting files',
      timestamp: now,
    });
    expect(parsedThought.kind).toBe('thought');

    const shipMsg = ServerToRunnerMessageSchema.parse({
      type: 'request_ship_action',
      requestId: 'req_ship_pat',
      shipRunId: 'ship_1',
      sessionId: 'sess_1',
      worktreePath: '/tmp/wt',
      branchName: 'agentmesh/abc123',
      baseBranch: 'main',
      action: 'push',
      policy: ShipPolicySchema.parse({ mode: 'pr_only' }),
      githubPat: 'ghp_test_token_123',
    });
    expect(shipMsg.type).toBe('request_ship_action');
    if (shipMsg.type === 'request_ship_action') {
      expect(shipMsg.githubPat).toBe('ghp_test_token_123');
    }

    const assistantEvent = RunnerTurnEventSchema.parse({
      type: 'assistant_message',
      sessionId: 'sess_1',
      turnId: 'turn_1',
      timestamp: now,
      messageId: 'msg_1',
      content: 'Final clean answer',
      activity: [parsedThought],
      turnDurationMs: 4200,
      harness: 'copilot',
      accountId: 'acct_1',
      model: 'gpt-5',
    });
    expect(assistantEvent.type).toBe('assistant_message');

    let activity = appendActivityThought([], 'Thinking...', now);
    activity = demotePendingTextToNote(activity, 'Checking the codebase first.', now);
    activity = upsertActivityToolCall(activity, {
      toolCallId: 'tc_1',
      toolName: 'view',
      input: { path: 'README.md' },
      timestamp: now,
    });
    activity = upsertActivityToolResult(activity, {
      toolCallId: 'tc_1',
      toolName: 'view',
      status: 'completed',
      output: '# Readme',
      durationMs: 25,
      timestamp: now,
    });

    const finalized = finalizeTurnActivity(activity, 'All done! Here is the summary.');
    expect(finalized.content).toBe('All done! Here is the summary.');
    expect(finalized.activity).toHaveLength(3);
    expect(finalized.activity[1]).toMatchObject({ kind: 'note', text: 'Checking the codebase first.' });
    expect(finalized.activity[2]).toMatchObject({ kind: 'tool', toolName: 'view', status: 'completed' });

    // Fallback when no trailing text follows final tool call does not duplicate the last note
    const fallbackFinalized = finalizeTurnActivity(activity, '', 'Checking the codebase first.');
    expect(fallbackFinalized.content).toBe('Checking the codebase first.');
    expect(fallbackFinalized.activity.filter((i) => i.kind === 'note')).toHaveLength(0);
  });

  it('validates ProviderQuotaSnapshot and provider_quota_request/result RPC messages', () => {
    const now = new Date().toISOString();

    const snapshot = ProviderQuotaSnapshotSchema.parse({
      providerId: 'copilot-pro',
      source: 'copilot',
      supported: true,
      plan: 'individual',
      windows: [
        {
          id: 'premium_interactions',
          label: 'Premium requests',
          remainingPct: 74,
          used: 78,
          remaining: 222,
          limit: 300,
          unit: 'requests',
          resetsAt: now,
        },
      ],
      checkedAt: now,
    });
    expect(snapshot.windows[0]?.unlimited).toBe(false);

    const req = ServerToRunnerMessageSchema.parse({
      type: 'provider_quota_request',
      requestId: 'req_quota_1',
      targets: [
        {
          providerId: 'agy-1',
          harness: 'agy',
          modelId: 'gemini-3-pro',
        },
        {
          providerId: 'copilot-pro',
          harness: 'copilot',
          cliProfile: 'personal',
        },
      ],
    });
    expect(req.type).toBe('provider_quota_request');

    const res = RunnerToServerMessageSchema.parse({
      type: 'provider_quota_result',
      requestId: 'req_quota_1',
      snapshots: [snapshot],
    });
    expect(res.type).toBe('provider_quota_result');
    if (res.type === 'provider_quota_result') {
      expect(res.snapshots).toHaveLength(1);
      expect(res.snapshots[0]?.source).toBe('copilot');
    }
  });

  it('validates SkillInfo, list_skills RPC messages, Plan mode prompt, and artifact tag extraction', () => {
    for (const skill of BUILTIN_AGENTMESH_SKILLS) {
      expect(SkillInfoSchema.parse(skill).name).toBe(skill.name);
    }

    const req = ServerToRunnerMessageSchema.parse({
      type: 'list_skills_request',
      requestId: 'req_skills_1',
    });
    expect(req.type).toBe('list_skills_request');

    const res = RunnerToServerMessageSchema.parse({
      type: 'list_skills_result',
      requestId: 'req_skills_1',
      skills: BUILTIN_AGENTMESH_SKILLS,
    });
    expect(res.type).toBe('list_skills_result');

    const wrapped = buildPlanModePrompt('Show remaining quota');
    expect(wrapped).toContain('AgentMesh Plan Mode (grill-me)');
    expect(wrapped).toContain('Do NOT call ask_user');
    expect(wrapped).toContain('Do NOT write or edit repository worktree files');
    expect(wrapped).toContain('.system_generated/logs/plan.md');
    expect(wrapped).toContain('UI acceptance checklist');
    expect(wrapped).toContain('Never end a turn silently after a denied tool call');
    expect(wrapped).toContain('Show remaining quota');

    const extracted = extractAgentMeshArtifactsFromText(
      'Here is the agreed plan.\n\n<agentmesh_artifact name="plan.md">\n# Plan\n- Step 1\n</agentmesh_artifact>',
    );
    expect(extracted.cleanedText).toBe('Here is the agreed plan.');
    expect(extracted.artifacts).toEqual([
      { name: 'plan.md', kind: 'plan', content: '# Plan\n- Step 1' },
    ]);

    const onlyTag = extractAgentMeshArtifactsFromText(
      '<agentmesh_artifact name="spec.md">\n# Spec\nDetails\n</agentmesh_artifact>',
    );
    expect(onlyTag.artifacts).toHaveLength(1);
    expect(onlyTag.cleanedText).toContain('Saved **spec.md** to the Spec tab.');
    expect(onlyTag.cleanedText).toContain('# Spec');
  });

  it('parses sync_provider_probes RPC message and classifies custom endpoint baseUrls', () => {
    const syncProbes = ServerToRunnerMessageSchema.parse({
      type: 'sync_provider_probes',
      targets: [
        {
          accountId: 'spence-codex',
          name: 'Spence Qwen',
          harness: 'codex',
          baseUrl: 'http://spence.tail123.ts.net:8080/v1',
        },
      ],
    });
    expect(syncProbes.type).toBe('sync_provider_probes');
    if (syncProbes.type === 'sync_provider_probes') {
      expect(syncProbes.targets).toHaveLength(1);
      expect(syncProbes.targets[0]?.accountId).toBe('spence-codex');
    }

    expect(isCustomEndpointBaseUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isCustomEndpointBaseUrl('http://spence.tail123.ts.net:8080/v1')).toBe(true);
    expect(isCustomEndpointBaseUrl('https://my-proxy.local/v1')).toBe(true);

    expect(isCustomEndpointBaseUrl(null)).toBe(false);
    expect(isCustomEndpointBaseUrl('')).toBe(false);
    expect(isCustomEndpointBaseUrl('not-a-url')).toBe(false);
    expect(isCustomEndpointBaseUrl('https://openrouter.ai/api/v1')).toBe(false);
    expect(isCustomEndpointBaseUrl('https://api.openai.com/v1')).toBe(false);
    expect(isCustomEndpointBaseUrl('https://api.anthropic.com')).toBe(false);
    expect(isCustomEndpointBaseUrl('https://api.githubcopilot.com')).toBe(false);
    expect(isCustomEndpointBaseUrl('https://generativelanguage.googleapis.com/v1beta')).toBe(false);

    const cmdProbes = ServerToRunnerMessageSchema.parse({
      type: 'sync_provider_probes',
      targets: [
        {
          accountId: 'spence-ai',
          name: 'Spence AI',
          harness: 'codex',
          baseUrl: null,
          healthCheckCommand: ['aip', 'status'],
        },
      ],
    });
    expect(cmdProbes.type).toBe('sync_provider_probes');

    const syncCompanions = ServerToRunnerMessageSchema.parse({
      type: 'sync_companions',
      companions: [
        {
          id: 'comp-aip',
          name: 'aip',
          binary: 'aip',
          authCheckCommand: ['aip', 'status'],
          modelsCommand: ['aip', 'models'],
          healthCheckCommand: ['aip', 'status'],
          stateDirs: ['.aip'],
        },
      ],
    });
    expect(syncCompanions.type).toBe('sync_companions');

    const discoverCompanion = ServerToRunnerMessageSchema.parse({
      type: 'discover_models_request',
      requestId: 'req_disc_comp',
      harness: 'codex',
      companionLinked: true,
      companionName: 'aip',
      modelsCommand: ['aip', 'models'],
    });
    expect(discoverCompanion.type).toBe('discover_models_request');
  });

  it('normalizes legacy and canonical routing tiers and parses provider::model overrides', () => {
    expect(normalizeRoutingTier('high')).toBe('high');
    expect(normalizeRoutingTier('heavy')).toBe('high');
    expect(normalizeRoutingTier('MEDIUM')).toBe('medium');
    expect(normalizeRoutingTier('workhorse')).toBe('medium');
    expect(normalizeRoutingTier('low')).toBe('low');
    expect(normalizeRoutingTier('local-fast')).toBe('low');
    expect(normalizeRoutingTier('budget')).toBe('low');
    expect(normalizeRoutingTier('unknown')).toBeNull();
    expect(normalizeRoutingTier(null)).toBeNull();

    expect(RoutingTierInputSchema.parse('heavy')).toBe('high');
    expect(RoutingTierInputSchema.parse('workhorse')).toBe('medium');
    expect(RoutingTierInputSchema.parse('local-fast')).toBe('low');
    expect(() => RoutingTierInputSchema.parse('invalid-tier')).toThrow();

    expect(formatProviderModelOverride('prov-1', 'qwen2.5-coder:32b')).toBe(
      'prov-1::qwen2.5-coder:32b',
    );
    expect(formatProviderModelOverride('prov-1', '')).toBe('prov-1');
    expect(formatProviderModelOverride('prov-1', null)).toBe('prov-1');

    expect(parseRoutingOverride(null)).toEqual({ kind: 'auto' });
    expect(parseRoutingOverride('')).toEqual({ kind: 'auto' });
    expect(parseRoutingOverride('high')).toEqual({ kind: 'tier', tier: 'high' });
    expect(parseRoutingOverride('workhorse')).toEqual({ kind: 'tier', tier: 'medium' });
    expect(parseRoutingOverride('prov-1')).toEqual({
      kind: 'target',
      providerId: 'prov-1',
      modelId: null,
    });
    expect(parseRoutingOverride('prov-1::qwen2.5-coder:32b')).toEqual({
      kind: 'target',
      providerId: 'prov-1',
      modelId: 'qwen2.5-coder:32b',
    });
    expect(parseRoutingOverride('prov-1::openrouter/anthropic/claude-opus-4:thinking')).toEqual({
      kind: 'target',
      providerId: 'prov-1',
      modelId: 'openrouter/anthropic/claude-opus-4:thinking',
    });
  });

  it('resolves first-class ProviderKind and OpenRouter helpers without magic IDs', () => {
    expect(ProviderKindSchema.options).toEqual(['cli', 'openrouter', 'custom', 'strata']);
    expect(getDefaultOpenRouterBaseUrl('claude')).toBe('https://openrouter.ai/api');
    expect(getDefaultOpenRouterBaseUrl('codex')).toBe('https://openrouter.ai/api/v1');

    expect(isOpenRouterBaseUrl('https://openrouter.ai/api/v1')).toBe(true);
    expect(isOpenRouterBaseUrl('https://api.openrouter.ai/v1')).toBe(true);
    expect(isOpenRouterBaseUrl('http://spence:11434/v1')).toBe(false);

    expect(resolveProviderKind({ kind: 'openrouter' })).toBe('openrouter');
    expect(resolveProviderKind({ kind: 'cli', baseUrl: 'https://openrouter.ai/api/v1' })).toBe('cli');
    expect(resolveProviderKind({ baseUrl: 'https://openrouter.ai/api' })).toBe('openrouter');
    expect(resolveProviderKind({ baseUrl: 'http://spence:11434/v1' })).toBe('custom');
    expect(resolveProviderKind({})).toBe('cli');

    expect(isOpenRouterProvider({ kind: 'openrouter', baseUrl: null })).toBe(true);
    expect(shouldCheckOpenRouterBalance({ kind: 'openrouter', baseUrl: null })).toBe(true);
    expect(
      shouldCheckOpenRouterBalance({
        kind: 'openrouter',
        quotaConfigJson: { openRouterKeyCheck: false },
      }),
    ).toBe(false);
  });

  it('validates local runner role, labels, heartbeat diskFreeMb, dispatch flags, project runner fields, and runner REST schemas', () => {
    const now = new Date().toISOString();

    expect(RunnerRoleSchema.options).toEqual(['pooled', 'local']);

    const defaultHello = RunnerHelloMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'runner-1',
      hostname: 'homelab-node',
      platform: 'linux',
      version: '3.6.3',
      capabilities: [],
      timestamp: now,
    });
    expect(defaultHello.role).toBe('pooled');
    expect(defaultHello.labels).toEqual([]);

    const localHello = RunnerToServerMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'win-godot-1',
      hostname: 'DESKTOP-GAMEDEV',
      platform: 'win32',
      version: '3.6.3',
      role: 'local',
      labels: ['godot', 'windows', 'gpu:rtx4080'],
      capabilities: [{ harness: 'claude', available: true, version: '1.0.0' }],
      timestamp: now,
    });
    expect(localHello.type).toBe('runner_hello');
    if (localHello.type === 'runner_hello') {
      expect(localHello.role).toBe('local');
      expect(localHello.labels).toEqual(['godot', 'windows', 'gpu:rtx4080']);
    }

    expect(() => RunnerLabelSchema.parse('bad label with spaces')).toThrow();
    expect(() => RunnerLabelSchema.parse('../escape')).toThrow();

    const heartbeat = RunnerHeartbeatMessageSchema.parse({
      type: 'runner_heartbeat',
      runnerId: 'win-godot-1',
      activeTurnIds: [],
      diskFreeMb: 42_000,
      timestamp: now,
    });
    expect(heartbeat.diskFreeMb).toBe(42_000);

    const dispatch = ServerDispatchTurnMessageSchema.parse({
      type: 'dispatch_turn',
      requestId: 'req_1',
      sessionId: 'sess_1',
      turnId: 'turn_1',
      worktreePath: '/workspaces/sessions/sess_1',
      harness: 'claude',
      accountId: 'acct_1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Build Godot scene',
      requiredLabels: ['godot', 'windows'],
      useWorktrees: false,
    });
    expect(dispatch.requiredLabels).toEqual(['godot', 'windows']);
    expect(dispatch.useWorktrees).toBe(false);

    const project = ProjectSchema.parse({
      id: 'proj_1',
      slug: 'godot-rpg',
      name: 'Godot RPG',
      createdAt: now,
      updatedAt: now,
    });
    expect(project.requiredLabels).toEqual([]);
    expect(project.useWorktrees).toBe(true);

    const createProj = CreateProjectInputSchema.parse({
      name: 'Godot RPG',
      requiredLabels: ['godot'],
      useWorktrees: false,
    });
    expect(createProj.requiredLabels).toEqual(['godot']);
    expect(createProj.useWorktrees).toBe(false);

    const updateProj = UpdateProjectInputSchema.parse({
      requiredLabels: ['godot', 'windows'],
      useWorktrees: true,
    });
    expect(updateProj.requiredLabels).toEqual(['godot', 'windows']);
    expect(updateProj.useWorktrees).toBe(true);

    const runnerInfo = RunnerInfoSchema.parse({
      runnerId: 'win-godot-1',
      hostname: 'DESKTOP-GAMEDEV',
      platform: 'win32',
      version: '3.6.3',
      role: 'local',
      labels: ['godot'],
      authTokenId: 'desktop-win',
      capabilities: [],
      activeTurnIds: [],
      connectedAt: now,
      lastHeartbeatAt: now,
      diskFreeMb: 80_000,
    });
    expect(RunnerListResponseSchema.parse({ runners: [runnerInfo] }).runners).toHaveLength(1);

    const tokenDto = RunnerTokenSchema.parse({
      id: 'rtok_1',
      name: 'win-godot-pc',
      tokenPrefix: 'amr_abcdefgh…',
      lastUsedAt: now,
      lastRunnerId: 'win-godot-1',
      createdAt: now,
    });
    expect(CreateRunnerTokenInputSchema.parse({ name: '  win-godot-pc  ' }).name).toBe('win-godot-pc');
    expect(() => CreateRunnerTokenInputSchema.parse({ name: '   ' })).toThrow();
    expect(
      CreateRunnerTokenResponseSchema.parse({ runnerToken: tokenDto, token: 'amr_secret' }).token,
    ).toBe('amr_secret');
    expect(
      RunnerTokenListResponseSchema.parse({ runnerTokens: [tokenDto] }).runnerTokens,
    ).toHaveLength(1);
  });

  it('validates computerUse session/dispatch schemas, screenshot artifact kind, and runner token label overrides', () => {
    const now = new Date().toISOString();

    expect(ArtifactKindSchema.parse('screenshot')).toBe('screenshot');

    const defaultSession = SessionSchema.parse({
      id: 'sess_default',
      title: 'Default session',
      createdAt: now,
      updatedAt: now,
    });
    expect(defaultSession.computerUse).toBe(false);

    const cuSession = SessionSchema.parse({
      id: 'sess_cu',
      title: 'Desktop control',
      computerUse: true,
      createdAt: now,
      updatedAt: now,
    });
    expect(cuSession.computerUse).toBe(true);

    expect(CreateSessionInputSchema.parse({ computerUse: true }).computerUse).toBe(true);

    const cuDispatch = ServerDispatchTurnMessageSchema.parse({
      type: 'dispatch_turn',
      requestId: 'req_cu',
      sessionId: 'sess_cu',
      turnId: 'turn_cu',
      worktreePath: '/workspaces/sessions/sess_cu',
      harness: 'claude',
      accountId: 'acct_1',
      model: 'claude-sonnet-4-5',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'Open Notepad',
      requiredLabels: ['computer-use'],
      computerUse: true,
    });
    expect(cuDispatch.computerUse).toBe(true);

    const labeledToken = RunnerTokenSchema.parse({
      id: 'rtok_cu',
      name: 'win-desktop',
      tokenPrefix: 'amr_cu…',
      labels: ['computer-use', 'windows'],
      createdAt: now,
    });
    expect(labeledToken.labels).toEqual(['computer-use', 'windows']);

    const nullLabeledToken = RunnerTokenSchema.parse({
      id: 'rtok_inherit',
      name: 'win-inherit',
      tokenPrefix: 'amr_in…',
      labels: null,
      createdAt: now,
    });
    expect(nullLabeledToken.labels).toBeNull();

    expect(
      CreateRunnerTokenInputSchema.parse({ name: 'win-cu', labels: ['computer-use'] }).labels,
    ).toEqual(['computer-use']);

    expect(
      UpdateRunnerTokenInputSchema.parse({ labels: ['computer-use', 'windows'] }).labels,
    ).toEqual(['computer-use', 'windows']);
    expect(UpdateRunnerTokenInputSchema.parse({ labels: null }).labels).toBeNull();
    expect(() => UpdateRunnerTokenInputSchema.parse({ labels: ['bad label!'] })).toThrow();
    expect(
      UpdateRunnerTokenResponseSchema.parse({ runnerToken: labeledToken }).runnerToken.labels,
    ).toEqual(['computer-use', 'windows']);
  });

  it('validates runner priority/dedicated fields, token override subsets, and session requiredLabels', () => {
    const now = new Date().toISOString();

    expect(DEFAULT_POOLED_RUNNER_PRIORITY).toBe(100);
    expect(DEFAULT_LOCAL_RUNNER_PRIORITY).toBe(10);

    const plainHello = RunnerHelloMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'runner-defaults',
      hostname: 'homelab-node',
      platform: 'linux',
      version: '3.6.3',
      capabilities: [],
      timestamp: now,
    });
    expect(plainHello.priority).toBeUndefined();
    expect(plainHello.dedicated).toBeUndefined();

    const schedulingHello = RunnerHelloMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.6.3',
      role: 'local',
      labels: ['windows', 'godot'],
      priority: 900,
      dedicated: true,
      capabilities: [],
      timestamp: now,
    });
    if (schedulingHello.type === 'runner_hello') {
      expect(schedulingHello.priority).toBe(900);
      expect(schedulingHello.dedicated).toBe(true);
    }
    expect(() =>
      RunnerHelloMessageSchema.parse({
        type: 'runner_hello',
        runnerId: 'runner-bad',
        hostname: 'x',
        platform: 'linux',
        version: '3.6.3',
        capabilities: [],
        timestamp: now,
        priority: 5000,
      }),
    ).toThrow();

    const runnerInfo = RunnerInfoSchema.parse({
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.6.3',
      role: 'local',
      labels: ['windows'],
      capabilities: [],
      activeTurnIds: [],
      connectedAt: now,
      lastHeartbeatAt: now,
      diskFreeMb: 50_000,
    });
    expect(runnerInfo.priority).toBe(DEFAULT_POOLED_RUNNER_PRIORITY);
    expect(runnerInfo.dedicated).toBe(false);
    expect(runnerInfo.reportedPriority).toBeUndefined();
    expect(runnerInfo.prioritySource).toBeUndefined();

    const overriddenInfo = RunnerInfoSchema.parse({
      ...runnerInfo,
      priority: 10,
      dedicated: true,
      reportedPriority: 900,
      reportedDedicated: true,
      prioritySource: 'token',
      dedicatedSource: 'token',
    });
    expect(overriddenInfo.priority).toBe(10);
    expect(overriddenInfo.dedicated).toBe(true);
    expect(overriddenInfo.prioritySource).toBe('token');

    expect(RunnerTokenSchema.parse({
      id: 'rtok_sched',
      name: 'desktop-token',
      tokenPrefix: 'amr_sched…',
      priority: 500,
      dedicated: true,
      createdAt: now,
    }).priority).toBe(500);

    const clearedToken = RunnerTokenSchema.parse({
      id: 'rtok_cleared',
      name: 'cleared-token',
      tokenPrefix: 'amr_clear…',
      priority: null,
      dedicated: null,
      createdAt: now,
    });
    expect(clearedToken.priority).toBeNull();
    expect(clearedToken.dedicated).toBeNull();

    expect(CreateRunnerTokenInputSchema.parse({ name: 'desktop', priority: 500 }).priority).toBe(500);
    expect(CreateRunnerTokenInputSchema.parse({ name: 'desktop', dedicated: true }).dedicated).toBe(
      true,
    );

    expect(UpdateRunnerTokenInputSchema.parse({ priority: 500 }).priority).toBe(500);
    expect(UpdateRunnerTokenInputSchema.parse({ dedicated: false }).dedicated).toBe(false);
    expect(UpdateRunnerTokenInputSchema.parse({}).labels).toBeUndefined();
    expect(UpdateRunnerTokenInputSchema.parse({ priority: null }).priority).toBeNull();
    expect(UpdateRunnerTokenInputSchema.parse({ dedicated: null }).dedicated).toBeNull();
    expect(
      UpdateRunnerTokenInputSchema.parse({ labels: ['windows'], priority: 50, dedicated: true }),
    ).toEqual({ labels: ['windows'], priority: 50, dedicated: true });
    expect(() => UpdateRunnerTokenInputSchema.parse({ priority: -1 })).toThrow();
    expect(() => UpdateRunnerTokenInputSchema.parse({ priority: 1001 })).toThrow();

    const session = SessionSchema.parse({
      id: 'sess_labels',
      title: 'Session with labels',
      createdAt: now,
      updatedAt: now,
    });
    expect(session.requiredLabels).toEqual([]);

    const labeledSession = SessionSchema.parse({
      id: 'sess_labels',
      title: 'Session with labels',
      requiredLabels: ['windows', 'godot'],
      createdAt: now,
      updatedAt: now,
    });
    expect(labeledSession.requiredLabels).toEqual(['windows', 'godot']);
    expect(() =>
      SessionSchema.parse({
        id: 'sess_bad',
        title: 'Bad labels',
        requiredLabels: ['BAD LABEL!'],
        createdAt: now,
        updatedAt: now,
      }),
    ).toThrow();

    expect(CreateSessionInputSchema.parse({ requiredLabels: ['windows'] }).requiredLabels).toEqual([
      'windows',
    ]);
    expect(CreateSessionInputSchema.parse({}).requiredLabels).toBeUndefined();
  });

  it('validates runner update & desktop lock RPC schemas and semver helpers', () => {
    const now = new Date().toISOString();
    const sha = 'a'.repeat(64);

    const hello = RunnerHelloMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'win-1',
      hostname: 'HOST-1',
      platform: 'win32',
      arch: 'x64',
      version: '3.6.3',
      role: 'local',
      capabilities: [],
      selfUpdateSupported: true,
      desktopLocked: false,
      timestamp: now,
    });
    expect(hello.arch).toBe('x64');
    expect(hello.selfUpdateSupported).toBe(true);
    expect(hello.desktopLocked).toBe(false);

    const heartbeat = RunnerHeartbeatMessageSchema.parse({
      type: 'runner_heartbeat',
      runnerId: 'win-1',
      desktopLocked: true,
      timestamp: now,
    });
    expect(heartbeat.desktopLocked).toBe(true);

    const updateStatus = RunnerUpdateStatusSchema.parse({
      state: 'downloading',
      targetVersion: '3.6.4',
      progressPct: 42,
      updatedAt: now,
    });

    const runnerInfo = RunnerInfoSchema.parse({
      runnerId: 'win-1',
      hostname: 'HOST-1',
      platform: 'win32',
      arch: 'x64',
      version: '3.6.3',
      role: 'local',
      capabilities: [],
      connectedAt: now,
      lastHeartbeatAt: now,
      selfUpdateSupported: true,
      updateStatus,
      desktopLocked: true,
    });
    expect(runnerInfo.updateStatus?.state).toBe('downloading');
    expect(runnerInfo.desktopLocked).toBe(true);

    const updateCmd = ServerToRunnerMessageSchema.parse({
      type: 'update_runner',
      requestId: 'upd_1',
      targetVersion: '3.6.4',
      downloadUrl: 'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe',
      sha256: sha,
      force: false,
    });
    expect(updateCmd.type).toBe('update_runner');

    const syncState = ServerToRunnerMessageSchema.parse({
      type: 'sync_runner_state',
    });
    expect(syncState.type).toBe('sync_runner_state');

    const statusMsg = RunnerToServerMessageSchema.parse({
      type: 'runner_update_status',
      runnerId: 'win-1',
      requestId: 'upd_1',
      state: 'verifying',
      targetVersion: '3.6.4',
      progressPct: 100,
      timestamp: now,
    });
    expect(statusMsg.type).toBe('runner_update_status');

    const lockAlert = RunnerToServerMessageSchema.parse({
      type: 'desktop_lock_alert',
      runnerId: 'win-1',
      sessionId: 'sess_1',
      turnId: 'turn_1',
      detail: 'LogonUI active',
      timestamp: now,
    });
    expect(lockAlert.type).toBe('desktop_lock_alert');

    const release = RunnerReleaseInfoSchema.parse({
      tag: 'v3.6.4',
      version: '3.6.4',
      publishedAt: now,
      htmlUrl: 'https://github.com/ckchessmaster/agent-mesh/releases/tag/v3.6.4',
      assets: [
        {
          target: 'win32-x64',
          filename: 'agentmesh-runner-win32-x64.exe',
          downloadUrl: 'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe',
          sha256Url: 'https://github.com/ckchessmaster/agent-mesh/releases/download/v3.6.4/agentmesh-runner-win32-x64.exe.sha256',
          sha256: sha,
        },
      ],
    });
    expect(
      RunnerLatestReleaseResponseSchema.parse({ release, checkedAt: now }).release?.version,
    ).toBe('3.6.4');
    expect(TriggerRunnerUpdateInputSchema.parse({ targetVersion: '3.6.4', force: true }).force).toBe(true);
    expect(
      TriggerRunnerUpdateResponseSchema.parse({
        runner: runnerInfo,
        requestId: 'upd_1',
        targetVersion: '3.6.4',
      }).targetVersion,
    ).toBe('3.6.4');

    expect(parseSemver('v3.6.4-beta.1+build42')).toEqual({
      major: 3,
      minor: 6,
      patch: 4,
      prerelease: ['beta', '1'],
    });
    expect(parseSemver('not-a-version')).toBeNull();
    expect(compareSemver('3.6.4', '3.6.3')).toBe(1);
    expect(compareSemver('v3.6.3', '3.6.3')).toBe(0);
    expect(compareSemver('3.6.4-alpha.1', '3.6.4')).toBe(-1);
    expect(compareSemver('3.6.4-alpha.2', '3.6.4-alpha.10')).toBe(-1);
    expect(isNewerVersion('v3.7.0', '3.6.9')).toBe(true);
    expect(isNewerVersion('3.6.3', '3.6.3')).toBe(false);
    expect(isNewerVersion('invalid', '3.6.3')).toBe(false);
  });

  it('validates custom skill schemas, slash command normalization, and SKILL.md round-trips', () => {
    const now = new Date().toISOString();

    expect(normalizeSlashCommand('  Review-PR ')).toBe('/review-pr');
    expect(normalizeSlashCommand('/sec_audit')).toBe('/sec_audit');
    expect(normalizeSlashCommand('')).toBeNull();
    expect(normalizeSlashCommand(null)).toBeNull();
    expect(() => normalizeSlashCommand('/grill-me')).toThrow(/reserved/i);
    expect(() => normalizeSlashCommand('/ship')).toThrow(/reserved/i);
    expect(() => normalizeSlashCommand('/patch')).toThrow(/reserved/i);
    expect(() => normalizeSlashCommand('/bad cmd!')).toThrow();

    const created = CreateCustomSkillSchema.parse({
      name: '  Security Audit  ',
      description: 'Checks auth and secrets',
      slashCommand: 'sec-audit',
      content: 'Audit every route for auth checks.',
    });
    expect(created).toMatchObject({
      name: 'Security Audit',
      description: 'Checks auth and secrets',
      slashCommand: '/sec-audit',
      projectId: null,
      modeHint: 'inherit',
      triggerMode: 'auto',
      autoInject: false,
      enabled: true,
      content: 'Audit every route for auth checks.',
    });

    const legacyAuto = CreateCustomSkillSchema.parse({
      name: 'Legacy Always',
      autoInject: true,
      content: 'Always inject me.',
    });
    expect(legacyAuto.triggerMode).toBe('always');
    expect(legacyAuto.autoInject).toBe(true);

    expect(() =>
      CreateCustomSkillSchema.parse({
        name: 'Reserved Override',
        slashCommand: '/ship',
        content: 'Cannot override /ship',
      }),
    ).toThrow();

    const updated = UpdateCustomSkillSchema.parse({
      slashCommand: '  ',
      modeHint: 'grill_me',
      autoInject: true,
    });
    expect(updated.slashCommand).toBeNull();
    expect(updated.modeHint).toBe('grill_me');
    expect(updated.triggerMode).toBe('always');
    expect(updated.autoInject).toBe(true);

    const updatedManual = UpdateCustomSkillSchema.parse({
      triggerMode: 'manual',
    });
    expect(updatedManual.triggerMode).toBe('manual');
    expect(updatedManual.autoInject).toBe(false);

    const customDto = CustomSkillSchema.parse({
      id: 'cskill_1',
      projectId: null,
      name: 'Security Audit',
      description: 'Checks auth',
      slashCommand: '/sec-audit',
      modeHint: 'autopilot',
      autoInject: true,
      enabled: true,
      content: '# Security\nCheck everything.',
      createdAt: now,
      updatedAt: now,
    });
    expect(customDto.modeHint).toBe('autopilot');

    const skillInfo = SkillInfoSchema.parse({
      id: 'custom:cskill_1',
      name: 'Security Audit',
      description: 'Checks auth',
      source: 'agentmesh',
      sourceLabel: 'AgentMesh (Custom)',
      scope: 'custom',
      slashCommand: '/sec-audit',
      content: '# Security',
      editable: true,
      customSkillId: 'cskill_1',
      projectId: null,
      modeHint: 'autopilot',
      autoInject: true,
      enabled: true,
      updatedAt: now,
    });
    expect(skillInfo.scope).toBe('custom');
    expect(skillInfo.editable).toBe(true);

    const markdown = formatSkillMarkdown({
      name: 'API: Review "Strict"',
      description: 'Line one\nLine two',
      content: '# Steps\n1. Inspect routes.',
    });
    const parsedMd = parseSkillFrontmatter(markdown);
    expect(parsedMd.name).toBe('API: Review "Strict"');
    expect(parsedMd.description).toBe('Line one\nLine two');
    expect(parsedMd.body).toBe('# Steps\n1. Inspect routes.');
  });
});

describe('memory schemas', () => {
  it('normalizes memory tags (trim, lowercase, dedupe, soft cap)', () => {
    expect(normalizeMemoryTags(['Git', ' git ', 'CONVENTIONS', '', '  ', 'git'])).toEqual([
      'git',
      'conventions',
    ]);
    expect(normalizeMemoryTags(null)).toEqual([]);
    expect(normalizeMemoryTags(undefined)).toEqual([]);

    const many = Array.from({ length: 25 }, (_, i) => `tag-${i}`);
    expect(normalizeMemoryTags(many)).toHaveLength(MEMORY_TAGS_SOFT_CAP);
  });

  it('truncates over-cap tags after dedupe without rejecting the input', () => {
    // Duplicates collapse first, then the list is truncated to the soft cap.
    const tags = ['Git', 'git', ' GIT ', 'conventions', 'deploy', 'k8s', 'vision', 'budget-app'];
    expect(normalizeMemoryTags(tags)).toEqual([
      'git',
      'conventions',
      'deploy',
      'k8s',
      'vision',
      'budget-app',
    ]);
    // Hard validation cap stays looser than the soft cap so legacy rows keep parsing.
    const atHardCap = Array.from({ length: MEMORY_TAGS_MAX_COUNT }, (_, i) => `tag-${i}`);
    expect(CreateMemoryInputSchema.safeParse({ title: 't', content: 'c', tags: atHardCap }).success).toBe(true);
    expect(normalizeMemoryTags(atHardCap)).toHaveLength(MEMORY_TAGS_SOFT_CAP);
  });

  it('parses create memory input with defaults and projectId normalization', () => {
    const parsed = CreateMemoryInputSchema.parse({
      title: '  Prefers pnpm  ',
      content: ' repo uses pnpm ',
    });
    expect(parsed.scope).toBe('global');
    expect(parsed.projectId).toBeNull();
    expect(parsed.category).toBe('other');
    expect(parsed.pinned).toBe(false);
    expect(parsed.source).toBe('user');
    expect(parsed.title).toBe('Prefers pnpm');
    expect(parsed.content).toBe('repo uses pnpm');

    const projectMem = CreateMemoryInputSchema.parse({
      scope: 'project',
      projectId: '',
      title: 'x',
      content: 'y',
    });
    expect(projectMem.projectId).toBeNull();
  });

  it('rejects oversized memory titles/content', () => {
    expect(() =>
      CreateMemoryInputSchema.parse({ title: 'x'.repeat(201), content: 'y' }),
    ).toThrow();
    expect(() =>
      CreateMemoryInputSchema.parse({ title: 'ok', content: 'y'.repeat(32_001) }),
    ).toThrow();
  });

  it('parses search query with string booleans and coerced pagination', () => {
    const parsed = MemorySearchQuerySchema.parse({
      q: 'helm deploy',
      scope: 'project',
      pinned: 'true',
      limit: '10',
      offset: '20',
    });
    expect(parsed.q).toBe('helm deploy');
    expect(parsed.scope).toBe('project');
    expect(parsed.pinned).toBe(true);
    expect(parsed.limit).toBe(10);
    expect(parsed.offset).toBe(20);

    const defaults = MemorySearchQuerySchema.parse({});
    expect(defaults.limit).toBe(20);
    expect(defaults.offset).toBe(0);
    expect(defaults.pinned).toBeUndefined();

    expect(() => MemorySearchQuerySchema.parse({ scope: 'workspace' })).toThrow();
  });

  it('carries memoryEnabled on session schemas and memoryContext on dispatch turns', () => {
    const session = SessionSchema.parse({
      id: 'sess-1',
      title: 't',
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    });
    expect(session.memoryEnabled).toBe(true);

    const createInput = CreateSessionInputSchema.parse({ memoryEnabled: false });
    expect(createInput.memoryEnabled).toBe(false);

    const dispatch = ServerDispatchTurnMessageSchema.parse({
      type: 'dispatch_turn',
      requestId: 'req-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      worktreePath: '/wt',
      harness: 'claude',
      accountId: 'acct-1',
      model: 'm',
      tier: 'high',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'p',
      memoryContext: {
        enabled: true,
        projectId: 'proj-1',
        promptBlock: '[AgentMesh Memory]',
        apiBaseUrl: null,
        turnToken: 'tok',
      },
    });
    expect(dispatch.memoryContext?.enabled).toBe(true);
    expect(dispatch.memoryContext?.projectId).toBe('proj-1');
  });

  it('validates ProviderHttpTimeoutMsSchema bounds and dispatch/probe fields for local LLM endpoints', () => {
    expect(ProviderHttpTimeoutMsSchema.parse(MIN_PROVIDER_HTTP_TIMEOUT_MS)).toBe(5_000);
    expect(ProviderHttpTimeoutMsSchema.parse(180_000)).toBe(180_000);
    expect(ProviderHttpTimeoutMsSchema.parse(MAX_PROVIDER_HTTP_TIMEOUT_MS)).toBe(600_000);
    expect(() => ProviderHttpTimeoutMsSchema.parse(4_999)).toThrow();
    expect(() => ProviderHttpTimeoutMsSchema.parse(600_001)).toThrow();
    expect(() => ProviderHttpTimeoutMsSchema.parse(120_000.5)).toThrow();

    const probeSync = ServerToRunnerMessageSchema.parse({
      type: 'sync_provider_probes',
      targets: [
        {
          accountId: 'workstation-local-codex',
          name: 'Local Workstation LLM',
          harness: 'codex',
          baseUrl: 'http://192.168.1.50:8080/v1',
          apiKey: 'local-test-key',
        },
      ],
    });
    expect(probeSync.type).toBe('sync_provider_probes');
    if (probeSync.type === 'sync_provider_probes') {
      expect(probeSync.targets[0]?.apiKey).toBe('local-test-key');
    }

    const dispatch = ServerToRunnerMessageSchema.parse({
      type: 'dispatch_turn',
      requestId: 'req-local-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      worktreePath: '/wt',
      harness: 'codex',
      accountId: 'workstation-local-codex',
      model: 'local-model',
      tier: 'medium',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'hi',
      httpTimeoutMs: 180_000,
      preflightRequired: true,
    });
    expect(dispatch.type).toBe('dispatch_turn');
    if (dispatch.type === 'dispatch_turn') {
      expect(dispatch.httpTimeoutMs).toBe(180_000);
      expect(dispatch.preflightRequired).toBe(true);
    }
  });

  it('validates runner-managed Strata lifecycle RPC and REST schemas', () => {
    const now = new Date().toISOString();
    const strataStatus = RunnerStrataStatusSchema.parse({
      installed: true,
      state: 'running',
      preset: 'qwen4-lan',
      availablePresets: ['qwen4-lan', 'qwen4-local'],
      expectedAccess: 'lan',
      configuredAccess: 'lan',
      port: 8080,
      lanAddresses: ['192.168.20.159'],
      endpoints: ['http://192.168.20.159:8080'],
      bindStatus: 'lan',
      bindOk: true,
      listenAddresses: ['0.0.0.0:8080'],
      healthOk: true,
      modelsOk: true,
      modelId: 'Qwen4-35B-A3B',
      contextTokens: 262144,
      expectedContextTokens: 262144,
      freeMemoryMb: 42000,
      firewallRuleOk: true,
      autoStartEnabled: true,
      idleStopMinutes: 30,
      warnings: [],
      lastError: null,
      checkedAt: now,
    });
    expect(strataStatus.bindOk).toBe(true);
    expect(strataStatus.idleStopMinutes).toBe(30);

    const hello = RunnerHelloMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.14.0',
      role: 'local',
      capabilities: [],
      strata: strataStatus,
      timestamp: now,
    });
    expect(hello.strata?.preset).toBe('qwen4-lan');

    const heartbeat = RunnerHeartbeatMessageSchema.parse({
      type: 'runner_heartbeat',
      runnerId: 'chris-desktop',
      strata: strataStatus,
      timestamp: now,
    });
    expect(heartbeat.strata?.state).toBe('running');

    const strataPush = RunnerToServerMessageSchema.parse({
      type: 'strata_status',
      runnerId: 'chris-desktop',
      strata: strataStatus,
      timestamp: now,
    });
    expect(strataPush.type).toBe('strata_status');

    const strataResult = RunnerToServerMessageSchema.parse({
      type: 'strata_control_result',
      requestId: 'req-strata-1',
      runnerId: 'chris-desktop',
      action: 'start',
      ok: true,
      strata: strataStatus,
      durationMs: 4200,
    });
    expect(strataResult.type).toBe('strata_control_result');

    const controlMsg = ServerToRunnerMessageSchema.parse({
      type: 'strata_control',
      requestId: 'req-strata-1',
      action: 'start',
      preset: 'qwen4-lan',
      reason: 'auto_start',
    });
    expect(controlMsg.type).toBe('strata_control');

    const configMsg = ServerToRunnerMessageSchema.parse({
      type: 'strata_config_update',
      requestId: 'req-strata-2',
      autoStartEnabled: false,
      idleStopMinutes: 60,
      preset: 'qwen4-lan',
    });
    expect(configMsg.type).toBe('strata_config_update');

    const forceProbeSync = ServerToRunnerMessageSchema.parse({
      type: 'sync_provider_probes',
      targets: [],
      forceProbe: true,
    });
    expect(forceProbeSync.type).toBe('sync_provider_probes');
    if (forceProbeSync.type === 'sync_provider_probes') {
      expect(forceProbeSync.forceProbe).toBe(true);
    }

    const runnerInfo = RunnerInfoSchema.parse({
      runnerId: 'chris-desktop',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.14.0',
      role: 'local',
      capabilities: [],
      connectedAt: now,
      lastHeartbeatAt: now,
      strata: strataStatus,
    });

    expect(StrataControlInputSchema.parse({ action: 'restart', preset: 'qwen4-lan' }).action).toBe(
      'restart',
    );
    expect(
      StrataControlResponseSchema.parse({
        ok: true,
        runner: runnerInfo,
        strata: strataStatus,
      }).ok,
    ).toBe(true);
    expect(
      UpdateRunnerStrataConfigInputSchema.parse({
        autoStartEnabled: true,
        idleStopMinutes: 15,
      }).idleStopMinutes,
    ).toBe(15);
    expect(() =>
      UpdateRunnerStrataConfigInputSchema.parse({ idleStopMinutes: 2000 }),
    ).toThrow();
    expect(
      UpdateRunnerStrataConfigResponseSchema.parse({
        runner: runnerInfo,
        strata: strataStatus,
      }).strata.autoStartEnabled,
    ).toBe(true);
  });
});

describe('RunnerHeartbeatMessageSchema capabilities refresh', () => {
  it('accepts an optional refreshed capabilities snapshot', () => {
    const now = new Date().toISOString();

    const legacy = RunnerHeartbeatMessageSchema.parse({
      type: 'runner_heartbeat',
      runnerId: 'runner-1',
      activeTurnIds: [],
      timestamp: now,
    });
    expect(legacy.capabilities).toBeUndefined();

    const refreshed = RunnerHeartbeatMessageSchema.parse({
      type: 'runner_heartbeat',
      runnerId: 'runner-1',
      activeTurnIds: [],
      capabilities: [
        { harness: 'codex', available: true, version: 'codex-cli 0.42.0', binaryPath: 'C:\\tools\\codex.cmd' },
        { harness: 'claude', available: false, binaryPath: null, error: 'ENOENT' },
      ],
      timestamp: now,
    });
    expect(refreshed.capabilities).toHaveLength(2);
    expect(refreshed.capabilities?.[0]).toMatchObject({
      harness: 'codex',
      available: true,
      binaryPath: 'C:\\tools\\codex.cmd',
    });
  });

  it('rejects malformed capability entries', () => {
    expect(() =>
      RunnerHeartbeatMessageSchema.parse({
        type: 'runner_heartbeat',
        runnerId: 'runner-1',
        activeTurnIds: [],
        capabilities: [{ harness: 'not-a-harness', available: true }],
        timestamp: new Date().toISOString(),
      }),
    ).toThrow();
  });
});

describe('Visual benchmark presets, artifact extractor, and capture RPC schemas', () => {
  it('validates all 5 built-in visual benchmark presets', () => {
    expect(BUILTIN_BENCHMARK_PRESETS).toHaveLength(5);
    for (const preset of BUILTIN_BENCHMARK_PRESETS) {
      const parsed = BenchmarkPresetSchema.parse(preset);
      expect(parsed.recommendedMaxOutputTokens).toBeGreaterThanOrEqual(8192);
      expect(parsed.captureProbe.steps.length).toBeGreaterThanOrEqual(2);
      expect(parsed.rubricCriteria.length).toBeGreaterThanOrEqual(4);
    }
  });

  it('extracts fenced HTML, raw HTML, wrapped SVG, and detects truncation & size caps', () => {
    const fenced = extractRenderableArtifact(
      "Here you go:\n```html\n<html><body>small</body></html>\n```\n```html\n<!DOCTYPE html><html><body><div>largest</div></body></html>\n```"
    );
    expect(fenced.kind).toBe('html');
    expect(fenced.htmlContent).toContain('largest');
    expect(fenced.truncatedOutputWarning).toBe(false);

    const raw = extractRenderableArtifact("Intro text\n<!DOCTYPE html><html><body>Hi</body></html>\nOutro");
    expect(raw.kind).toBe('html');
    expect(raw.htmlContent).toBe('<!DOCTYPE html><html><body>Hi</body></html>');

    const svg = extractRenderableArtifact("```svg\n<svg viewBox=\"0 0 100 100\"><circle cx=\"50\" cy=\"50\" r=\"40\"/></svg>\n```");
    expect(svg.kind).toBe('svg');
    expect(svg.htmlContent).toContain('<!DOCTYPE html>');
    expect(svg.htmlContent).toContain('<circle');
    expect(svg.truncatedOutputWarning).toBe(false);

    const truncated = extractRenderableArtifact("```html\n<!DOCTYPE html><html><body><canvas></canvas>");
    expect(truncated.kind).toBe('html');
    expect(truncated.truncatedOutputWarning).toBe(true);

    const huge = extractRenderableArtifact("```html\n<html><body>" + "a".repeat(MAX_BENCHMARK_ARTIFACT_BYTES + 2000) + "</body></html>\n```");
    expect(huge.kind).toBe('html');
    expect(huge.truncatedOutputWarning).toBe(true);
    expect(Buffer.byteLength(huge.htmlContent!, 'utf8')).toBeLessThanOrEqual(MAX_BENCHMARK_ARTIFACT_BYTES);
  });

  it('validates benchmark_capture RPC messages and visualCaptureAvailable', () => {
    const hello = RunnerHelloMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'runner-vis',
      hostname: 'vis-host',
      platform: 'linux',
      version: '3.0.0',
      capabilities: [],
      visualCaptureAvailable: true,
      timestamp: new Date().toISOString(),
    });
    expect(hello.visualCaptureAvailable).toBe(true);

    const req = ServerBenchmarkCaptureMessageSchema.parse({
      type: 'benchmark_capture',
      requestId: 'cap-1',
      htmlContent: '<html></html>',
    });
    expect(req.timeoutMs).toBe(30000);

    const res = RunnerBenchmarkCaptureResultMessageSchema.parse({
      type: 'benchmark_capture_result',
      requestId: 'cap-1',
      ok: true,
      screenshots: [
        { label: 'initial', pngBase64: 'AAAA', width: 1280, height: 800, diffFromPrevPct: 12.5 },
      ],
      consoleLogs: [{ level: 'error', text: 'boom', timestampMs: 120 }],
      runtimeErrorCount: 1,
      nonEmptyRender: true,
      animationDeltaPct: 12.5,
      durationMs: 900,
    });
    expect(res.screenshots).toHaveLength(1);
    expect(res.runtimeErrorCount).toBe(1);
  });

  it('validates ShipPipelineDetailsSchema and ShipUpdatedEventSchema with pipelineDetails', () => {
    const details = ShipPipelineDetailsSchema.parse({
      prHeadSha: 'abc1234',
      prChecks: [
        {
          id: 101,
          name: 'Typecheck, Build & Test',
          workflowName: 'CI',
          status: 'in_progress',
          conclusion: null,
          detailsUrl: 'https://github.com/org/repo/actions/runs/1/job/101',
          startedAt: '2026-12-11T03:00:00.000Z',
          steps: [
            {
              number: 1,
              name: 'Checkout',
              status: 'completed',
              conclusion: 'success',
              startedAt: '2026-12-11T03:00:01.000Z',
              completedAt: '2026-12-11T03:00:05.000Z',
            },
            {
              number: 2,
              name: 'Run tests',
              status: 'in_progress',
              startedAt: '2026-12-11T03:00:05.000Z',
            },
          ],
        },
      ],
      releaseTargetSha: 'def5678',
      releaseTaggedAt: '2026-12-11T03:05:00.000Z',
      releaseWorkflowStatus: 'running',
      releaseWorkflowRuns: [
        {
          id: 9001,
          name: 'Release',
          status: 'in_progress',
          htmlUrl: 'https://github.com/org/repo/actions/runs/9001',
          jobs: [
            {
              id: 201,
              name: 'publish-containers-and-helm',
              status: 'in_progress',
              steps: [
                { number: 1, name: 'Build & Push', status: 'in_progress' },
              ],
            },
          ],
        },
      ],
    });

    expect(details.releaseWorkflowStatus).toBe('running');
    expect(details.releasePublished).toBe(false);
    expect(details.prChecks[0]?.steps[1]?.conclusion).toBeNull();

    const event = RunnerTurnEventSchema.parse({
      type: 'ship_updated',
      sessionId: 'sess-1',
      turnId: 'ship-1',
      timestamp: '2026-12-11T03:05:10.000Z',
      shipRunId: 'run-1',
      status: 'releasing',
      releaseTag: 'v3.19.0',
      pipelineDetails: details,
      message: 'Watching release pipeline...',
    });

    expect(event.type).toBe('ship_updated');
    if (event.type === 'ship_updated') {
      expect(event.pipelineDetails?.releaseWorkflowRuns[0]?.id).toBe(9001);
    }
  });

  it('validates reviewFixAttempts on ship_updated events and rejects negative values', () => {
    const event = RunnerTurnEventSchema.parse({
      type: 'ship_updated',
      sessionId: 'sess-1',
      turnId: 'ship-1',
      timestamp: '2026-12-11T03:05:10.000Z',
      shipRunId: 'run-1',
      status: 'pr_review_fixing',
      ciFixAttempts: 1,
      reviewFixAttempts: 2,
      message: 'PR review requested changes; dispatching fix attempt 2/4',
    });

    expect(event.type).toBe('ship_updated');
    if (event.type === 'ship_updated') {
      expect(event.reviewFixAttempts).toBe(2);
      expect(event.ciFixAttempts).toBe(1);
    }

    const omitted = RunnerTurnEventSchema.parse({
      type: 'ship_updated',
      sessionId: 'sess-1',
      turnId: 'ship-1',
      timestamp: '2026-12-11T03:05:10.000Z',
      shipRunId: 'run-1',
      status: 'pr_review_fixing',
    });
    if (omitted.type === 'ship_updated') {
      expect(omitted.reviewFixAttempts).toBeUndefined();
    }

    expect(() =>
      RunnerTurnEventSchema.parse({
        type: 'ship_updated',
        sessionId: 'sess-1',
        turnId: 'ship-1',
        timestamp: '2026-12-11T03:05:10.000Z',
        shipRunId: 'run-1',
        status: 'pr_review_fixing',
        reviewFixAttempts: -1,
      }),
    ).toThrow();
  });

  it('validates AuthVault schemas, path traversal protection, and runner auth sync RPCs', () => {
    const now = new Date().toISOString();

    expect(formatAuthVaultBundleKey('harness', 'claude')).toBe('harness:claude:');
    expect(formatAuthVaultBundleKey('harness', 'claude', 'work')).toBe('harness:claude:work');

    const bundle = AuthVaultBundlePayloadSchema.parse({
      scopeType: 'harness',
      scopeKey: 'claude',
      cliProfile: 'work',
      contentHash: 'abc123',
      version: 2,
      baseVersion: 1,
      accountHint: 'user@example.com',
      files: [{ relativePath: '.credentials.json', contentBase64: 'e30=', mode: 0o600 }],
    });
    expect(bundle.files).toHaveLength(1);
    expect(bundle.baseVersion).toBe(1);

    expect(() =>
      AuthVaultBundlePayloadSchema.parse({
        scopeType: 'harness',
        scopeKey: 'claude',
        contentHash: 'abc',
        files: [{ relativePath: '../escape', contentBase64: 'e30=' }],
      }),
    ).toThrow();

    expect(() =>
      AuthVaultBundlePayloadSchema.parse({
        scopeType: 'harness',
        scopeKey: 'claude',
        contentHash: 'abc',
        files: [{ relativePath: '/etc/passwd', contentBase64: 'e30=' }],
      }),
    ).toThrow();

    const meta = AuthVaultBundleMetadataSchema.parse({
      id: 'av_1',
      scopeType: 'companion',
      scopeKey: 'aip',
      contentHash: 'hash1',
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
    expect(meta.cliProfile).toBe('');

    const hello = RunnerHelloMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'win-1',
      hostname: 'DESKTOP',
      platform: 'win32',
      version: '3.20.0',
      capabilities: [],
      authSyncEnabled: true,
      authBundleHashes: { 'harness:claude:': 'hash1' },
      authBundleVersions: { 'harness:claude:': 2 },
      authSyncErrors: { 'companion:aip:': 'EACCES: mirror failed' },
      timestamp: now,
    });
    expect(hello.authSyncEnabled).toBe(true);
    expect(hello.authBundleHashes?.['harness:claude:']).toBe('hash1');
    expect(hello.authBundleVersions?.['harness:claude:']).toBe(2);
    expect(hello.authSyncErrors?.['companion:aip:']).toContain('EACCES');

    const syncMsg = ServerToRunnerMessageSchema.parse({
      type: 'auth_vault_sync',
      requestId: 'sync-1',
      upserts: [bundle],
      deletes: [{ scopeType: 'harness', scopeKey: 'codex', cliProfile: '' }],
      authoritativeKeys: ['companion:aip:'],
    });
    expect(syncMsg.type).toBe('auth_vault_sync');
    if (syncMsg.type === 'auth_vault_sync') {
      expect(syncMsg.authoritativeKeys).toEqual(['companion:aip:']);
    }

    const captureReq = ServerToRunnerMessageSchema.parse({
      type: 'auth_vault_capture_request',
      requestId: 'cap-1',
      targets: [{ scopeType: 'harness', scopeKey: 'claude', cliProfile: '', forceSource: 'native' }],
    });
    expect(captureReq.type).toBe('auth_vault_capture_request');
    if (captureReq.type === 'auth_vault_capture_request') {
      expect(captureReq.targets?.[0]?.forceSource).toBe('native');
    }

    const updateMsg = RunnerToServerMessageSchema.parse({
      type: 'auth_vault_update',
      runnerId: 'k8s-1',
      reason: 'login',
      bundles: [bundle],
      nonPortable: [{ scopeType: 'harness', scopeKey: 'copilot', cliProfile: '', detail: 'OS keyring' }],
      timestamp: now,
    });
    expect(updateMsg.type).toBe('auth_vault_update');

    const ackMsg = RunnerToServerMessageSchema.parse({
      type: 'auth_vault_sync_ack',
      runnerId: 'win-1',
      requestId: 'sync-1',
      appliedHashes: { 'harness:claude:work': 'abc123' },
      appliedVersions: { 'harness:claude:work': 2 },
      syncErrors: { 'companion:aip:': 'permission denied' },
      results: [{ key: 'harness:claude:work', status: 'applied' }],
      timestamp: now,
    });
    expect(ackMsg.type).toBe('auth_vault_sync_ack');
    if (ackMsg.type === 'auth_vault_sync_ack') {
      expect(ackMsg.appliedVersions?.['harness:claude:work']).toBe(2);
      expect(ackMsg.syncErrors?.['companion:aip:']).toBe('permission denied');
    }
  });

  it('parses PolyStrata workload, GPU, lifecycle, and catalog/install RPC schemas', () => {
    const now = new Date().toISOString();

    const token = RunnerTokenSchema.parse({
      id: 'rtok_1',
      name: 'chris-desktop',
      tokenPrefix: 'amr_1234…',
      gpuInference: true,
      agentExecution: true,
      createdAt: now,
    });
    expect(token.gpuInference).toBe(true);

    const createTok = CreateRunnerTokenInputSchema.parse({
      name: 'gpu-box',
      gpuInference: true,
      agentExecution: false,
    });
    expect(createTok.gpuInference).toBe(true);
    expect(createTok.agentExecution).toBe(false);

    const updateTok = UpdateRunnerTokenInputSchema.parse({
      gpuInference: null,
      agentExecution: true,
    });
    expect(updateTok.gpuInference).toBeNull();

    const hello = RunnerHelloMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'win-gpu-1',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.20.0',
      capabilities: [],
      gpuInference: true,
      gpus: [{ vendor: 'nvidia', name: 'NVIDIA GeForce RTX 3060 Ti', vramMb: 8192 }],
      timestamp: now,
    });
    expect(hello.gpuInference).toBe(true);
    expect(hello.gpus?.[0]?.vramMb).toBe(8192);

    const info = RunnerInfoSchema.parse({
      runnerId: 'win-gpu-1',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.20.0',
      role: 'local',
      capabilities: [],
      connectedAt: now,
      lastHeartbeatAt: now,
    });
    expect(info.gpuInference).toBe(false);
    expect(info.gpus).toEqual([]);

    const strataStatus = RunnerStrataStatusSchema.parse({
      installed: false,
      gpuEligible: true,
      state: 'uninstalled',
      preset: null,
      expectedAccess: 'local',
      configuredAccess: null,
      port: 8080,
      bindStatus: 'not_listening',
      bindOk: false,
      healthOk: false,
      modelsOk: false,
      modelId: null,
      contextTokens: null,
      expectedContextTokens: null,
      freeMemoryMb: 32768,
      firewallRuleOk: null,
      autoStartEnabled: false,
      idleStopMinutes: 0,
      lastError: null,
      checkedAt: now,
    });
    expect(strataStatus.managed).toBe(true);
    expect(strataStatus.state).toBe('uninstalled');
    expect(strataStatus.installedModels).toEqual([]);

    const installReq = ServerToRunnerMessageSchema.parse({
      type: 'strata_install_model',
      requestId: 'req_inst_1',
      family: 'qwen36',
      model: 'qwen3.6-35b-a3b-iq4_xs',
      contextTokens: 131_072,
      vision: 'gpu',
      dataDir: 'E:\\AI\\LLM\\PolyStrata-data',
    });
    expect(installReq.type).toBe('strata_install_model');

    const catalogReq = ServerToRunnerMessageSchema.parse({
      type: 'strata_catalog_request',
      requestId: 'req_cat_1',
    });
    expect(catalogReq.type).toBe('strata_catalog_request');

    const removeReq = ServerToRunnerMessageSchema.parse({
      type: 'strata_remove_model',
      requestId: 'req_rm_1',
      model: 'qwen3.6-35b-a3b-iq4_xs',
      deleteFiles: true,
    });
    expect(removeReq.type).toBe('strata_remove_model');

    const cancelReq = ServerToRunnerMessageSchema.parse({
      type: 'strata_cancel_job',
      requestId: 'req_can_1',
      jobId: 'job_1',
    });
    expect(cancelReq.type).toBe('strata_cancel_job');

    const catalogRes = RunnerToServerMessageSchema.parse({
      type: 'strata_catalog_result',
      requestId: 'req_cat_1',
      ok: true,
      families: [
        {
          id: 'qwen36',
          name: 'Qwen 3.6',
          contexts: ['32k', '128k'],
          defaultContext: '128k',
          vision: true,
          models: [{ id: 'qwen3.6-35b-a3b-iq4_xs', downloadGb: 20.5, ramGb: 24 }],
        },
      ],
      defaultDataDir: '/var/lib/polystrata',
      diskFreeByPath: [{ path: 'E:\\', freeMb: 500_000 }],
      gpus: [{ vendor: 'nvidia', name: 'RTX 3060 Ti', vramMb: 8192 }],
    });
    expect(catalogRes.type).toBe('strata_catalog_result');

    const jobProg = RunnerToServerMessageSchema.parse({
      type: 'strata_job_progress',
      runnerId: 'win-gpu-1',
      instanceId: 'default',
      job: {
        jobId: 'job_1',
        kind: 'install_model',
        state: 'running',
        family: 'qwen36',
        model: 'qwen3.6-35b-a3b-iq4_xs',
        step: 'download',
        stepTitle: 'Downloading model weights',
        doneBytes: 1_024_000,
        totalBytes: 10_240_000,
        startedAt: now,
        updatedAt: now,
      },
      timestamp: now,
    });
    expect(jobProg.type).toBe('strata_job_progress');

    const ctrlInput = StrataControlInputSchema.parse({
      action: 'switch_model',
      model: 'gemma-4-26b-a4b',
    });
    expect(ctrlInput.action).toBe('switch_model');
  });

  it('parses harness sync status, sync_harnesses RPC, and cross-platform companion schemas', () => {
    const now = new Date().toISOString();

    const companion = CliCompanionSchema.parse({
      id: 'comp_aip',
      name: 'aip',
      binary: 'aip',
      installCommand: 'curl -fsSL https://internal.corp/aip/install.sh | bash',
      installCommandWindows: 'irm https://internal.corp/aip/install.ps1 | iex',
      requiredRunnerLabels: ['tailscale', 'corp-vpn'],
      createdAt: now,
      updatedAt: now,
    });
    expect(companion.installCommandWindows).toContain('install.ps1');
    expect(companion.requiredRunnerLabels).toEqual(['tailscale', 'corp-vpn']);

    const probeSpec = CompanionProbeSpecSchema.parse({
      id: 'comp_aip',
      name: 'aip',
      binary: 'aip',
      installCommandWindows: 'irm https://internal.corp/aip/install.ps1 | iex',
      requiredRunnerLabels: ['tailscale'],
    });
    expect(probeSpec.requiredRunnerLabels).toEqual(['tailscale']);

    const winInstall = ServerInstallCompanionMessageSchema.parse({
      type: 'install_companion',
      requestId: 'req_inst_comp_1',
      companionId: 'comp_aip',
      name: 'aip',
      binary: 'aip',
      installCommandWindows: 'irm https://internal.corp/aip/install.ps1 | iex',
      requiredRunnerLabels: ['tailscale'],
    });
    expect(winInstall.type).toBe('install_companion');

    expect(() =>
      ServerInstallCompanionMessageSchema.parse({
        type: 'install_companion',
        requestId: 'req_inst_comp_bad',
        companionId: 'comp_aip',
        name: 'aip',
        binary: 'aip',
      }),
    ).toThrow();

    const syncStatus = RunnerHarnessSyncStatusSchema.parse({
      state: 'running',
      enabled: true,
      currentTarget: 'claude',
      lastRunAt: now,
      items: [
        {
          kind: 'harness',
          id: 'claude',
          name: 'claude',
          state: 'updating',
          method: 'npm',
        },
        {
          kind: 'companion',
          id: 'comp_aip',
          name: 'aip',
          state: 'unreachable',
          detail: 'DNS lookup failed',
          nextRetryAt: now,
        },
      ],
    });
    expect(syncStatus.items).toHaveLength(2);

    const runnerInfo = RunnerInfoSchema.parse({
      runnerId: 'win-1',
      hostname: 'DESKTOP',
      platform: 'win32',
      version: '3.23.5',
      role: 'local',
      capabilities: [],
      connectedAt: now,
      lastHeartbeatAt: now,
      harnessSyncStatus: syncStatus,
    });
    expect(runnerInfo.harnessSyncStatus?.state).toBe('running');

    const syncReq = ServerToRunnerMessageSchema.parse({
      type: 'sync_harnesses',
      requestId: 'req_sync_1',
      mode: 'update_all',
      harnesses: ['claude', 'copilot'],
      force: true,
    });
    expect(syncReq.type).toBe('sync_harnesses');

    const syncRes = RunnerToServerMessageSchema.parse({
      type: 'sync_harnesses_result',
      requestId: 'req_sync_1',
      runnerId: 'win-1',
      ok: true,
      accepted: true,
      deferred: false,
      status: syncStatus,
      capabilities: [{ harness: 'claude', available: true, version: '2.0.0' }],
    });
    expect(syncRes.type).toBe('sync_harnesses_result');

    const statusPush = RunnerToServerMessageSchema.parse({
      type: 'harness_sync_status',
      runnerId: 'win-1',
      status: syncStatus,
      timestamp: now,
    });
    expect(statusPush.type).toBe('harness_sync_status');

    const stateMsg = ServerSyncRunnerStateMessageSchema.parse({
      type: 'sync_runner_state',
      agentExecution: false,
      labels: ['gpu-host'],
    });
    expect(stateMsg.agentExecution).toBe(false);
    expect(stateMsg.labels).toEqual(['gpu-host']);

    const triggerInput = TriggerHarnessSyncInputSchema.parse({});
    expect(triggerInput.mode).toBe('update_all');
    expect(triggerInput.force).toBe(true);

    const triggerRes = TriggerHarnessSyncResponseSchema.parse({
      ok: true,
      accepted: true,
      deferred: false,
      runner: runnerInfo,
      status: syncStatus,
    });
    expect(triggerRes.ok).toBe(true);

    const fleetRes = FleetHarnessSyncResponseSchema.parse({
      ok: true,
      results: [
        {
          runnerId: 'win-1',
          hostname: 'DESKTOP',
          ok: true,
          accepted: true,
          deferred: false,
        },
      ],
    });
    expect(fleetRes.results).toHaveLength(1);

    const installInput = InstallCompanionInputSchema.parse({ allRunners: true });
    expect(installInput.allRunners).toBe(true);

    const installRunnerRes = InstallCompanionRunnerResultSchema.parse({
      runnerId: 'win-1',
      hostname: 'DESKTOP',
      platform: 'win32',
      ok: false,
      skipped: false,
      unreachable: true,
      exitCode: 1,
      output: '',
      error: 'Unreachable',
    });
    expect(installRunnerRes.unreachable).toBe(true);
  });

  it('validates runner concurrency RPC and REST schemas', () => {
    const now = new Date().toISOString();

    const hello = RunnerHelloMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'homelab-runner-1',
      hostname: 'homelab',
      platform: 'linux',
      version: '3.7.0',
      capabilities: [],
      maxConcurrentTurns: 8,
      timestamp: now,
    });
    expect(hello.maxConcurrentTurns).toBe(8);
    expect(() =>
      RunnerHelloMessageSchema.parse({ ...hello, maxConcurrentTurns: 0 }),
    ).toThrow();
    expect(() =>
      RunnerHelloMessageSchema.parse({ ...hello, maxConcurrentTurns: 65 }),
    ).toThrow();

    const info = RunnerInfoSchema.parse({
      runnerId: 'homelab-runner-1',
      hostname: 'homelab',
      platform: 'linux',
      version: '3.7.0',
      role: 'pooled',
      capabilities: [],
      connectedAt: now,
      lastHeartbeatAt: now,
      maxConcurrentTurns: 12,
      reportedMaxConcurrentTurns: 8,
      maxConcurrentTurnsSource: 'server',
      queuedTurns: 3,
    });
    expect(info.maxConcurrentTurns).toBe(12);
    expect(info.reportedMaxConcurrentTurns).toBe(8);
    expect(info.maxConcurrentTurnsSource).toBe('server');
    expect(info.queuedTurns).toBe(3);

    expect(SetRunnerConcurrencyInputSchema.parse({ maxConcurrentTurns: 16 }).maxConcurrentTurns).toBe(16);
    expect(SetRunnerConcurrencyInputSchema.parse({ maxConcurrentTurns: null }).maxConcurrentTurns).toBeNull();
    expect(() => SetRunnerConcurrencyInputSchema.parse({ maxConcurrentTurns: 0 })).toThrow();
    expect(() => SetRunnerConcurrencyInputSchema.parse({ maxConcurrentTurns: 65 })).toThrow();
    expect(SetRunnerConcurrencyResponseSchema.parse({ runner: info }).runner.maxConcurrentTurns).toBe(12);

    const configMsg = ServerUpdateRunnerConfigMessageSchema.parse({
      type: 'update_runner_config',
      maxConcurrentTurns: 12,
    });
    expect(configMsg.maxConcurrentTurns).toBe(12);
    expect(ServerToRunnerMessageSchema.parse(configMsg).type).toBe('update_runner_config');
  });
});

describe('MCP server schemas', () => {
  it('reserves built-in server names and validates slug-safe names', () => {
    expect(RESERVED_MCP_SERVER_NAMES).toEqual([
      'playwright',
      'agentmesh-desktop',
      'agentmesh-memory',
      'agentmesh-skills',
      'agentmesh-ephemeral-db',
      'agentmesh-artifacts',
    ]);
    expect(validateMcpServerName('github-mcp')).toBe('github-mcp');
    expect(validateMcpServerName('  Sentry.IO  ')).toBe('sentry.io');
    expect(() => validateMcpServerName('playwright')).toThrow(/reserved/i);
    expect(() => validateMcpServerName('agentmesh-memory')).toThrow(/reserved/i);
    expect(() => validateMcpServerName('agentmesh-artifacts')).toThrow(/reserved/i);
    expect(() => validateMcpServerName('Not Valid')).toThrow();
    expect(() => validateMcpServerName('')).toThrow();

    expect(() =>
      CreateMcpServerInputSchema.parse({
        name: 'playwright',
        transport: 'stdio',
        command: 'npx',
      }),
    ).toThrow();
  });

  it('validates the per-turn artifact upload context', () => {
    expect(
      TurnArtifactContextSchema.parse({
        enabled: true,
        projectId: null,
        apiBaseUrl: null,
        turnToken: 'tok',
      }),
    ).toEqual({ enabled: true, projectId: null, apiBaseUrl: null, turnToken: 'tok' });
    expect(() =>
      TurnArtifactContextSchema.parse({
        enabled: true,
        projectId: '',
        apiBaseUrl: null,
        turnToken: 'tok',
      }),
    ).toThrow();
    // Dispatch turns may carry a scoped artifact context.
    const dispatch = ServerToRunnerMessageSchema.parse({
      type: 'dispatch_turn',
      requestId: 'req-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      worktreePath: '/workspaces/sessions/sess-1',
      harness: 'claude',
      accountId: 'acct-1',
      model: 'claude-sonnet',
      tier: 'medium',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'hello',
      attachmentPaths: [],
      artifactContext: {
        enabled: true,
        projectId: 'proj-1',
        apiBaseUrl: 'https://api.example.test',
        turnToken: 'tok',
      },
      homelabContextEnabled: false,
      homelabNamespaces: [],
    });
    expect(dispatch.type).toBe('dispatch_turn');
    expect('artifactContext' in dispatch).toBe(true);
  });

  it('validates remote URLs (http/https only)', () => {
    expect(validateMcpServerUrl('https://mcp.example.com/mcp')).toBe('https://mcp.example.com/mcp');
    expect(validateMcpServerUrl('http://localhost:8080/sse')).toBe('http://localhost:8080/sse');
    expect(() => validateMcpServerUrl('ftp://example.com')).toThrow(/http/i);
    expect(() => validateMcpServerUrl('not a url')).toThrow();

    expect(() =>
      CreateMcpServerInputSchema.parse({
        name: 'remote-tools',
        transport: 'http',
        url: 'ftp://example.com',
      }),
    ).toThrow();
    expect(() =>
      CreateMcpServerInputSchema.parse({
        name: 'remote-tools',
        transport: 'sse',
        url: 'https://mcp.example.com/sse',
      }),
    ).not.toThrow();
  });

  it('enforces stdio vs remote field exclusivity', () => {
    // stdio requires command, rejects url
    expect(() =>
      CreateMcpServerInputSchema.parse({ name: 'local', transport: 'stdio' }),
    ).toThrow();
    expect(() =>
      CreateMcpServerInputSchema.parse({
        name: 'local',
        transport: 'stdio',
        command: 'npx',
        url: 'https://example.com',
      }),
    ).toThrow();
    // remote requires url, rejects command
    expect(() =>
      CreateMcpServerInputSchema.parse({ name: 'remote', transport: 'http' }),
    ).toThrow();
    expect(() =>
      CreateMcpServerInputSchema.parse({
        name: 'remote',
        transport: 'http',
        url: 'https://example.com',
        command: 'npx',
      }),
    ).toThrow();
    // stdio rejects headers; remote rejects env
    expect(() =>
      CreateMcpServerInputSchema.parse({
        name: 'local',
        transport: 'stdio',
        command: 'npx',
        headers: [{ kind: 'header', key: 'Authorization', value: 'x' }],
      }),
    ).toThrow();
    expect(() =>
      CreateMcpServerInputSchema.parse({
        name: 'remote',
        transport: 'http',
        url: 'https://example.com',
        env: [{ kind: 'env', key: 'API_KEY', value: 'x' }],
      }),
    ).toThrow();
    // scope/projectId consistency
    expect(() =>
      CreateMcpServerInputSchema.parse({
        scope: 'project',
        name: 'local',
        transport: 'stdio',
        command: 'npx',
      }),
    ).toThrow();
    expect(() =>
      CreateMcpServerInputSchema.parse({
        scope: 'global',
        projectId: 'p1',
        name: 'local',
        transport: 'stdio',
        command: 'npx',
      }),
    ).toThrow();
    // valid global stdio server with env entries
    const created = CreateMcpServerInputSchema.parse({
      name: 'github-mcp',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: [{ kind: 'env', key: 'GITHUB_PERSONAL_ACCESS_TOKEN', value: 'tok' }],
    });
    expect(created.scope).toBe('global');
    expect(created.enabled).toBe(true);
    expect(created.allowInPlanMode).toBe(false);
    expect(created.env?.[0]?.isSecret).toBe(true);
  });

  it('validates update inputs (partial, entry kinds, duplicates)', () => {
    expect(() =>
      UpdateMcpServerInputSchema.parse({ enabled: false }),
    ).not.toThrow();
    expect(() =>
      UpdateMcpServerInputSchema.parse({ transport: 'stdio', command: 'npx', url: 'https://x.test' }),
    ).toThrow();
    expect(() =>
      UpdateMcpServerInputSchema.parse({
        env: [
          { kind: 'env', key: 'A', value: '1' },
          { kind: 'env', key: 'A' },
        ],
      }),
    ).toThrow(/duplicate/i);
    // secret value may be omitted on update (preserve ciphertext)
    expect(() =>
      UpdateMcpServerInputSchema.parse({
        headers: [{ kind: 'header', key: 'Authorization' }],
      }),
    ).not.toThrow();
  });

  it('round-trips MCP server DTOs and test results', () => {
    const dto = McpServerDtoSchema.parse({
      id: 'srv-1',
      scope: 'project',
      projectId: 'p1',
      name: 'github-mcp',
      description: '',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'server-github'],
      url: null,
      enabled: true,
      allowInPlanMode: false,
      env: [{ id: 'e1', kind: 'env', key: 'TOKEN', value: null, hasValue: true, isSecret: true }],
      headers: [],
      createdAt: '2026-12-21T00:00:00.000Z',
      updatedAt: '2026-12-21T00:00:00.000Z',
    });
    expect(dto.env[0]?.value).toBeNull();
    expect(dto.env[0]?.hasValue).toBe(true);

    const result = TestMcpServerResultSchema.parse({
      ok: true,
      latencyMs: 123,
      toolCount: 1,
      tools: [{ name: 'search_repos', description: 'Search' }],
      error: null,
    });
    expect(result.toolCount).toBe(1);
  });

  it('parses dispatch_turn mcpServers and test RPC messages through the unions', () => {
    const spec = TurnMcpServerSpecSchema.parse({
      name: 'github-mcp',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'server-github'],
      env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'tok' },
      allowInPlanMode: false,
    });
    const dispatch = ServerDispatchTurnMessageSchema.parse({
      type: 'dispatch_turn',
      requestId: 'req-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      worktreePath: '/tmp/wt',
      harness: 'claude',
      accountId: 'acct-1',
      model: 'model-x',
      tier: 'medium',
      phase: 'implement',
      mode: 'autopilot',
      prompt: 'hello',
      mcpServers: [spec],
    });
    expect(ServerToRunnerMessageSchema.parse(dispatch).type).toBe('dispatch_turn');

    const testReq = ServerTestMcpServerRequestMessageSchema.parse({
      type: 'test_mcp_server_request',
      requestId: 'req-2',
      spec,
      timeoutMs: 15000,
    });
    expect(ServerToRunnerMessageSchema.parse(testReq).type).toBe('test_mcp_server_request');

    const testResult = RunnerTestMcpServerResultMessageSchema.parse({
      type: 'test_mcp_server_result',
      requestId: 'req-2',
      ok: true,
      latencyMs: 90,
      toolCount: 2,
      tools: [{ name: 'a' }, { name: 'b', description: '' }],
    });
    expect(RunnerToServerMessageSchema.parse(testResult).type).toBe('test_mcp_server_result');
  });
});

describe('MCP key schemas', () => {
  it('exposes the amm_ prefix and the full scope enum', () => {
    expect(MCP_KEY_PREFIX).toBe('amm_');
    expect(MCP_KEY_SCOPES).toEqual([
      'memories:read',
      'memories:write',
      'memories:delete',
      'skills:read',
      'skills:write',
      'projects:read',
      'sessions:read',
      'sessions:plan',
      'sessions:write',
      'mcp_servers:read',
      'mcp_servers:write',
      'ephemeral_db:read',
      'ephemeral_db:write',
      'mcp:delegate',
    ]);
    expect(McpKeyScopeSchema.parse('sessions:plan')).toBe('sessions:plan');
    expect(McpKeyScopeSchema.parse('memories:read')).toBe('memories:read');
    expect(McpKeyScopeSchema.parse('ephemeral_db:read')).toBe('ephemeral_db:read');
    expect(McpKeyScopeSchema.parse('ephemeral_db:write')).toBe('ephemeral_db:write');
    expect(() => McpKeyScopeSchema.parse('memories:nuke')).toThrow();
  });

  it('maps permission presets to scope sets', () => {
    expect(mcpKeyPresetScopes('read_only')).toEqual([
      'memories:read',
      'skills:read',
      'projects:read',
      'sessions:read',
      'mcp_servers:read',
      'ephemeral_db:read',
    ]);
    expect(mcpKeyPresetScopes('agent')).toContain('memories:write');
    expect(mcpKeyPresetScopes('agent')).toContain('sessions:write');
    expect(mcpKeyPresetScopes('agent')).toContain('ephemeral_db:read');
    expect(mcpKeyPresetScopes('agent')).toContain('ephemeral_db:write');
    expect(mcpKeyPresetScopes('agent')).not.toContain('skills:write');
    expect(mcpKeyPresetScopes('planner')).toContain('sessions:plan');
    expect(mcpKeyPresetScopes('planner')).toContain('memories:write');
    expect(mcpKeyPresetScopes('planner')).toContain('ephemeral_db:read');
    expect(mcpKeyPresetScopes('planner')).not.toContain('sessions:write');
    expect(mcpKeyPresetScopes('planner')).not.toContain('ephemeral_db:write');
    // `full` intentionally excludes `mcp:delegate` (opt-in only, never implicit),
    // so it covers every scope except that one.
    expect(mcpKeyPresetScopes('full')).toHaveLength(MCP_KEY_SCOPES.length - 1);
    expect(mcpKeyPresetScopes('full')).not.toContain('mcp:delegate');
    expect(mcpKeyPresetScopes('custom')).toBeNull();

    expect(mcpKeyScopesToPreset([...MCP_KEY_PRESET_SCOPES.planner])).toBe('planner');
    expect(mcpKeyScopesToPreset([...MCP_KEY_PRESET_SCOPES.read_only])).toBe('read_only');
    expect(mcpKeyScopesToPreset([...MCP_KEY_PRESET_SCOPES.full])).toBe('full');
    expect(mcpKeyScopesToPreset(['memories:read'])).toBe('custom');
  });

  it('rejects empty scope lists on create and update', () => {
    expect(() => CreateMcpKeyInputSchema.parse({ name: 'No scopes', scopes: [] })).toThrow();
    expect(() => CreateMcpKeyInputSchema.parse({ name: 'Missing scopes' })).toThrow();
    expect(() => UpdateMcpKeyInputSchema.parse({ scopes: [] })).toThrow();
    expect(
      CreateMcpKeyInputSchema.parse({ name: 'Ok', scopes: ['memories:read'] }).scopes,
    ).toEqual(['memories:read']);
    expect(() =>
      CreateMcpKeyInputSchema.parse({ name: 'Ok', scopes: ['memories:read', 'bogus:scope'] }),
    ).toThrow();
  });
});

describe('runner update result RPC schemas', () => {
  it('parses RunnerLastUpdateResultSchema and RunnerHelloMessageSchema with lastUpdateResult', () => {
    const now = new Date().toISOString();
    const result = RunnerLastUpdateResultSchema.parse({
      status: 'rolled_back',
      targetVersion: '0.2.0',
      message: 'New binary exited early without acquiring lock',
      timestamp: now,
    });
    expect(result.status).toBe('rolled_back');

    const hello = RunnerHelloMessageSchema.parse({
      type: 'runner_hello',
      runnerId: 'win-runner-1',
      hostname: 'DESKTOP-TEST',
      platform: 'win32',
      version: '0.1.9',
      capabilities: [],
      lastUpdateResult: result,
      timestamp: now,
    });
    expect(hello.lastUpdateResult).toEqual(result);

    const clearMsg = ServerClearUpdateResultMessageSchema.parse({
      type: 'clear_update_result',
    });
    expect(clearMsg.type).toBe('clear_update_result');
    expect(ServerToRunnerMessageSchema.parse(clearMsg)).toEqual(clearMsg);
  });

  it('accepts optional execPath and stagedBinary on RunnerHelloMessageSchema and RunnerInfoSchema', () => {
    const now = new Date().toISOString();
    const baseHello = {
      type: 'runner_hello' as const,
      runnerId: 'win-runner-2',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.29.5',
      capabilities: [],
      timestamp: now,
    };
    const omittedHello = RunnerHelloMessageSchema.parse(baseHello);
    expect(omittedHello.execPath).toBeUndefined();
    expect(omittedHello.stagedBinary).toBeUndefined();

    const stagedHello = RunnerHelloMessageSchema.parse({
      ...baseHello,
      execPath: 'C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.new.exe',
      stagedBinary: true,
    });
    expect(stagedHello.execPath).toBe('C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.new.exe');
    expect(stagedHello.stagedBinary).toBe(true);

    const baseInfo = {
      runnerId: 'win-runner-2',
      hostname: 'CHRIS-DESKTOP',
      platform: 'win32',
      version: '3.29.5',
      role: 'local' as const,
      capabilities: [],
      connectedAt: now,
      lastHeartbeatAt: now,
    };
    const omittedInfo = RunnerInfoSchema.parse(baseInfo);
    expect(omittedInfo.execPath).toBeUndefined();
    expect(omittedInfo.stagedBinary).toBeUndefined();

    const stagedInfo = RunnerInfoSchema.parse({
      ...baseInfo,
      execPath: 'C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.new.exe',
      stagedBinary: true,
    });
    expect(stagedInfo.execPath).toBe('C:\\AgentMesh\\runner\\agentmesh-runner-win32-x64.new.exe');
    expect(stagedInfo.stagedBinary).toBe(true);
  });
});

describe('RunnerTargetSchema and runner-target helpers', () => {
  it('accepts the canonical Auto, pooled, and per-runner encodings', () => {
    expect(RunnerTargetSchema.parse('role:pooled')).toBe('role:pooled');
    expect(RunnerTargetSchema.parse('runner:chris-desktop')).toBe('runner:chris-desktop');
    // Surrounding whitespace is trimmed by the schema transform.
    expect(RunnerTargetSchema.parse('  runner:chris-desktop  ')).toBe('runner:chris-desktop');
    expect(RunnerTargetSchema.parse('runner:' + 'a'.repeat(193))).toBe(
      'runner:' + 'a'.repeat(193),
    );
  });

  it('rejects malformed targets, empty ids, whitespace, and control characters', () => {
    expect(() => RunnerTargetSchema.parse('')).toThrow();
    expect(() => RunnerTargetSchema.parse('   ')).toThrow();
    expect(() => RunnerTargetSchema.parse('role:local')).toThrow();
    expect(() => RunnerTargetSchema.parse('runner:')).toThrow();
    expect(() => RunnerTargetSchema.parse('runner:has space')).toThrow();
    expect(() => RunnerTargetSchema.parse('runner:tab\tid')).toThrow();
    expect(() => RunnerTargetSchema.parse('runner:ctrl\x00id')).toThrow();
    expect(() => RunnerTargetSchema.parse('device:chris-desktop')).toThrow();
    expect(() => RunnerTargetSchema.parse('runner:' + 'a'.repeat(194))).toThrow();
  });

  it('formatRunnerTarget builds the canonical runner:<id> encoding', () => {
    expect(formatRunnerTarget('chris-desktop')).toBe('runner:chris-desktop');
    expect(formatRunnerTarget('  win-godot-1 ')).toBe('runner:win-godot-1');
    expect(RunnerTargetSchema.parse(formatRunnerTarget('chris-desktop'))).toBe(
      'runner:chris-desktop',
    );
  });

  it('parseRunnerTarget normalizes raw values into a discriminated target', () => {
    expect(parseRunnerTarget(null)).toEqual({ kind: 'auto' });
    expect(parseRunnerTarget(undefined)).toEqual({ kind: 'auto' });
    expect(parseRunnerTarget('')).toEqual({ kind: 'auto' });
    expect(parseRunnerTarget('   ')).toEqual({ kind: 'auto' });
    expect(parseRunnerTarget(RUNNER_TARGET_POOLED)).toEqual({ kind: 'role', role: 'pooled' });
    expect(parseRunnerTarget('runner:chris-desktop')).toEqual({
      kind: 'runner',
      runnerId: 'chris-desktop',
    });
    expect(parseRunnerTarget('  runner:chris-desktop  ')).toEqual({
      kind: 'runner',
      runnerId: 'chris-desktop',
    });
    // Malformed legacy values degrade to Auto instead of throwing.
    expect(parseRunnerTarget('role:local')).toEqual({ kind: 'auto' });
    expect(parseRunnerTarget('runner:')).toEqual({ kind: 'auto' });
    expect(parseRunnerTarget('junk')).toEqual({ kind: 'auto' });
  });

  it('normalizeRunnerTarget collapses blanks to null and rejects invalid targets', () => {
    expect(normalizeRunnerTarget(null)).toBeNull();
    expect(normalizeRunnerTarget(undefined)).toBeNull();
    expect(normalizeRunnerTarget('')).toBeNull();
    expect(normalizeRunnerTarget('  ')).toBeNull();
    expect(normalizeRunnerTarget('role:pooled')).toBe('role:pooled');
    expect(normalizeRunnerTarget(' runner:chris-desktop ')).toBe('runner:chris-desktop');
    expect(() => normalizeRunnerTarget('role:local')).toThrow();
  });

  it('carries preferredRunner through project and session schemas', () => {
    const project = ProjectSchema.parse({
      id: 'p1',
      slug: 'p1',
      name: 'P1',
      description: '',
      icon: 'folder',
      color: '#fff',
      instructions: '',
      links: [],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(project.preferredRunner).toBeNull();

    expect(
      CreateProjectInputSchema.parse({ name: 'P1', preferredRunner: 'role:pooled' })
        .preferredRunner,
    ).toBe('role:pooled');
    expect(
      UpdateProjectInputSchema.parse({ preferredRunner: null }).preferredRunner,
    ).toBeNull();
    expect(() => CreateProjectInputSchema.parse({ preferredRunner: 'role:local' })).toThrow();

    const session = SessionSchema.parse({
      id: 's1',
      projectId: null,
      repoId: null,
      parentSessionId: null,
      title: 'S1',
      mode: 'autopilot',
      phase: 'implement',
      status: 'idle',
      worktreePath: '/w/s1',
      branchName: 'agentmesh/s1',
      homelabContextEnabled: false,
      computerUse: false,
      memoryEnabled: true,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    });
    expect(session.preferredRunner).toBeUndefined();
    expect(session.lastRunnerId).toBeUndefined();

    expect(CreateSessionInputSchema.parse({ preferredRunner: null }).preferredRunner).toBeNull();
    expect(() => CreateSessionInputSchema.parse({ preferredRunner: 'runner:' })).toThrow();
  });
});

describe('ShipPipelineDetails queue/coalesce metadata', () => {
  it('validates waiting_for_release state and per-repo release queue pointers', () => {
    const details = ShipPipelineDetailsSchema.parse({
      releaseWorkflowStatus: 'waiting_for_release',
      releaseQueuedBehindRunId: 'run-leader',
      releaseQueuedBehindTag: 'v1.9.0',
      releaseCoalescedIntoRunId: 'run-other',
      releaseCoalescedFromRunIds: ['run-a', 'run-b'],
    });

    expect(details.releaseWorkflowStatus).toBe('waiting_for_release');
    expect(details.releaseQueuedBehindRunId).toBe('run-leader');
    expect(details.releaseQueuedBehindTag).toBe('v1.9.0');
    expect(details.releaseCoalescedIntoRunId).toBe('run-other');
    expect(details.releaseCoalescedFromRunIds).toEqual(['run-a', 'run-b']);
  });

  it('accepts null queue pointers and defaults them when omitted', () => {
    const withNulls = ShipPipelineDetailsSchema.parse({
      releaseQueuedBehindRunId: null,
      releaseQueuedBehindTag: null,
      releaseCoalescedIntoRunId: null,
    });
    expect(withNulls.releaseQueuedBehindRunId).toBeNull();
    expect(withNulls.releaseCoalescedFromRunIds).toBeUndefined();

    const minimal = ShipPipelineDetailsSchema.parse({});
    expect(minimal.releaseQueuedBehindRunId).toBeUndefined();
    expect(minimal.releaseCoalescedFromRunIds).toBeUndefined();
  });
});

describe('EphemeralDbEnvVarSchema', () => {
  it('allows safe test database env var names', () => {
    expect(EphemeralDbEnvVarSchema.parse('TEST_DATABASE_URL')).toBe('TEST_DATABASE_URL');
    expect(EphemeralDbEnvVarSchema.parse('TEST_POSTGRES_CONNECTION_STRING')).toBe(
      'TEST_POSTGRES_CONNECTION_STRING',
    );
    expect(EphemeralDbEnvVarSchema.parse('BUDGET_TEST_DB_URL')).toBe('BUDGET_TEST_DB_URL');
    expect(
      CreateProjectInputSchema.parse({ name: 'Budget', ephemeralDbEnvVar: 'APP_TEST_PG_URL' })
        .ephemeralDbEnvVar,
    ).toBe('APP_TEST_PG_URL');
  });

  it('blocks DATABASE_URL and sensitive/runtime env vars', () => {
    const blocked = [
      'DATABASE_URL',
      'PATH',
      'HOME',
      'LD_PRELOAD',
      'LD_CUSTOM',
      'DYLD_INSERT_LIBRARIES',
      'NODE_OPTIONS',
      'NODE_ENV',
      'RUNNER_TOKEN',
      'RUNNER_SHARED_SECRET',
      'AGENTMESH_INTERNAL_KEY',
      'EPHEMERAL_PG_ADMIN_URL',
      'GITHUB_TOKEN',
      'GIT_SSH_COMMAND',
      'GIT_CONFIG_COUNT',
      'OPENAI_API_KEY',
      'lowercase_var',
    ];
    for (const name of blocked) {
      expect(isAllowedEphemeralDbEnvVar(name), `expected ${name} to be blocked`).toBe(false);
      expect(() => EphemeralDbEnvVarSchema.parse(name)).toThrow();
      expect(() => CreateProjectInputSchema.parse({ name: 'Bad', ephemeralDbEnvVar: name })).toThrow();
      expect(() => UpdateProjectInputSchema.parse({ ephemeralDbEnvVar: name })).toThrow();
    }
  });
});
