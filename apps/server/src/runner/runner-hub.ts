import { randomUUID } from 'node:crypto';
import { RunnerToServerMessageSchema } from '@agentmesh/shared';
import type {
  CliHarnessAuthStatus,
  CompanionAuthStatus,
  CompanionProbeSpec,
  DiscoveredModel,
  HarnessType,
  ProviderHealthProbeTarget,
  ProviderHealthReportItem,
  ProviderQuotaProbeTarget,
  ProviderQuotaSnapshot,
  RunnerCapability,
  RunnerToServerMessage,
  RunnerTurnEvent,
  ServerToRunnerMessage,
  SkillInfo,
} from '@agentmesh/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import type { QuotaHealthTracker } from '../routing/quota-health.js';
import { verifyRunnerSecret } from '../security/auth.js';
import type { SessionEventBus } from '../sessions/event-bus.js';

export type RunnerTurnResultMessage = Extract<RunnerToServerMessage, { type: 'turn_result' }>;
export type RunnerDiffResultMessage = Extract<RunnerToServerMessage, { type: 'diff_result' }>;
export type RunnerCommandResultMessage = Extract<RunnerToServerMessage, { type: 'command_result' }>;
export type RunnerWorktreeGcResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'worktree_gc_result' }
>;
export type RunnerTerminalOutputMessage = Extract<
  RunnerToServerMessage,
  { type: 'terminal_output' }
>;
export type RunnerTerminalExitMessage = Extract<RunnerToServerMessage, { type: 'terminal_exit' }>;
export type RunnerCliAuthStatusResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'cli_auth_status_result' }
>;
export type RunnerInstallCompanionResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'install_companion_result' }
>;
export type RunnerDiscoverModelsResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'discover_models_result' }
>;
export type RunnerProviderQuotaResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'provider_quota_result' }
>;
export type RunnerListSkillsResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'list_skills_result' }
>;
export type RunnerBranchPreparedResultMessage = Extract<
  RunnerToServerMessage,
  { type: 'branch_prepared_result' }
>;

export type ServerDispatchTurnInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'dispatch_turn' }>,
  'type' | 'requestId'
>;
export type ServerRequestDiffInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'request_diff' }>,
  'type' | 'requestId'
>;
export type ServerRequestShipActionInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'request_ship_action' }>,
  'type' | 'requestId'
>;
export type ServerRequestWorktreeCleanupInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'request_worktree_cleanup' }>,
  'type' | 'requestId'
>;
export type ServerPrepareBranchInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'prepare_branch' }>,
  'type' | 'requestId'
>;
export type ServerTerminalOpenInput = Omit<
  Extract<ServerToRunnerMessage, { type: 'terminal_open' }>,
  'type' | 'requestId' | 'cols' | 'rows'
> & {
  cols?: number;
  rows?: number;
};

export interface RunnerConnectionInfo {
  runnerId: string;
  hostname: string;
  platform: string;
  version: string;
  capabilities: RunnerCapability[];
  activeTurnIds: string[];
  connectedAt: string;
  lastHeartbeatAt: string;
  cpuLoad?: number;
  freeMemoryMb?: number;
  diskFreeMb?: number;
}

export type TerminalStreamEvent =
  | { type: 'output'; terminalId: string; sessionId: string; data: string }
  | {
      type: 'exit';
      terminalId: string;
      sessionId: string;
      exitCode?: number | null;
      signal?: string | null;
    };

export type TerminalEventListener = (event: TerminalStreamEvent) => void;

export interface DispatchTurnOptions {
  timeoutMs?: number;
  onEvent?: (event: RunnerTurnEvent) => void | Promise<void>;
}

export interface RunnerDispatcher {
  listRunners(): RunnerConnectionInfo[];
  hasOnlineRunner(harness?: HarnessType): boolean;
  dispatchTurn(
    input: ServerDispatchTurnInput,
    options?: DispatchTurnOptions,
  ): Promise<RunnerTurnResultMessage>;
  cancelTurn(params: { sessionId: string; turnId: string; reason?: string }): Promise<boolean>;
  requestDiff(input: ServerRequestDiffInput, timeoutMs?: number): Promise<RunnerDiffResultMessage>;
  requestShipAction(
    input: ServerRequestShipActionInput,
    timeoutMs?: number,
  ): Promise<RunnerCommandResultMessage>;
  requestWorktreeCleanup(
    input: ServerRequestWorktreeCleanupInput,
    timeoutMs?: number,
  ): Promise<RunnerWorktreeGcResultMessage>;
  requestCliAuthStatus?(params?: {
    harnesses?: HarnessType[];
    cliProfile?: string;
    companions?: CompanionProbeSpec[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    statuses: CliHarnessAuthStatus[];
    companion?: CompanionAuthStatus | null;
    companions?: CompanionAuthStatus[];
    error?: string | null;
  }>;
  syncCompanions?(companions: CompanionProbeSpec[], runnerId?: string): void;
  syncProviderProbes?(targets: ProviderHealthProbeTarget[], runnerId?: string): void;
  installCompanion?(params: {
    companionId: string;
    name: string;
    binary: string;
    installCommand: string;
    stateDirs?: string[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    companionId: string;
    ok: boolean;
    exitCode: number;
    output: string;
    error?: string | null;
  }>;
  discoverModels?(params: {
    harness: HarnessType;
    cliProfile?: string;
    baseUrl?: string | null;
    apiKey?: string;
    modelsCommand?: string[];
    companionName?: string;
    companionLinked?: boolean;
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    harness: HarnessType;
    models: DiscoveredModel[];
    requiresAuth: boolean;
    detail?: string | null;
    error?: string | null;
  }>;
  requestProviderQuotas?(params: {
    targets: ProviderQuotaProbeTarget[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{ snapshots: ProviderQuotaSnapshot[]; error?: string | null }>;
  listSkills?(params?: {
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    skills: SkillInfo[];
    error?: string | null;
  }>;
  prepareBranch?(
    input: ServerPrepareBranchInput,
    timeoutMs?: number,
  ): Promise<RunnerBranchPreparedResultMessage>;
}

export class RunnerUnavailableError extends Error {
  readonly code = 'companion_offline';
  readonly httpStatus = 503;

  constructor(message = 'No online runner available') {
    super(message);
    this.name = 'RunnerUnavailableError';
  }
}

export class RunnerRpcTimeoutError extends Error {
  readonly code = 'service_unavailable';
  readonly httpStatus = 504;

  constructor(message: string) {
    super(message);
    this.name = 'RunnerRpcTimeoutError';
  }
}

interface ConnectedRunner {
  info: RunnerConnectionInfo;
  socket: WebSocket;
  activeTurns: Set<string>;
}

interface PendingRpc<T> {
  runnerId: string;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  turnId?: string;
}

export interface ServerStructuredLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface RunnerHubOptions {
  runnerSharedSecret?: string;
  eventBus?: SessionEventBus;
  quotaHealth?: QuotaHealthTracker;
  onProviderHealthReports?: (
    runnerId: string,
    reports: ProviderHealthReportItem[],
  ) => Promise<void> | void;
  onRunnerConnected?: (runnerId: string) => Promise<void> | void;
  defaultTurnTimeoutMs?: number;
  defaultRpcTimeoutMs?: number;
  logger?: ServerStructuredLogger;
}

const WS_OPEN = 1;

function extractRunnerSecret(request: FastifyRequest): string | undefined {
  const headerSecret = request.headers['x-runner-secret'];
  if (typeof headerSecret === 'string' && headerSecret.trim().length > 0) {
    return headerSecret.trim();
  }

  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]?.trim()) {
      return match[1].trim();
    }
  }

  const query = request.query as Record<string, unknown> | undefined;
  const querySecret = query?.['secret'];
  if (typeof querySecret === 'string' && querySecret.trim().length > 0) {
    return querySecret.trim();
  }

  return undefined;
}

export class RunnerHub implements RunnerDispatcher {
  private readonly runners = new Map<string, ConnectedRunner>();
  private readonly pendingTurnResults = new Map<string, PendingRpc<RunnerTurnResultMessage>>();
  private readonly pendingDiffResults = new Map<string, PendingRpc<RunnerDiffResultMessage>>();
  private readonly pendingCommandResults = new Map<string, PendingRpc<RunnerCommandResultMessage>>();
  private readonly pendingWorktreeGcResults = new Map<
    string,
    PendingRpc<RunnerWorktreeGcResultMessage>
  >();
  private readonly pendingCliAuthStatus = new Map<
    string,
    PendingRpc<RunnerCliAuthStatusResultMessage>
  >();
  private readonly pendingDiscoverModels = new Map<
    string,
    PendingRpc<RunnerDiscoverModelsResultMessage>
  >();
  private readonly pendingProviderQuotas = new Map<
    string,
    PendingRpc<RunnerProviderQuotaResultMessage>
  >();
  private readonly pendingListSkills = new Map<
    string,
    PendingRpc<RunnerListSkillsResultMessage>
  >();
  private readonly pendingBranchPrepared = new Map<
    string,
    PendingRpc<RunnerBranchPreparedResultMessage>
  >();
  private readonly pendingInstallCompanion = new Map<
    string,
    PendingRpc<RunnerInstallCompanionResultMessage>
  >();
  private readonly turnEventListeners = new Map<
    string,
    (event: RunnerTurnEvent) => void | Promise<void>
  >();
  private readonly turnRunnerMap = new Map<string, string>();
  private readonly terminalRunnerMap = new Map<string, string>();
  private readonly terminalListeners = new Map<string, Set<TerminalEventListener>>();

  private readonly runnerSharedSecret?: string;
  private readonly eventBus?: SessionEventBus;
  private readonly quotaHealth?: QuotaHealthTracker;
  private readonly onProviderHealthReports?: RunnerHubOptions['onProviderHealthReports'];
  private onRunnerConnected?: RunnerHubOptions['onRunnerConnected'];
  private readonly defaultTurnTimeoutMs: number;
  private readonly defaultRpcTimeoutMs: number;
  private readonly logger?: ServerStructuredLogger;
  private readonly lastLoggedProviderStates = new Map<string, string>();

  constructor(options: RunnerHubOptions = {}) {
    this.runnerSharedSecret = options.runnerSharedSecret;
    this.eventBus = options.eventBus;
    this.quotaHealth = options.quotaHealth;
    this.onProviderHealthReports = options.onProviderHealthReports;
    this.onRunnerConnected = options.onRunnerConnected;
    this.defaultTurnTimeoutMs = options.defaultTurnTimeoutMs ?? 30 * 60 * 1000;
    this.defaultRpcTimeoutMs = options.defaultRpcTimeoutMs ?? 30_000;
    this.logger = options.logger;
  }

  setOnRunnerConnected(handler: RunnerHubOptions['onRunnerConnected']): void {
    this.onRunnerConnected = handler;
  }

  /**
   * Registers the `/ws/runner` Fastify WebSocket endpoint and `/api/runners` inspection route.
   */
  registerRoutes(app: FastifyInstance): void {
    app.get('/ws/runner', { websocket: true }, (socket, request) => {
      const providedSecret = extractRunnerSecret(request);
      if (!verifyRunnerSecret(providedSecret, this.runnerSharedSecret)) {
        socket.close(4401, 'Unauthorized runner secret');
        return;
      }

      this.attachSocket(socket);
    });

    app.get('/api/runners', async () => ({
      runners: this.listRunners(),
    }));
  }

  /**
   * Attaches a newly authenticated runner WebSocket connection.
   */
  attachSocket(socket: WebSocket): void {
    let boundRunnerId: string | null = null;

    socket.on('message', (rawData) => {
      let json: unknown;
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        json = JSON.parse(text);
      } catch {
        return;
      }

      const parsed = RunnerToServerMessageSchema.safeParse(json);
      if (!parsed.success) {
        return;
      }

      const message = parsed.data;
      if (message.type === 'runner_hello') {
        boundRunnerId = message.runnerId;
      }
      this.handleMessage(socket, message, boundRunnerId);
    });

    const cleanup = () => {
      if (boundRunnerId) {
        this.handleRunnerDisconnect(boundRunnerId, socket);
      }
    };

    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private handleMessage(
    socket: WebSocket,
    message: RunnerToServerMessage,
    boundRunnerId: string | null,
  ): void {
    switch (message.type) {
      case 'runner_hello': {
        const nowIso = new Date().toISOString();
        const existing = this.runners.get(message.runnerId);
        if (existing && existing.socket !== socket && existing.socket.readyState === WS_OPEN) {
          try {
            existing.socket.close(1000, 'Replaced by new connection');
          } catch {
            // ignore
          }
        }
        const activeTurns = new Set(message.activeTurnIds);
        this.runners.set(message.runnerId, {
          socket,
          activeTurns,
          info: {
            runnerId: message.runnerId,
            hostname: message.hostname,
            platform: message.platform,
            version: message.version,
            capabilities: message.capabilities,
            activeTurnIds: Array.from(activeTurns),
            connectedAt: nowIso,
            lastHeartbeatAt: nowIso,
          },
        });
        if (this.onRunnerConnected) {
          void Promise.resolve(this.onRunnerConnected(message.runnerId)).catch(() => {
            // ignore connect hook errors
          });
        }
        break;
      }

      case 'runner_heartbeat': {
        const runner = this.runners.get(message.runnerId);
        if (!runner) return;
        runner.activeTurns = new Set(message.activeTurnIds);
        runner.info.activeTurnIds = Array.from(runner.activeTurns);
        runner.info.lastHeartbeatAt = new Date().toISOString();
        runner.info.cpuLoad = message.cpuLoad;
        runner.info.freeMemoryMb = message.freeMemoryMb;
        runner.info.diskFreeMb = message.diskFreeMb;
        break;
      }

      case 'turn_event': {
        const listener = this.turnEventListeners.get(message.event.turnId);
        if (listener) {
          void Promise.resolve(listener(message.event));
        } else if (this.eventBus) {
          this.eventBus.publish(message.event.sessionId, message.event);
        }
        break;
      }

      case 'turn_result': {
        const pending = this.pendingTurnResults.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingTurnResults.delete(message.requestId);
          this.turnEventListeners.delete(message.turnId);
          this.turnRunnerMap.delete(message.turnId);
          const runner = this.runners.get(pending.runnerId);
          if (runner) {
            runner.activeTurns.delete(message.turnId);
            runner.info.activeTurnIds = Array.from(runner.activeTurns);
          }
          pending.resolve(message);
        }
        break;
      }

      case 'diff_result': {
        const pending = this.pendingDiffResults.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingDiffResults.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'command_result': {
        const pending = this.pendingCommandResults.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCommandResults.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'worktree_gc_result': {
        const pending = this.pendingWorktreeGcResults.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingWorktreeGcResults.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'provider_health_report': {
        const runnerId = message.runnerId || boundRunnerId || 'unknown';
        if (this.quotaHealth) {
          void (async () => {
            for (const report of message.reports) {
              const updated = await this.quotaHealth!.applyRunnerHealthReport(report);
              for (const provider of updated) {
                const stateKey = `${provider.healthState}:${provider.lastError ?? ''}`;
                const prevKey = this.lastLoggedProviderStates.get(provider.id);
                if (prevKey !== stateKey) {
                  this.lastLoggedProviderStates.set(provider.id, stateKey);
                  const payload = {
                    event: 'provider_health_transition',
                    runnerId,
                    providerId: provider.id,
                    providerName: provider.name,
                    harness: provider.harnessType,
                    baseUrl: provider.baseUrl,
                    healthState: provider.healthState,
                    cooldownUntil: provider.cooldownUntil,
                    lastError: provider.lastError,
                  };
                  if (provider.healthState === 'healthy') {
                    this.logger?.info(payload, 'provider_health_transition');
                  } else {
                    this.logger?.warn(payload, 'provider_health_transition');
                  }
                }
              }
            }
          })();
        }
        if (this.onProviderHealthReports) {
          void Promise.resolve(this.onProviderHealthReports(runnerId, message.reports));
        }
        break;
      }

      case 'terminal_output': {
        this.emitTerminalEvent(message.terminalId, {
          type: 'output',
          terminalId: message.terminalId,
          sessionId: message.sessionId,
          data: message.data,
        });
        break;
      }

      case 'terminal_exit': {
        this.terminalRunnerMap.delete(message.terminalId);
        this.emitTerminalEvent(message.terminalId, {
          type: 'exit',
          terminalId: message.terminalId,
          sessionId: message.sessionId,
          exitCode: message.exitCode,
          signal: message.signal,
        });
        break;
      }

      case 'cli_auth_status_result': {
        const pending = this.pendingCliAuthStatus.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingCliAuthStatus.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'discover_models_result': {
        const pending = this.pendingDiscoverModels.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingDiscoverModels.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'provider_quota_result': {
        const pending = this.pendingProviderQuotas.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingProviderQuotas.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'list_skills_result': {
        const pending = this.pendingListSkills.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingListSkills.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'branch_prepared_result': {
        const pending = this.pendingBranchPrepared.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingBranchPrepared.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }

      case 'install_companion_result': {
        const pending = this.pendingInstallCompanion.get(message.requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingInstallCompanion.delete(message.requestId);
          pending.resolve(message);
        }
        break;
      }
    }
  }

  private handleRunnerDisconnect(runnerId: string, socket: WebSocket): void {
    const existing = this.runners.get(runnerId);
    if (!existing || existing.socket !== socket) return;

    this.runners.delete(runnerId);
    const disconnectError = new RunnerUnavailableError(
      `Runner "${runnerId}" disconnected unexpectedly`,
    );

    const rejectMap = <T>(map: Map<string, PendingRpc<T>>) => {
      for (const [reqId, pending] of map.entries()) {
        if (pending.runnerId === runnerId) {
          clearTimeout(pending.timer);
          map.delete(reqId);
          if (pending.turnId) {
            this.turnEventListeners.delete(pending.turnId);
            this.turnRunnerMap.delete(pending.turnId);
          }
          pending.reject(disconnectError);
        }
      }
    };

    rejectMap(this.pendingTurnResults);
    rejectMap(this.pendingDiffResults);
    rejectMap(this.pendingCommandResults);
    rejectMap(this.pendingWorktreeGcResults);
    rejectMap(this.pendingCliAuthStatus);
    rejectMap(this.pendingDiscoverModels);
    rejectMap(this.pendingProviderQuotas);
    rejectMap(this.pendingListSkills);
    rejectMap(this.pendingBranchPrepared);
    rejectMap(this.pendingInstallCompanion);

    for (const [terminalId, mappedRunnerId] of this.terminalRunnerMap.entries()) {
      if (mappedRunnerId === runnerId) {
        this.terminalRunnerMap.delete(terminalId);
        this.emitTerminalEvent(terminalId, {
          type: 'exit',
          terminalId,
          sessionId: '',
          exitCode: null,
          signal: 'RUNNER_DISCONNECTED',
        });
      }
    }
  }

  listRunners(): RunnerConnectionInfo[] {
    return Array.from(this.runners.values()).map((r) => ({
      ...r.info,
      activeTurnIds: Array.from(r.activeTurns),
    }));
  }

  hasOnlineRunner(harness?: HarnessType): boolean {
    return this.selectLeastLoadedRunner(harness) !== null;
  }

  selectLeastLoadedRunner(harness?: HarnessType): ConnectedRunner | null {
    const candidates: ConnectedRunner[] = [];

    for (const runner of this.runners.values()) {
      if (runner.socket.readyState !== WS_OPEN) continue;

      if (harness && runner.info.capabilities.length > 0) {
        const cap = runner.info.capabilities.find((c) => c.harness === harness);
        if (!cap || !cap.available) continue;
      }

      candidates.push(runner);
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const turnDiff = a.activeTurns.size - b.activeTurns.size;
      if (turnDiff !== 0) return turnDiff;
      const cpuA = a.info.cpuLoad ?? 0;
      const cpuB = b.info.cpuLoad ?? 0;
      return cpuA - cpuB;
    });

    return candidates[0] ?? null;
  }

  private sendToRunner(runner: ConnectedRunner, payload: ServerToRunnerMessage): void {
    if (runner.socket.readyState !== WS_OPEN) {
      throw new RunnerUnavailableError(`Runner "${runner.info.runnerId}" socket is not open`);
    }
    runner.socket.send(JSON.stringify(payload));
  }

  async dispatchTurn(
    input: ServerDispatchTurnInput,
    options: DispatchTurnOptions = {},
  ): Promise<RunnerTurnResultMessage> {
    const runner = this.selectLeastLoadedRunner(input.harness);
    if (!runner) {
      throw new RunnerUnavailableError(
        `No online runner supports harness "${input.harness}"`,
      );
    }

    const requestId = randomUUID();
    const timeoutMs = options.timeoutMs ?? input.timeoutMs ?? this.defaultTurnTimeoutMs;

    if (options.onEvent) {
      this.turnEventListeners.set(input.turnId, options.onEvent);
    }
    this.turnRunnerMap.set(input.turnId, runner.info.runnerId);
    runner.activeTurns.add(input.turnId);
    runner.info.activeTurnIds = Array.from(runner.activeTurns);

    return new Promise<RunnerTurnResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingTurnResults.delete(requestId);
        this.turnEventListeners.delete(input.turnId);
        this.turnRunnerMap.delete(input.turnId);
        runner.activeTurns.delete(input.turnId);
        runner.info.activeTurnIds = Array.from(runner.activeTurns);
        reject(new RunnerRpcTimeoutError(`Turn ${input.turnId} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingTurnResults.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
        turnId: input.turnId,
      });

      try {
        this.sendToRunner(runner, {
          ...input,
          type: 'dispatch_turn',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingTurnResults.delete(requestId);
        this.turnEventListeners.delete(input.turnId);
        this.turnRunnerMap.delete(input.turnId);
        runner.activeTurns.delete(input.turnId);
        runner.info.activeTurnIds = Array.from(runner.activeTurns);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async cancelTurn(params: {
    sessionId: string;
    turnId: string;
    reason?: string;
  }): Promise<boolean> {
    const runnerId = this.turnRunnerMap.get(params.turnId);
    const runner = runnerId
      ? this.runners.get(runnerId)
      : this.selectLeastLoadedRunner();
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      return false;
    }

    this.sendToRunner(runner, {
      type: 'cancel_turn',
      requestId: randomUUID(),
      sessionId: params.sessionId,
      turnId: params.turnId,
      reason: params.reason,
    });
    return true;
  }

  async requestDiff(
    input: ServerRequestDiffInput,
    timeoutMs: number = this.defaultRpcTimeoutMs,
  ): Promise<RunnerDiffResultMessage> {
    const runner = this.selectLeastLoadedRunner();
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for diff request');
    }

    const requestId = randomUUID();
    return new Promise<RunnerDiffResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDiffResults.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Diff request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingDiffResults.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          ...input,
          type: 'request_diff',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingDiffResults.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async requestShipAction(
    input: ServerRequestShipActionInput,
    timeoutMs: number = 120_000,
  ): Promise<RunnerCommandResultMessage> {
    const runner = this.selectLeastLoadedRunner();
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for ship action');
    }

    const requestId = randomUUID();
    return new Promise<RunnerCommandResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCommandResults.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Ship action "${input.action}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingCommandResults.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          ...input,
          type: 'request_ship_action',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingCommandResults.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async requestWorktreeCleanup(
    input: ServerRequestWorktreeCleanupInput,
    timeoutMs: number = this.defaultRpcTimeoutMs,
  ): Promise<RunnerWorktreeGcResultMessage> {
    const runner = this.selectLeastLoadedRunner();
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for worktree cleanup');
    }

    const requestId = randomUUID();
    return new Promise<RunnerWorktreeGcResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingWorktreeGcResults.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Worktree cleanup timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingWorktreeGcResults.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          ...input,
          type: 'request_worktree_cleanup',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingWorktreeGcResults.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private resolveRunner(runnerId?: string, harness?: HarnessType): ConnectedRunner | null {
    if (runnerId) {
      const specific = this.runners.get(runnerId);
      if (specific && specific.socket.readyState === WS_OPEN) {
        return specific;
      }
      return null;
    }
    return this.selectLeastLoadedRunner(harness);
  }

  async requestCliAuthStatus(
    params: {
      harnesses?: HarnessType[];
      cliProfile?: string;
      companions?: CompanionProbeSpec[];
      runnerId?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<{
    statuses: CliHarnessAuthStatus[];
    companion?: CompanionAuthStatus | null;
    companions: CompanionAuthStatus[];
    error?: string | null;
  }> {
    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for CLI auth status');
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? this.defaultRpcTimeoutMs;

    const result = await new Promise<RunnerCliAuthStatusResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCliAuthStatus.delete(requestId);
        reject(new RunnerRpcTimeoutError(`CLI auth status request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingCliAuthStatus.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'cli_auth_status_request',
          requestId,
          ...(params.harnesses ? { harnesses: params.harnesses } : {}),
          ...(params.cliProfile ? { cliProfile: params.cliProfile } : {}),
          ...(params.companions ? { companions: params.companions } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingCliAuthStatus.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    const companions =
      result.companions && result.companions.length > 0
        ? result.companions
        : result.companion
          ? [result.companion]
          : [];

    return {
      statuses: result.statuses,
      companion: result.companion ?? companions[0] ?? null,
      companions,
      error: result.error ?? null,
    };
  }

  syncCompanions(companions: CompanionProbeSpec[], runnerId?: string): void {
    const targets = runnerId
      ? (() => {
          const single = this.resolveRunner(runnerId);
          return single ? [single] : [];
        })()
      : Array.from(this.runners.values()).filter((r) => r.socket.readyState === WS_OPEN);

    for (const runner of targets) {
      try {
        this.sendToRunner(runner, {
          type: 'sync_companions',
          companions,
        });
      } catch {
        // ignore send errors to closing sockets
      }
    }
  }

  syncProviderProbes(probeTargets: ProviderHealthProbeTarget[], runnerId?: string): void {
    const runners = runnerId
      ? (() => {
          const single = this.resolveRunner(runnerId);
          return single ? [single] : [];
        })()
      : Array.from(this.runners.values()).filter((r) => r.socket.readyState === WS_OPEN);

    for (const runner of runners) {
      try {
        this.sendToRunner(runner, {
          type: 'sync_provider_probes',
          targets: probeTargets,
        });
      } catch {
        // ignore send errors to closing sockets
      }
    }
  }

  async installCompanion(params: {
    companionId: string;
    name: string;
    binary: string;
    installCommand: string;
    stateDirs?: string[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    companionId: string;
    ok: boolean;
    exitCode: number;
    output: string;
    error?: string | null;
  }> {
    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available to install companion');
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? 120_000;

    const result = await new Promise<RunnerInstallCompanionResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingInstallCompanion.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Companion install timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingInstallCompanion.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'install_companion',
          requestId,
          companionId: params.companionId,
          name: params.name,
          binary: params.binary,
          installCommand: params.installCommand,
          stateDirs: params.stateDirs ?? [],
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingInstallCompanion.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return {
      companionId: result.companionId,
      ok: result.ok,
      exitCode: result.exitCode,
      output: result.output,
      error: result.error ?? null,
    };
  }

  async discoverModels(params: {
    harness: HarnessType;
    cliProfile?: string;
    baseUrl?: string | null;
    apiKey?: string;
    modelsCommand?: string[];
    companionName?: string;
    companionLinked?: boolean;
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{
    harness: HarnessType;
    models: DiscoveredModel[];
    requiresAuth: boolean;
    detail?: string | null;
    error?: string | null;
  }> {
    const runner = params.runnerId
      ? this.resolveRunner(params.runnerId)
      : (this.selectLeastLoadedRunner(params.harness) ?? this.selectLeastLoadedRunner());
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for model discovery');
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? this.defaultRpcTimeoutMs;

    const result = await new Promise<RunnerDiscoverModelsResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingDiscoverModels.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Model discovery timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingDiscoverModels.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'discover_models_request',
          requestId,
          harness: params.harness,
          ...(params.cliProfile ? { cliProfile: params.cliProfile } : {}),
          ...(params.baseUrl !== undefined ? { baseUrl: params.baseUrl } : {}),
          ...(params.apiKey ? { apiKey: params.apiKey } : {}),
          ...(params.modelsCommand && params.modelsCommand.length > 0
            ? { modelsCommand: params.modelsCommand }
            : {}),
          ...(params.companionName ? { companionName: params.companionName } : {}),
          ...(params.companionLinked !== undefined
            ? { companionLinked: params.companionLinked }
            : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingDiscoverModels.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return {
      harness: result.harness,
      models: result.models,
      requiresAuth: result.requiresAuth,
      detail: result.detail ?? null,
      error: result.error ?? null,
    };
  }

  async requestProviderQuotas(params: {
    targets: ProviderQuotaProbeTarget[];
    runnerId?: string;
    timeoutMs?: number;
  }): Promise<{ snapshots: ProviderQuotaSnapshot[]; error?: string | null }> {
    if (params.targets.length === 0) {
      return { snapshots: [], error: null };
    }

    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for provider quota probe');
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? this.defaultRpcTimeoutMs;

    const result = await new Promise<RunnerProviderQuotaResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingProviderQuotas.delete(requestId);
        reject(new RunnerRpcTimeoutError(`Provider quota request timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingProviderQuotas.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'provider_quota_request',
          requestId,
          targets: params.targets,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingProviderQuotas.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return {
      snapshots: result.snapshots,
      error: result.error ?? null,
    };
  }

  async listSkills(
    params: {
      runnerId?: string;
      timeoutMs?: number;
    } = {},
  ): Promise<{
    skills: SkillInfo[];
    error?: string | null;
  }> {
    const runner = this.resolveRunner(params.runnerId);
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available for skill discovery');
    }

    const requestId = randomUUID();
    const timeoutMs = params.timeoutMs ?? this.defaultRpcTimeoutMs;

    const result = await new Promise<RunnerListSkillsResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingListSkills.delete(requestId);
        reject(new RunnerRpcTimeoutError(`List skills timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingListSkills.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          type: 'list_skills_request',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingListSkills.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });

    return {
      skills: result.skills,
      error: result.error ?? null,
    };
  }

  async prepareBranch(
    input: ServerPrepareBranchInput,
    timeoutMs: number = 120_000,
  ): Promise<RunnerBranchPreparedResultMessage> {
    const runner = this.selectLeastLoadedRunner();
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available to prepare follow-up branch');
    }

    const requestId = randomUUID();
    return new Promise<RunnerBranchPreparedResultMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBranchPrepared.delete(requestId);
        reject(new RunnerRpcTimeoutError(`prepare_branch timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pendingBranchPrepared.set(requestId, {
        runnerId: runner.info.runnerId,
        resolve,
        reject,
        timer,
      });

      try {
        this.sendToRunner(runner, {
          ...input,
          type: 'prepare_branch',
          requestId,
        });
      } catch (err) {
        clearTimeout(timer);
        this.pendingBranchPrepared.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  openTerminal(input: ServerTerminalOpenInput): string {
    const runner = input.cliLoginHarness
      ? (this.selectLeastLoadedRunner(input.cliLoginHarness) ?? this.selectLeastLoadedRunner())
      : this.selectLeastLoadedRunner();
    if (!runner) {
      throw new RunnerUnavailableError('No online runner available to open terminal');
    }

    this.terminalRunnerMap.set(input.terminalId, runner.info.runnerId);
    this.sendToRunner(runner, {
      ...input,
      cols: input.cols ?? 120,
      rows: input.rows ?? 32,
      type: 'terminal_open',
      requestId: randomUUID(),
    });
    return runner.info.runnerId;
  }

  sendTerminalInput(params: {
    terminalId: string;
    sessionId?: string;
    data: string;
    cols?: number;
    rows?: number;
  }): boolean {
    const runnerId = this.terminalRunnerMap.get(params.terminalId);
    const runner = runnerId ? this.runners.get(runnerId) : null;
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      return false;
    }

    this.sendToRunner(runner, {
      type: 'terminal_input',
      terminalId: params.terminalId,
      data: params.data,
      cols: params.cols,
      rows: params.rows,
    });
    return true;
  }

  closeTerminal(terminalId: string, signal?: string): boolean {
    const runnerId = this.terminalRunnerMap.get(terminalId);
    this.terminalRunnerMap.delete(terminalId);
    const runner = runnerId ? this.runners.get(runnerId) : null;
    if (!runner || runner.socket.readyState !== WS_OPEN) {
      return false;
    }

    this.sendToRunner(runner, {
      type: 'terminal_close',
      terminalId,
      signal,
    });
    return true;
  }

  subscribeTerminal(terminalId: string, listener: TerminalEventListener): () => void {
    let set = this.terminalListeners.get(terminalId);
    if (!set) {
      set = new Set();
      this.terminalListeners.set(terminalId, set);
    }
    set.add(listener);

    return () => {
      const current = this.terminalListeners.get(terminalId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.terminalListeners.delete(terminalId);
      }
    };
  }

  private emitTerminalEvent(terminalId: string, event: TerminalStreamEvent): void {
    const set = this.terminalListeners.get(terminalId);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch {
        // isolate terminal listener errors
      }
    }
  }

  /**
   * Gracefully clears pending timers and closes active runner sockets on server shutdown.
   */
  closeAll(): void {
    const shutdownErr = new RunnerUnavailableError('Server shutting down');
    const clearPending = <T>(map: Map<string, PendingRpc<T>>) => {
      for (const pending of map.values()) {
        clearTimeout(pending.timer);
        pending.reject(shutdownErr);
      }
      map.clear();
    };

    clearPending(this.pendingTurnResults);
    clearPending(this.pendingDiffResults);
    clearPending(this.pendingCommandResults);
    clearPending(this.pendingWorktreeGcResults);
    clearPending(this.pendingCliAuthStatus);
    clearPending(this.pendingDiscoverModels);
    clearPending(this.pendingProviderQuotas);
    clearPending(this.pendingListSkills);
    clearPending(this.pendingBranchPrepared);

    for (const runner of this.runners.values()) {
      try {
        runner.socket.close(1001, 'Server shutting down');
      } catch {
        // ignore
      }
    }
    this.runners.clear();
    this.turnEventListeners.clear();
    this.turnRunnerMap.clear();
    this.terminalRunnerMap.clear();
    this.terminalListeners.clear();
  }
}
