import type {
  Attachment,
  AuthVaultBundleMetadata,
  HarnessType,
  ProjectContextSelection,
  RoutingTier,
  SessionMode,
  SessionPhase,
  ShipPolicy,
} from '@agentmesh/shared';
import type {
  AuthenticatedUser,
  AuthVaultListResponse,
  BenchmarkCellDto,
  BenchmarkMode,
  BenchmarkPreset,
  BenchmarkRunDto,
  BenchmarkRunStatus,
  BenchmarkSuiteDto,
  CaptureAuthVaultResponse,
  CliAuthStatusResponse,
  ClearMemoryInput,
  ClearRunnerMemoryResponse,
  CliCompanionDto,
  CliLoginWsParams,
  ApiKeyDto,
  CreateApiKeyInput,
  CreateApiKeyResponse,
  CreateBenchmarkRunInput,
  CreateBenchmarkSuiteInput,
  CreateCliCompanionInput,
  CreateCustomSkillInput,
  CreateGitHubPatInput,
  CreateMcpKeyInput,
  CreateMcpKeyResponse,
  CreateMcpOAuthClientInput,
  CreateMcpOAuthClientResponse,
  AuthentikGroup,
  McpOAuthClientDto,
  McpOAuthClientsStatus,
  UpdateMcpOAuthClientInput,
  CreateMcpServerInput,
  CreateMemoryInput,
  CreateProjectInput,
  CreateProviderInput,
  CreateRepoInput,
  CreateRunnerTokenResponse,
  CreateSessionInput,
  CustomSkill,
  DashboardAnalyticsResponse,
  DashboardOverviewResponse,
  AnalyticsRange,
  DiffResultDto,
  ScanAllSecurityResponse,
  DiscoverModelsInput,
  DiscoverModelsResponse,
  FleetHarnessSyncResponse,
  NpxSkillCommitInput,
  NpxSkillCommitResponse,
  NpxSkillInstallWsParams,
  NpxSkillPackageUpdateResponse,
  NpxSkillPreviewResponse,
  SkillPackage,
  SyncAuthVaultResponse,
  ForkSessionInput,
  ForkSessionResponse,
  GitHubPatDto,
  HealthResponse,
  InstallCompanionInput,
  InstallCompanionResult,
  MemoryDto,
  MemoryFilters,
  MemoryListResponse,
  McpServerDto,
  McpServersListResponse,
  McpServerResponse,
  ProjectArtifactDto,
  ProjectDetailResponse,
  ProjectDto,
  ProjectEnvVarDto,
  ProjectFileDto,
  ProjectSecurityResponse,
  ProviderAccountDto,
  ProviderStatusResponse,
  PublicAuthConfig,
  RepoDto,
  RetryShipInput,
  RoutingPolicyDto,
  RunnerDto,
  RunnerLatestReleaseResponse,
  RunnerStartupStatus,
  RunnerTokenDto,
  SecurityFindingDto,
  SecurityScanDto,
  SendMessageResponse,
  SessionArtifactDto,
  SessionDetailResponse,
  SessionDto,
  ShipRunDto,
  ShipStatusResponse,
  SkillInfo,
  SkillsListResponse,
  StartFollowUpPatchInput,
  StartFollowUpPatchResponse,
  StartShipInput,
  StrataCatalogResponse,
  StrataControlInput,
  StrataControlResponse,
  StrataInstallJobStatus,
  StrataInstallModelInput,
  StrataInstanceDto,
  StrataTelemetrySnapshot,
  PatchSystemSettingsInput,
  ResetSystemSettingsInput,
  SystemSettingsResponse,
  TestMcpServerResponse,
  TriggerBenchmarkCaptureInput,
  TriggerBenchmarkJudgeInput,
  TriggerHarnessSyncInput,
  TriggerHarnessSyncResponse,
  TriggerRunnerUpdateInput,
  TriggerRunnerUpdateResponse,
  UpdateApiKeyInput,
  UpdateMcpKeyInput,
  McpKeyDto,
  UpdateBenchmarkReviewInput,
  UpdateBenchmarkSuiteInput,
  UpdateCliCompanionInput,
  UpdateCustomSkillInput,
  UpdateGitHubPatInput,
  UpdateMcpServerInput,
  UpdateMemoryInput,
  UpdateProjectInput,
  UpdateProviderInput,
  UpdateRoutingPolicyInput,
  UpdateRunnerStrataConfigInput,
  UpdateRunnerStrataConfigResponse,
  UsageRollupResult,
  VapidKeyResponse,
  WorkHoursOverride,
} from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** Seconds until the client may retry, parsed from a numeric `Retry-After` header (e.g. on 429). */
  readonly retryAfterSec?: number;

  constructor(status: number, message: string, code = 'api_error', retryAfterSec?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSec = retryAfterSec;
  }
}

/** Parses a numeric `Retry-After` header (delta-seconds only); clamped to >= 1. */
export function parseRetryAfterSec(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (!Number.isFinite(seconds)) return undefined;
  return Math.max(1, Math.ceil(seconds));
}

export type TokenProvider = () => string | null;
export type UnauthorizedHandler = () => Promise<boolean> | boolean;

export class ApiClient {
  private readonly baseUrl: string;
  private getToken: TokenProvider;
  private onUnauthorized: UnauthorizedHandler | null = null;
  private inFlightUnauthorized: Promise<boolean> | null = null;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    baseUrl?: string;
    getToken?: TokenProvider;
    onUnauthorized?: UnauthorizedHandler | null;
    fetchImpl?: typeof fetch;
  } = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.getToken = options.getToken ?? (() => null);
    this.onUnauthorized = options.onUnauthorized ?? null;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  setTokenProvider(provider: TokenProvider): void {
    this.getToken = provider;
  }

  setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
    this.onUnauthorized = handler;
  }

  getAuthToken(): string | null {
    return this.getToken();
  }

  buildUrl(path: string): string {
    const normalized = path.startsWith('/') ? path : `/${path}`;
    return `${this.baseUrl}${normalized}`;
  }

  private async triggerUnauthorized(): Promise<boolean> {
    if (!this.onUnauthorized) return false;
    if (!this.inFlightUnauthorized) {
      this.inFlightUnauthorized = Promise.resolve()
        .then(() => this.onUnauthorized!())
        .catch(() => false)
        .finally(() => {
          this.inFlightUnauthorized = null;
        });
    }
    return this.inFlightUnauthorized;
  }

  private async request<T>(
    path: string,
    init: RequestInit & { skipAuth?: boolean; skipAuthRecovery?: boolean } = {},
  ): Promise<T> {
    const { skipAuth, skipAuthRecovery, ...fetchInit } = init;
    const headers = new Headers(fetchInit.headers);
    if (!skipAuth) {
      const token = this.getToken();
      if (token) {
        headers.set('Authorization', `Bearer ${token}`);
      }
    }
    if (fetchInit.body && !(fetchInit.body instanceof FormData) && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }

    const response = await this.fetchImpl(this.buildUrl(path), {
      ...fetchInit,
      headers,
    });

    if (response.status === 401 && !skipAuth && !skipAuthRecovery && this.onUnauthorized) {
      const recovered = await this.triggerUnauthorized();
      if (recovered) {
        return this.request<T>(path, { ...init, skipAuthRecovery: true });
      }
    }

    if (response.status === 204) {
      return undefined as T;
    }

    const contentType = response.headers.get('content-type') ?? '';
    const isJson = contentType.includes('application/json');

    if (!response.ok) {
      let message = `Request failed (${response.status})`;
      let code = 'http_error';
      if (isJson) {
        try {
          const errBody = (await response.json()) as {
            message?: string;
            error?: string;
            issues?: Array<{ message?: string; path?: Array<string | number> }>;
          };
          const firstIssue = errBody.issues?.[0];
          if (firstIssue?.message) {
            const pathPrefix =
              Array.isArray(firstIssue.path) && firstIssue.path.length > 0
                ? `${firstIssue.path.join('.')}: `
                : '';
            message = `${pathPrefix}${firstIssue.message}`;
          } else if (errBody.message) {
            message = errBody.message;
          }
          if (errBody.error) code = errBody.error;
        } catch {
          // keep fallback message
        }
      } else {
        const text = await response.text().catch(() => '');
        if (text) message = text.slice(0, 240);
      }
      throw new ApiError(
        response.status,
        message,
        code,
        parseRetryAfterSec(response.headers.get('retry-after')),
      );
    }

    if (isJson) {
      return (await response.json()) as T;
    }
    return (await response.text()) as T;
  }

  // ---- Health & Auth ----

  getHealth(): Promise<HealthResponse> {
    return this.request<HealthResponse>('/healthz', { skipAuth: true });
  }

  async getAuthConfig(): Promise<PublicAuthConfig> {
    const raw = await this.request<PublicAuthConfig>('/api/auth/config', { skipAuth: true });
    return {
      ...raw,
      oidcAuthority: raw.oidcAuthority ?? raw.issuer ?? null,
      oidcClientId: raw.oidcClientId ?? raw.clientId ?? null,
      staticApiKeyEnabled: raw.staticApiKeyEnabled ?? raw.staticKeyEnabled ?? false,
    };
  }

  async getMe(options?: { skipAuthRecovery?: boolean }): Promise<{ user: AuthenticatedUser | null }> {
    return this.request<{ user: AuthenticatedUser | null }>('/api/auth/me', {
      skipAuthRecovery: options?.skipAuthRecovery,
    });
  }

  // ---- Repos ----

  async listRepos(): Promise<RepoDto[]> {
    const res = await this.request<{ repos: RepoDto[] }>('/api/repos');
    return res.repos;
  }

  async createRepo(input: CreateRepoInput): Promise<RepoDto> {
    const res = await this.request<{ repo: RepoDto }>('/api/repos', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.repo;
  }

  async updateRepo(id: string, input: Partial<CreateRepoInput>): Promise<RepoDto> {
    const res = await this.request<{ repo: RepoDto }>(`/api/repos/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
    return res.repo;
  }

  deleteRepo(id: string): Promise<void> {
    return this.request<void>(`/api/repos/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  // ---- Projects ----

  async listProjects(): Promise<ProjectDto[]> {
    const res = await this.request<{ projects: ProjectDto[] }>('/api/projects');
    return res.projects;
  }

  async createProject(input: CreateProjectInput): Promise<ProjectDto> {
    const res = await this.request<{ project: ProjectDto }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.project;
  }

  getProject(id: string): Promise<ProjectDetailResponse> {
    return this.request<ProjectDetailResponse>(`/api/projects/${encodeURIComponent(id)}`);
  }

  async updateProject(id: string, input: UpdateProjectInput): Promise<ProjectDto> {
    const res = await this.request<{ project: ProjectDto }>(
      `/api/projects/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return res.project;
  }

  deleteProject(id: string, options?: { deleteSessions?: boolean }): Promise<void> {
    const qs = options?.deleteSessions ? '?deleteSessions=true' : '';
    return this.request<void>(`/api/projects/${encodeURIComponent(id)}${qs}`, {
      method: 'DELETE',
    });
  }

  getProjectSecurity(
    projectId: string,
    filter?: {
      repoId?: string;
      category?: string;
      severity?: string;
      status?: string;
    },
  ): Promise<ProjectSecurityResponse> {
    const params = new URLSearchParams();
    if (filter?.repoId) params.set('repoId', filter.repoId);
    if (filter?.category) params.set('category', filter.category);
    if (filter?.severity) params.set('severity', filter.severity);
    if (filter?.status) params.set('status', filter.status);
    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request<ProjectSecurityResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/security${qs}`,
    );
  }

  triggerProjectSecurityScan(projectId: string): Promise<{ scans: SecurityScanDto[] }> {
    return this.request<{ scans: SecurityScanDto[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/scan`,
      { method: 'POST', body: JSON.stringify({}) },
    );
  }

  async updateSecurityFindingStatus(
    projectId: string,
    findingId: string,
    status: 'open' | 'ignored' | 'resolved',
  ): Promise<SecurityFindingDto> {
    const res = await this.request<{ finding: SecurityFindingDto }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/findings/${encodeURIComponent(findingId)}`,
      { method: 'PATCH', body: JSON.stringify({ status }) },
    );
    return res.finding;
  }

  fixSecurityFindings(
    projectId: string,
    findingIds: string[],
  ): Promise<{ session: SessionDto; findings: SecurityFindingDto[] }> {
    return this.request<{ session: SessionDto; findings: SecurityFindingDto[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/security/fix`,
      { method: 'POST', body: JSON.stringify({ findingIds }) },
    );
  }

  async linkRepoToProject(
    projectId: string,
    repoId: string,
    isPrimary = false,
  ): Promise<{ repoIds: string[] }> {
    return this.request<{ repoIds: string[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/repos`,
      {
        method: 'POST',
        body: JSON.stringify({ repoId, isPrimary }),
      },
    );
  }

  unlinkRepoFromProject(projectId: string, repoId: string): Promise<void> {
    return this.request<void>(
      `/api/projects/${encodeURIComponent(projectId)}/repos/${encodeURIComponent(repoId)}`,
      { method: 'DELETE' },
    );
  }

  async uploadProjectFile(projectId: string, file: File): Promise<ProjectFileDto> {
    const form = new FormData();
    form.append('file', file, file.name || 'file');
    const res = await this.request<{ file: ProjectFileDto }>(
      `/api/projects/${encodeURIComponent(projectId)}/files`,
      {
        method: 'POST',
        body: form,
      },
    );
    return res.file;
  }

  getProjectFileDownloadUrl(projectId: string, fileId: string): string {
    return this.buildUrl(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}/download`,
    );
  }

  async fetchProjectFileBlob(projectId: string, fileId: string): Promise<Blob> {
    const headers = new Headers();
    const token = this.getToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    const response = await this.fetchImpl(this.getProjectFileDownloadUrl(projectId, fileId), {
      headers,
    });
    if (!response.ok) {
      throw new ApiError(response.status, 'Failed to download project file');
    }
    return response.blob();
  }

  deleteProjectFile(projectId: string, fileId: string): Promise<void> {
    return this.request<void>(
      `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(fileId)}`,
      { method: 'DELETE' },
    );
  }

  async putProjectArtifact(
    projectId: string,
    name: string,
    input: { kind?: ProjectArtifactDto['kind']; content: string },
  ): Promise<ProjectArtifactDto> {
    const res = await this.request<{ artifact: ProjectArtifactDto }>(
      `/api/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(name)}`,
      {
        method: 'PUT',
        body: JSON.stringify(input),
      },
    );
    return res.artifact;
  }

  async promoteSessionArtifactToProject(
    projectId: string,
    input: { sessionId: string; artifactName: string; targetName?: string },
  ): Promise<ProjectArtifactDto> {
    const res = await this.request<{ artifact: ProjectArtifactDto }>(
      `/api/projects/${encodeURIComponent(projectId)}/artifacts/promote`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    return res.artifact;
  }

  deleteProjectArtifact(projectId: string, artifactId: string): Promise<void> {
    return this.request<void>(
      `/api/projects/${encodeURIComponent(projectId)}/artifacts/${encodeURIComponent(artifactId)}`,
      { method: 'DELETE' },
    );
  }

  async upsertProjectEnvVar(
    projectId: string,
    input: { key: string; value: string; isSecret?: boolean; description?: string | null },
  ): Promise<ProjectEnvVarDto> {
    const res = await this.request<{ envVar: ProjectEnvVarDto }>(
      `/api/projects/${encodeURIComponent(projectId)}/env`,
      {
        method: 'PUT',
        body: JSON.stringify(input),
      },
    );
    return res.envVar;
  }

  deleteProjectEnvVar(projectId: string, key: string): Promise<void> {
    return this.request<void>(
      `/api/projects/${encodeURIComponent(projectId)}/env/${encodeURIComponent(key)}`,
      { method: 'DELETE' },
    );
  }

  // ---- GitHub PATs ----

  async listGitHubPats(): Promise<GitHubPatDto[]> {
    const res = await this.request<{ githubPats: GitHubPatDto[] }>('/api/github-pats');
    return res.githubPats;
  }

  async createGitHubPat(input: CreateGitHubPatInput): Promise<GitHubPatDto> {
    const res = await this.request<{ githubPat: GitHubPatDto }>('/api/github-pats', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.githubPat;
  }

  async updateGitHubPat(id: string, input: UpdateGitHubPatInput): Promise<GitHubPatDto> {
    const res = await this.request<{ githubPat: GitHubPatDto }>(
      `/api/github-pats/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return res.githubPat;
  }

  deleteGitHubPat(id: string): Promise<void> {
    return this.request<void>(`/api/github-pats/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  // ---- Providers ----

  async listProviders(): Promise<ProviderAccountDto[]> {
    const res = await this.request<{ providers: ProviderAccountDto[] }>('/api/providers');
    return res.providers;
  }

  getProvidersStatus(options?: { refreshBalance?: boolean }): Promise<ProviderStatusResponse> {
    const qs = options?.refreshBalance ? '?refreshBalance=true' : '';
    return this.request<ProviderStatusResponse>(`/api/providers/status${qs}`);
  }

  async createProvider(input: CreateProviderInput): Promise<ProviderAccountDto> {
    const res = await this.request<{ provider: ProviderAccountDto }>('/api/providers', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.provider;
  }

  async updateProvider(id: string, input: UpdateProviderInput): Promise<ProviderAccountDto> {
    const res = await this.request<{ provider: ProviderAccountDto }>(
      `/api/providers/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return res.provider;
  }

  deleteProvider(id: string): Promise<void> {
    return this.request<void>(`/api/providers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  async resetProviderHealth(id: string): Promise<ProviderAccountDto> {
    const res = await this.request<{ provider: ProviderAccountDto }>(
      `/api/providers/${encodeURIComponent(id)}/reset-health`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    return res.provider;
  }

  getCliAuthStatus(cliProfile?: string, runnerId?: string): Promise<CliAuthStatusResponse> {
    const query = new URLSearchParams();
    const trimmed = cliProfile?.trim();
    if (trimmed) {
      query.set('cliProfile', trimmed);
    }
    const trimmedRunner = runnerId?.trim();
    if (trimmedRunner) {
      query.set('runnerId', trimmedRunner);
    }
    const qs = query.toString();
    return this.request<CliAuthStatusResponse>(
      `/api/providers/cli-auth-status${qs ? `?${qs}` : ''}`,
    );
  }

  discoverProviderModels(input: DiscoverModelsInput): Promise<DiscoverModelsResponse> {
    return this.request<DiscoverModelsResponse>('/api/providers/discover-models', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  listAuthVault(): Promise<AuthVaultListResponse> {
    return this.request<AuthVaultListResponse>('/api/auth-vault');
  }

  captureAuthVault(input?: { runnerId?: string }): Promise<CaptureAuthVaultResponse> {
    return this.request<CaptureAuthVaultResponse>('/api/auth-vault/capture', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    });
  }

  syncAuthVault(input?: { runnerId?: string }): Promise<SyncAuthVaultResponse> {
    return this.request<SyncAuthVaultResponse>('/api/auth-vault/sync', {
      method: 'POST',
      body: JSON.stringify(input ?? {}),
    });
  }

  deleteAuthVaultBundle(id: string): Promise<{ deleted: AuthVaultBundleMetadata }> {
    return this.request<{ deleted: AuthVaultBundleMetadata }>(
      `/api/auth-vault/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  }

  getCliLoginWsUrl(params: CliLoginWsParams): string {
    const query = new URLSearchParams();
    if (params.target === 'companion') {
      query.set('target', 'companion');
      if (params.companionId?.trim()) {
        query.set('companionId', params.companionId.trim());
      }
    } else if (params.harness) {
      query.set('harness', params.harness);
    }
    if (params.cliProfile?.trim() && params.target !== 'companion') {
      query.set('cliProfile', params.cliProfile.trim());
    }
    if (params.runnerId?.trim()) {
      query.set('runnerId', params.runnerId.trim());
    }
    if (params.reauthenticate) {
      query.set('reauthenticate', 'true');
    }
    if (params.cols !== undefined && Number.isInteger(params.cols) && params.cols > 0) {
      query.set('cols', String(params.cols));
    }
    if (params.rows !== undefined && Number.isInteger(params.rows) && params.rows > 0) {
      query.set('rows', String(params.rows));
    }
    const token = this.getToken();
    if (token) {
      query.set('token', token);
    }

    const pathWithQuery = `${this.buildUrl('/ws/cli-login')}?${query.toString()}`;
    if (/^https?:\/\//i.test(pathWithQuery)) {
      return pathWithQuery.replace(/^http/i, 'ws');
    }
    if (/^wss?:\/\//i.test(pathWithQuery)) {
      return pathWithQuery;
    }

    const loc = typeof window !== 'undefined' && window.location ? window.location : null;
    const protocol = loc?.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = loc?.host || 'localhost';
    const normalizedPath = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`;
    return `${protocol}//${host}${normalizedPath}`;
  }

  buildNpxSkillInstallWsUrl(params: NpxSkillInstallWsParams): string {
    const query = new URLSearchParams();
    query.set('command', params.command.trim());
    if (params.cols !== undefined && Number.isInteger(params.cols) && params.cols > 0) {
      query.set('cols', String(params.cols));
    }
    if (params.rows !== undefined && Number.isInteger(params.rows) && params.rows > 0) {
      query.set('rows', String(params.rows));
    }
    const token = this.getToken();
    if (token) {
      query.set('token', token);
    }

    const pathWithQuery = `${this.buildUrl('/ws/npx-skill-install')}?${query.toString()}`;
    if (/^https?:\/\//i.test(pathWithQuery)) {
      return pathWithQuery.replace(/^http/i, 'ws');
    }
    if (/^wss?:\/\//i.test(pathWithQuery)) {
      return pathWithQuery;
    }

    const loc = typeof window !== 'undefined' && window.location ? window.location : null;
    const protocol = loc?.protocol === 'https:' ? 'wss:' : 'ws:';
    const host = loc?.host || 'localhost';
    const normalizedPath = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`;
    return `${protocol}//${host}${normalizedPath}`;
  }

  // ---- CLI Companions ----

  async listCompanions(): Promise<CliCompanionDto[]> {
    const res = await this.request<{ companions: CliCompanionDto[] }>('/api/companions');
    return res.companions;
  }

  async createCompanion(input: CreateCliCompanionInput): Promise<CliCompanionDto> {
    const res = await this.request<{ companion: CliCompanionDto }>('/api/companions', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.companion;
  }

  async updateCompanion(id: string, input: UpdateCliCompanionInput): Promise<CliCompanionDto> {
    const res = await this.request<{ companion: CliCompanionDto }>(
      `/api/companions/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return res.companion;
  }

  deleteCompanion(id: string): Promise<void> {
    return this.request<void>(`/api/companions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  installCompanion(id: string, input: InstallCompanionInput = {}): Promise<InstallCompanionResult> {
    return this.request<InstallCompanionResult>(
      `/api/companions/${encodeURIComponent(id)}/install`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  // ---- Routing & Usage ----

  async getRoutingPolicy(): Promise<RoutingPolicyDto> {
    const res = await this.request<{ policy: RoutingPolicyDto }>('/api/routing/policy');
    return res.policy;
  }

  async updateRoutingPolicy(input: UpdateRoutingPolicyInput): Promise<RoutingPolicyDto> {
    const res = await this.request<{ policy: RoutingPolicyDto }>('/api/routing/policy', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
    return res.policy;
  }

  async setWorkHoursOverride(
    override: WorkHoursOverride,
  ): Promise<{ workHoursOverride: WorkHoursOverride; policy: RoutingPolicyDto }> {
    return this.request<{ workHoursOverride: WorkHoursOverride; policy: RoutingPolicyDto }>(
      '/api/routing/work-hours',
      {
        method: 'POST',
        body: JSON.stringify({ override }),
      },
    );
  }

  async getRoutingUsage(days = 7): Promise<UsageRollupResult> {
    const res = await this.request<{ usage: UsageRollupResult }>(
      `/api/routing/usage?days=${encodeURIComponent(String(days))}`,
    );
    return res.usage;
  }

  // ---- Sessions ----

  async listSessions(filter?: {
    repoId?: string;
    projectId?: string;
    unassigned?: boolean;
    includeArchived?: boolean;
  }): Promise<SessionDto[]> {
    const params = new URLSearchParams();
    if (filter?.repoId) params.set('repoId', filter.repoId);
    if (filter?.projectId) params.set('projectId', filter.projectId);
    if (filter?.unassigned) params.set('unassigned', 'true');
    if (filter?.includeArchived === false) params.set('includeArchived', 'false');
    const qs = params.toString() ? `?${params.toString()}` : '';
    const res = await this.request<{ sessions: SessionDto[] }>(`/api/sessions${qs}`);
    return res.sessions;
  }

  async createSession(
    input: CreateSessionInput,
  ): Promise<{ session: SessionDto; initialDispatch?: SendMessageResponse }> {
    return this.request<{ session: SessionDto; initialDispatch?: SendMessageResponse }>(
      '/api/sessions',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  getSession(id: string): Promise<SessionDetailResponse> {
    return this.request<SessionDetailResponse>(`/api/sessions/${encodeURIComponent(id)}`);
  }

  async updateSession(
    id: string,
    patch: {
      projectId?: string | null;
      repoId?: string | null;
      title?: string;
      mode?: SessionMode;
      phase?: SessionPhase;
      pinned?: boolean;
      archivedAt?: string | null;
      routingOverride?: string | null;
      homelabContextEnabled?: boolean;
      computerUse?: boolean;
      memoryEnabled?: boolean;
      requiredLabels?: string[] | null;
      /** `null` forces Auto for this session; applies on the next turn. */
      preferredRunner?: string | null;
      shipPolicy?: Partial<ShipPolicy> | null;
      projectContextSelection?: Partial<ProjectContextSelection> | null;
    },
  ): Promise<SessionDto> {
    const res = await this.request<{ session: SessionDto }>(
      `/api/sessions/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    );
    return res.session;
  }

  deleteSession(id: string): Promise<void> {
    return this.request<void>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  /**
   * Manually tears down the runner-managed persistent Playwright browser for a
   * computer-use session (clears open tabs and session cookies).
   */
  closeSessionBrowser(
    id: string,
  ): Promise<{ closed: boolean; reason?: string }> {
    return this.request<{ closed: boolean; reason?: string }>(
      `/api/sessions/${encodeURIComponent(id)}/browser/close`,
      { method: 'POST' },
    );
  }

  sendMessage(
    id: string,
    input: {
      content: string;
      attachments?: Attachment[];
      mode?: SessionMode;
      routingOverride?: string | null;
      sendNow?: boolean;
    },
  ): Promise<SendMessageResponse> {
    return this.request<SendMessageResponse>(
      `/api/sessions/${encodeURIComponent(id)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  executeAutopilot(
    id: string,
    input: {
      tier?: RoutingTier;
      routingOverride?: string | null;
      shipPolicy?: Partial<ShipPolicy> | null;
      prompt?: string;
    } = {},
  ): Promise<{ session: SessionDto; turnId: string | null }> {
    return this.request<{ session: SessionDto; turnId: string | null }>(
      `/api/sessions/${encodeURIComponent(id)}/autopilot`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async switchModel(
    id: string,
    input: { routingOverride?: string | null; providerId?: string | null; tier?: RoutingTier | null },
  ): Promise<SessionDto> {
    const res = await this.request<{ session: SessionDto }>(
      `/api/sessions/${encodeURIComponent(id)}/switch-model`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    return res.session;
  }

  retryLastTurn(
    id: string,
    input: {
      tier?: RoutingTier;
      routingOverride?: string | null;
      /** Manually compact the native CLI session and retry from a compact handoff brief. */
      compact?: boolean;
    } = {},
  ): Promise<{ session: SessionDto; turnId: string | null; queued: boolean }> {
    return this.request<{ session: SessionDto; turnId: string | null; queued: boolean }>(
      `/api/sessions/${encodeURIComponent(id)}/retry`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  cancelSession(
    id: string,
    reason?: string,
  ): Promise<{ cancelled: boolean; session?: SessionDto }> {
    return this.request<{ cancelled: boolean; session?: SessionDto }>(
      `/api/sessions/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify(reason ? { reason } : {}),
      },
    );
  }

  sendQueuedPromptNow(
    id: string,
    promptId: string,
  ): Promise<{ session: SessionDto; turnId: string; interruptedPreviousTurn: boolean }> {
    return this.request<{ session: SessionDto; turnId: string; interruptedPreviousTurn: boolean }>(
      `/api/sessions/${encodeURIComponent(id)}/queued-prompts/${encodeURIComponent(promptId)}/send-now`,
      {
        method: 'POST',
      },
    );
  }

  removeQueuedPrompt(id: string, promptId: string): Promise<{ removed: boolean; session?: SessionDto }> {
    return this.request<{ removed: boolean; session?: SessionDto }>(
      `/api/sessions/${encodeURIComponent(id)}/queued-prompts/${encodeURIComponent(promptId)}`,
      {
        method: 'DELETE',
      },
    );
  }

  async listArtifacts(id: string): Promise<SessionArtifactDto[]> {
    const res = await this.request<{ artifacts: SessionArtifactDto[] }>(
      `/api/sessions/${encodeURIComponent(id)}/artifacts`,
    );
    return res.artifacts;
  }

  async putArtifact(
    id: string,
    name: string,
    input: { kind?: SessionArtifactDto['kind']; content: string },
  ): Promise<SessionArtifactDto> {
    const res = await this.request<{ artifact: SessionArtifactDto }>(
      `/api/sessions/${encodeURIComponent(id)}/artifacts/${encodeURIComponent(name)}`,
      {
        method: 'PUT',
        body: JSON.stringify(input),
      },
    );
    return res.artifact;
  }

  async getDiff(id: string): Promise<DiffResultDto> {
    const res = await this.request<{ diff: DiffResultDto }>(
      `/api/sessions/${encodeURIComponent(id)}/diff`,
    );
    return res.diff;
  }

  // ---- Skills ----

  listSkills(projectId?: string): Promise<SkillsListResponse> {
    const qs = projectId?.trim() ? `?projectId=${encodeURIComponent(projectId.trim())}` : '';
    return this.request<SkillsListResponse>(`/api/skills${qs}`);
  }

  async listCustomSkills(projectId?: string): Promise<CustomSkill[]> {
    const qs = projectId?.trim() ? `?projectId=${encodeURIComponent(projectId.trim())}` : '';
    const res = await this.request<{ skills: CustomSkill[] }>(`/api/skills/custom${qs}`);
    return res.skills;
  }

  createCustomSkill(
    input: CreateCustomSkillInput,
  ): Promise<{ skill: CustomSkill; skillInfo: SkillInfo }> {
    return this.request<{ skill: CustomSkill; skillInfo: SkillInfo }>('/api/skills/custom', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateCustomSkill(
    id: string,
    input: UpdateCustomSkillInput,
  ): Promise<{ skill: CustomSkill; skillInfo: SkillInfo }> {
    return this.request<{ skill: CustomSkill; skillInfo: SkillInfo }>(
      `/api/skills/custom/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
  }

  async deleteCustomSkill(id: string): Promise<void> {
    await this.request<{ deleted: boolean }>(`/api/skills/custom/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  listSkillPackages(
    projectId?: string,
  ): Promise<{ packages: SkillPackage[]; npxSkillInstallAvailable: boolean }> {
    const qs = projectId?.trim() ? `?projectId=${encodeURIComponent(projectId.trim())}` : '';
    return this.request<{ packages: SkillPackage[]; npxSkillInstallAvailable: boolean }>(
      `/api/skills/packages${qs}`,
    );
  }

  previewNpxSkill(command: string): Promise<NpxSkillPreviewResponse> {
    return this.request<NpxSkillPreviewResponse>('/api/skills/npx/preview', {
      method: 'POST',
      body: JSON.stringify({ command }),
    });
  }

  commitNpxSkill(input: NpxSkillCommitInput): Promise<NpxSkillCommitResponse> {
    return this.request<NpxSkillCommitResponse>('/api/skills/npx/commit', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  updateSkillPackage(
    id: string,
    options: { pruneStale?: boolean } = {},
  ): Promise<NpxSkillPackageUpdateResponse> {
    return this.request<NpxSkillPackageUpdateResponse>(
      `/api/skills/packages/${encodeURIComponent(id)}/update`,
      {
        method: 'POST',
        body: JSON.stringify(options),
      },
    );
  }

  deleteSkillPackage(id: string): Promise<{ deleted: boolean; removedSkillCount: number }> {
    return this.request<{ deleted: boolean; removedSkillCount: number }>(
      `/api/skills/packages/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
      },
    );
  }

  // ---- MCP Servers ----

  /**
   * Lists MCP servers. With `projectId`, returns global servers plus that
   * project's servers (project entries override globals by name at dispatch).
   * With `{ all: true }`, returns servers from every project (global + all
   * projects) — used by admin delegation pickers that must see project-scoped
   * servers.
   */
  listMcpServers(projectId?: string, opts?: { all?: boolean }): Promise<McpServerDto[]> {
    const params = new URLSearchParams();
    if (opts?.all) {
      params.set('all', 'true');
    } else if (projectId?.trim()) {
      params.set('projectId', projectId.trim());
    }
    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request<McpServersListResponse>(`/api/mcp-servers${qs}`).then(
      (res) => res.servers,
    );
  }

  createMcpServer(input: CreateMcpServerInput): Promise<McpServerDto> {
    return this.request<McpServerResponse>('/api/mcp-servers', {
      method: 'POST',
      body: JSON.stringify(input),
    }).then((res) => res.server);
  }

  updateMcpServer(id: string, input: UpdateMcpServerInput): Promise<McpServerDto> {
    return this.request<McpServerResponse>(`/api/mcp-servers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    }).then((res) => res.server);
  }

  async deleteMcpServer(id: string): Promise<void> {
    await this.request<{ deleted: boolean }>(`/api/mcp-servers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  /**
   * Runs the on-demand "Test connection" probe on a connected runner using
   * the server's real (decrypted) config. Secret values never leave the server.
   */
  testMcpServer(id: string, runnerId?: string): Promise<TestMcpServerResponse['result']> {
    return this.request<TestMcpServerResponse>(
      `/api/mcp-servers/${encodeURIComponent(id)}/test`,
      {
        method: 'POST',
        body: JSON.stringify(runnerId ? { runnerId } : {}),
      },
    ).then((res) => res.result);
  }

  /**
   * Discovers upstream tools directly from the API server pod for a saved
   * Streamable HTTP (`transport === 'http'`) MCP server.
   */
  discoverMcpServerTools(id: string): Promise<import('@agentmesh/shared').DiscoverMcpServerToolsResponse> {
    return this.request<import('@agentmesh/shared').DiscoverMcpServerToolsResponse>(
      `/api/mcp-servers/${encodeURIComponent(id)}/discover-tools`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  }

  // ---- MCP approval gates ----

  /** Records a user decision on a pending MCP tool-call approval. */
  decideMcpApproval(
    id: string,
    input: {
      decision: import('@agentmesh/shared').McpApprovalDecision;
      reason?: string;
    },
  ): Promise<import('@agentmesh/shared').McpApprovalRequestDto> {
    return this.request<{ approval: import('@agentmesh/shared').McpApprovalRequestDto }>(
      `/api/mcp-approvals/${encodeURIComponent(id)}/decide`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ).then((res) => res.approval);
  }

  /** Lists MCP approval requests (audit tab), optionally per session. */
  listMcpApprovals(opts?: {
    sessionId?: string;
    limit?: number;
  }): Promise<import('@agentmesh/shared').McpApprovalRequestDto[]> {
    const params = new URLSearchParams();
    if (opts?.sessionId) params.set('sessionId', opts.sessionId);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.request<{ approvals: import('@agentmesh/shared').McpApprovalRequestDto[] }>(
      `/api/mcp-approvals${qs}`,
    ).then((res) => res.approvals);
  }

  // ---- Memories ----

  async listMemories(filters: MemoryFilters = {}): Promise<MemoryListResponse> {
    const params = new URLSearchParams();
    if (filters.q?.trim()) params.set('q', filters.q.trim());
    if (filters.scope && filters.scope !== 'all') params.set('scope', filters.scope);
    if (filters.projectId) params.set('projectId', filters.projectId);
    if (filters.category) params.set('category', filters.category);
    if (filters.tag) params.set('tag', filters.tag);
    if (filters.source) params.set('source', filters.source);
    if (filters.pinned !== undefined) params.set('pinned', String(filters.pinned));
    if (filters.limit !== undefined) params.set('limit', String(filters.limit));
    if (filters.offset !== undefined) params.set('offset', String(filters.offset));
    const qs = params.toString();
    return this.request<MemoryListResponse>(`/api/memories${qs ? `?${qs}` : ''}`);
  }

  async getMemory(id: string): Promise<MemoryDto> {
    const res = await this.request<{ memory: MemoryDto }>(
      `/api/memories/${encodeURIComponent(id)}`,
    );
    return res.memory;
  }

  async createMemory(input: CreateMemoryInput): Promise<MemoryDto> {
    const res = await this.request<{ memory: MemoryDto }>('/api/memories', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.memory;
  }

  async updateMemory(id: string, input: UpdateMemoryInput): Promise<MemoryDto> {
    const res = await this.request<{ memory: MemoryDto }>(
      `/api/memories/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return res.memory;
  }

  async deleteMemory(id: string): Promise<void> {
    await this.request<{ deleted: boolean }>(`/api/memories/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  // ---- Attachments ----

  async uploadAttachment(sessionId: string | null | undefined, file: File): Promise<Attachment> {
    const targetSessionId = sessionId?.trim() || 'general';
    const form = new FormData();
    form.append('sessionId', targetSessionId);
    form.append('file', file, file.name || `screenshot-${Date.now()}.png`);
    const res = await this.request<{ attachment: Attachment }>(
      `/api/attachments?sessionId=${encodeURIComponent(targetSessionId)}`,
      {
        method: 'POST',
        body: form,
      },
    );
    return res.attachment;
  }

  getAttachmentUrl(storageKey: string): string {
    const encodedPath = storageKey
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return this.buildUrl(`/api/attachments/${encodedPath}`);
  }

  async fetchAttachmentBlob(storageKey: string): Promise<Blob> {
    const headers = new Headers();
    const token = this.getToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
    const response = await this.fetchImpl(this.getAttachmentUrl(storageKey), { headers });
    if (!response.ok) {
      throw new ApiError(response.status, 'Failed to load attachment');
    }
    return response.blob();
  }

  // ---- Web Push ----

  getVapidPublicKey(): Promise<VapidKeyResponse> {
    return this.request<VapidKeyResponse>('/api/push/vapid-public-key');
  }

  subscribePush(subscription: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
  }): Promise<unknown> {
    return this.request('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(subscription),
    });
  }

  unsubscribePush(endpoint: string): Promise<void> {
    return this.request<void>('/api/push/subscribe', {
      method: 'DELETE',
      body: JSON.stringify({ endpoint }),
    });
  }

  // ---- Ship Loop ----

  async startShip(id: string, input: StartShipInput = {}): Promise<ShipRunDto> {
    const res = await this.request<{ shipRun: ShipRunDto }>(
      `/api/sessions/${encodeURIComponent(id)}/ship`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    return res.shipRun;
  }

  getShipStatus(id: string): Promise<ShipStatusResponse> {
    return this.request<ShipStatusResponse>(`/api/sessions/${encodeURIComponent(id)}/ship`);
  }

  cancelShip(id: string): Promise<{ shipRun?: ShipRunDto; cancelled?: boolean }> {
    return this.request<{ shipRun?: ShipRunDto; cancelled?: boolean }>(
      `/api/sessions/${encodeURIComponent(id)}/ship/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  }

  async retryShip(id: string, input: RetryShipInput = {}): Promise<ShipRunDto> {
    const res = await this.request<{ shipRun: ShipRunDto }>(
      `/api/sessions/${encodeURIComponent(id)}/ship/retry`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
    return res.shipRun;
  }

  async skipShipReview(id: string): Promise<ShipRunDto> {
    const res = await this.request<{ shipRun: ShipRunDto }>(
      `/api/sessions/${encodeURIComponent(id)}/ship/skip-review`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
    return res.shipRun;
  }

  startFollowUpPatch(
    id: string,
    input: StartFollowUpPatchInput = {},
  ): Promise<StartFollowUpPatchResponse> {
    return this.request<StartFollowUpPatchResponse>(
      `/api/sessions/${encodeURIComponent(id)}/follow-up-patch`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  forkSession(id: string, input: ForkSessionInput = {}): Promise<ForkSessionResponse> {
    return this.request<ForkSessionResponse>(
      `/api/sessions/${encodeURIComponent(id)}/fork`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  // ---- Runners ----

  async listRunnersWithStatus(): Promise<{
    runners: RunnerDto[];
    bootingRunners: RunnerStartupStatus[];
  }> {
    const res = await this.request<{
      runners: RunnerDto[];
      bootingRunners?: RunnerStartupStatus[];
    }>('/api/runners');
    return {
      runners: res.runners,
      bootingRunners: res.bootingRunners ?? [],
    };
  }

  async listRunners(): Promise<RunnerDto[]> {
    const res = await this.listRunnersWithStatus();
    return res.runners;
  }

  getLatestRunnerRelease(refresh = false): Promise<RunnerLatestReleaseResponse> {
    const qs = refresh ? '?refresh=true' : '';
    return this.request<RunnerLatestReleaseResponse>(`/api/runners/latest-release${qs}`);
  }

  triggerRunnerUpdate(
    runnerId: string,
    input: TriggerRunnerUpdateInput = {},
  ): Promise<TriggerRunnerUpdateResponse> {
    return this.request<TriggerRunnerUpdateResponse>(
      `/api/runners/${encodeURIComponent(runnerId)}/update`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  dismissRunnerUpdateStatus(runnerId: string): Promise<{ runner: RunnerDto }> {
    return this.request<{ runner: RunnerDto }>(
      `/api/runners/${encodeURIComponent(runnerId)}/update/dismiss`,
      {
        method: 'POST',
      },
    );
  }

  syncRunnerHarnesses(
    runnerId: string,
    input: TriggerHarnessSyncInput = {},
  ): Promise<TriggerHarnessSyncResponse> {
    return this.request<TriggerHarnessSyncResponse>(
      `/api/runners/${encodeURIComponent(runnerId)}/harnesses/sync`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  syncAllRunnersHarnesses(
    input: TriggerHarnessSyncInput = {},
  ): Promise<FleetHarnessSyncResponse> {
    return this.request<FleetHarnessSyncResponse>('/api/runners/harnesses/sync-all', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async getSettings(): Promise<SystemSettingsResponse> {
    return this.request<SystemSettingsResponse>('/api/settings');
  }

  async updateSettings(
    patch: PatchSystemSettingsInput,
  ): Promise<SystemSettingsResponse> {
    return this.request<SystemSettingsResponse>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  async resetSettings(
    input: ResetSystemSettingsInput = {},
  ): Promise<SystemSettingsResponse> {
    return this.request<SystemSettingsResponse>('/api/settings/reset', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async setRunnerConcurrency(
    runnerId: string,
    maxConcurrentTurns: number | null,
  ): Promise<RunnerDto> {
    const res = await this.request<{ runner: RunnerDto }>(
      `/api/runners/${encodeURIComponent(runnerId)}/concurrency`,
      {
        method: 'PUT',
        body: JSON.stringify({ maxConcurrentTurns }),
      },
    );
    return res.runner;
  }

  controlRunnerStrata(
    runnerId: string,
    input: StrataControlInput,
  ): Promise<StrataControlResponse> {
    return this.request<StrataControlResponse>(
      `/api/runners/${encodeURIComponent(runnerId)}/strata/control`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  clearRunnerMemory(
    runnerId: string,
    // Omitted mode defaults to the unified deep Clear RAM reclaim server-side.
    input: ClearMemoryInput = {},
  ): Promise<ClearRunnerMemoryResponse> {
    return this.request<ClearRunnerMemoryResponse>(
      `/api/runners/${encodeURIComponent(runnerId)}/clear-memory`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  updateRunnerStrataConfig(
    runnerId: string,
    input: UpdateRunnerStrataConfigInput,
  ): Promise<UpdateRunnerStrataConfigResponse> {
    return this.request<UpdateRunnerStrataConfigResponse>(
      `/api/runners/${encodeURIComponent(runnerId)}/strata/config`,
      {
        method: 'PUT',
        body: JSON.stringify(input),
      },
    );
  }

  async listRunnerTokens(): Promise<RunnerTokenDto[]> {
    const res = await this.request<{ runnerTokens: RunnerTokenDto[] }>('/api/runner-tokens');
    return res.runnerTokens;
  }

  async createRunnerToken(
    name: string,
    labelsOrOptions?:
      | string[]
      | null
      | {
          labels?: string[] | null;
          priority?: number | null;
          dedicated?: boolean | null;
          agentExecution?: boolean | null;
          gpuInference?: boolean | null;
        },
  ): Promise<CreateRunnerTokenResponse> {
    const payload =
      Array.isArray(labelsOrOptions) || labelsOrOptions === null
        ? { name, labels: labelsOrOptions }
        : labelsOrOptions
          ? { name, ...labelsOrOptions }
          : { name };
    return this.request<CreateRunnerTokenResponse>('/api/runner-tokens', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  }

  async updateRunnerToken(
    id: string,
    input: {
      labels?: string[] | null;
      priority?: number | null;
      dedicated?: boolean | null;
      agentExecution?: boolean | null;
      gpuInference?: boolean | null;
    },
  ): Promise<RunnerTokenDto> {
    const res = await this.request<{ runnerToken: RunnerTokenDto }>(
      `/api/runner-tokens/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return res.runnerToken;
  }

  async deleteRunnerToken(id: string): Promise<void> {
    await this.request<void>(`/api/runner-tokens/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  // ---- External OpenAI-compatible API keys (am_...) ----

  async listApiKeys(): Promise<ApiKeyDto[]> {
    const res = await this.request<{ apiKeys: ApiKeyDto[] }>('/api/api-keys');
    return res.apiKeys;
  }

  /** Creates a key; the raw `am_...` value is returned once and never again. */
  async createApiKey(input: CreateApiKeyInput): Promise<CreateApiKeyResponse> {
    return this.request<CreateApiKeyResponse>('/api/api-keys', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async updateApiKey(id: string, input: UpdateApiKeyInput): Promise<ApiKeyDto> {
    const res = await this.request<{ apiKey: ApiKeyDto }>(
      `/api/api-keys/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return res.apiKey;
  }

  async deleteApiKey(id: string): Promise<void> {
    await this.request<void>(`/api/api-keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  // ---- Inbound MCP keys (amm_...) for the stateless /mcp endpoint ----

  async listMcpKeys(): Promise<McpKeyDto[]> {
    const res = await this.request<{ mcpKeys: McpKeyDto[] }>('/api/mcp-keys');
    return res.mcpKeys;
  }

  /** Creates a key; the raw `amm_...` value is returned once and never again. */
  async createMcpKey(input: CreateMcpKeyInput): Promise<CreateMcpKeyResponse> {
    return this.request<CreateMcpKeyResponse>('/api/mcp-keys', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async updateMcpKey(id: string, input: UpdateMcpKeyInput): Promise<McpKeyDto> {
    const res = await this.request<{ mcpKey: McpKeyDto }>(
      `/api/mcp-keys/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return res.mcpKey;
  }

  async deleteMcpKey(id: string): Promise<void> {
    await this.request<void>(`/api/mcp-keys/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  // ---- Authentik-backed OAuth 2.1 MCP clients ----

  async getMcpOAuthStatus(): Promise<McpOAuthClientsStatus> {
    return this.request<McpOAuthClientsStatus>('/api/mcp-oauth-clients/status');
  }

  async listAuthentikGroups(): Promise<AuthentikGroup[]> {
    const res = await this.request<{ groups: AuthentikGroup[] }>('/api/mcp-oauth-clients/groups');
    return res.groups;
  }

  async listMcpOAuthClients(): Promise<McpOAuthClientDto[]> {
    const res = await this.request<{ clients: McpOAuthClientDto[] }>('/api/mcp-oauth-clients');
    return res.clients;
  }

  async createMcpOAuthClient(
    input: CreateMcpOAuthClientInput,
  ): Promise<CreateMcpOAuthClientResponse> {
    return this.request<CreateMcpOAuthClientResponse>('/api/mcp-oauth-clients', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async updateMcpOAuthClient(
    id: string,
    input: UpdateMcpOAuthClientInput,
  ): Promise<McpOAuthClientDto> {
    const res = await this.request<{ client: McpOAuthClientDto }>(
      `/api/mcp-oauth-clients/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return res.client;
  }

  async getMcpOAuthClientSecret(
    id: string,
  ): Promise<{ clientId: string; clientSecret: string }> {
    return this.request<{ clientId: string; clientSecret: string }>(
      `/api/mcp-oauth-clients/${encodeURIComponent(id)}/secret`,
    );
  }

  async regenerateMcpOAuthClientSecret(
    id: string,
  ): Promise<{ clientId: string; clientSecret: string }> {
    return this.request<{ clientId: string; clientSecret: string }>(
      `/api/mcp-oauth-clients/${encodeURIComponent(id)}/regenerate-secret`,
      { method: 'POST' },
    );
  }

  async deleteMcpOAuthClient(id: string, options: { skipAuthentik?: boolean } = {}): Promise<void> {
    const query = options.skipAuthentik ? '?skipAuthentik=true' : '';
    await this.request<void>(`/api/mcp-oauth-clients/${encodeURIComponent(id)}${query}`, {
      method: 'DELETE',
    });
  }

  // ---- Strata Fleet ----

  async listStrataInstances(): Promise<StrataInstanceDto[]> {
    const res = await this.request<{ instances: StrataInstanceDto[] }>('/api/strata/instances');
    return res.instances;
  }

  controlStrataInstance(
    runnerId: string,
    instanceId: string,
    input: StrataControlInput,
  ): Promise<StrataControlResponse> {
    return this.request<StrataControlResponse>(
      `/api/strata/${encodeURIComponent(runnerId)}/${encodeURIComponent(instanceId)}/control`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  updateStrataInstanceConfig(
    runnerId: string,
    instanceId: string,
    input: UpdateRunnerStrataConfigInput,
  ): Promise<UpdateRunnerStrataConfigResponse> {
    return this.request<UpdateRunnerStrataConfigResponse>(
      `/api/strata/${encodeURIComponent(runnerId)}/${encodeURIComponent(instanceId)}/config`,
      {
        method: 'PUT',
        body: JSON.stringify(input),
      },
    );
  }

  getStrataMetrics(runnerId: string, instanceId: string): Promise<StrataTelemetrySnapshot> {
    return this.request<StrataTelemetrySnapshot>(
      `/api/strata/${encodeURIComponent(runnerId)}/${encodeURIComponent(instanceId)}/metrics`,
    );
  }

  getStrataCatalog(runnerId: string, instanceId: string): Promise<StrataCatalogResponse> {
    return this.request<StrataCatalogResponse>(
      `/api/strata/${encodeURIComponent(runnerId)}/${encodeURIComponent(instanceId)}/catalog`,
    );
  }

  getStrataLogs(
    runnerId: string,
    instanceId: string,
    lines = 200,
  ): Promise<{
    ok: boolean;
    instanceId: string;
    logPath: string | null;
    content: string;
    truncated: boolean;
    error?: string;
  }> {
    return this.request(
      `/api/strata/${encodeURIComponent(runnerId)}/${encodeURIComponent(instanceId)}/logs?lines=${encodeURIComponent(String(lines))}`,
    );
  }

  installStrataModel(
    runnerId: string,
    instanceId: string,
    input: StrataInstallModelInput,
  ): Promise<{ ok: boolean; job: StrataInstallJobStatus | null; strata?: StrataInstanceDto }> {
    return this.request<{ ok: boolean; job: StrataInstallJobStatus | null; strata?: StrataInstanceDto }>(
      `/api/strata/${encodeURIComponent(runnerId)}/${encodeURIComponent(instanceId)}/models/install`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  pullStrataModel(
    runnerId: string,
    instanceId: string,
    input: {
      sourceRunnerId: string;
      sourceInstanceId?: string;
      model: string;
      targetDataDir?: string;
    },
  ): Promise<{ ok: boolean; job: StrataInstallJobStatus | null; strata?: StrataInstanceDto }> {
    return this.request<{ ok: boolean; job: StrataInstallJobStatus | null; strata?: StrataInstanceDto }>(
      `/api/strata/${encodeURIComponent(runnerId)}/${encodeURIComponent(instanceId)}/models/pull`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  removeStrataModel(
    runnerId: string,
    instanceId: string,
    model: string,
    deleteFiles = false,
  ): Promise<{ ok: boolean; strata?: StrataInstanceDto }> {
    const qs = deleteFiles ? '?deleteFiles=true' : '';
    return this.request<{ ok: boolean; strata?: StrataInstanceDto }>(
      `/api/strata/${encodeURIComponent(runnerId)}/${encodeURIComponent(instanceId)}/models/${encodeURIComponent(model)}${qs}`,
      { method: 'DELETE' },
    );
  }

  switchStrataModel(
    runnerId: string,
    instanceId: string,
    model: string,
  ): Promise<StrataControlResponse> {
    return this.request<StrataControlResponse>(
      `/api/strata/${encodeURIComponent(runnerId)}/${encodeURIComponent(instanceId)}/models/switch`,
      {
        method: 'POST',
        body: JSON.stringify({ model }),
      },
    );
  }

  cancelStrataJob(
    runnerId: string,
    instanceId: string,
    jobId?: string,
  ): Promise<{ ok: boolean; job: StrataInstallJobStatus | null; error?: string | null }> {
    return this.request<{ ok: boolean; job: StrataInstallJobStatus | null; error?: string | null }>(
      `/api/strata/${encodeURIComponent(runnerId)}/${encodeURIComponent(instanceId)}/jobs/cancel`,
      {
        method: 'POST',
        body: JSON.stringify(jobId ? { jobId } : {}),
      },
    );
  }

  /** Builds the authenticated SSE stream URL for live Strata telemetry. */
  buildStrataStreamUrl(): string {
    const base = this.buildUrl('/api/strata/stream');
    const token = this.getToken();
    if (!token) return base;
    const params = new URLSearchParams();
    params.set('token', token);
    return `${base}?${params.toString()}`;
  }

  // ---- Benchmarks ----

  async listBenchmarkPresets(): Promise<BenchmarkPreset[]> {
    const res = await this.request<{ presets: BenchmarkPreset[] }>('/api/benchmarks/presets');
    return res.presets;
  }

  async listBenchmarkSuites(): Promise<BenchmarkSuiteDto[]> {
    const res = await this.request<{ suites: BenchmarkSuiteDto[] }>('/api/benchmarks/suites');
    return res.suites;
  }

  async createBenchmarkSuite(input: CreateBenchmarkSuiteInput): Promise<BenchmarkSuiteDto> {
    const res = await this.request<{ suite: BenchmarkSuiteDto }>('/api/benchmarks/suites', {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return res.suite;
  }

  async updateBenchmarkSuite(
    id: string,
    input: UpdateBenchmarkSuiteInput,
  ): Promise<BenchmarkSuiteDto> {
    const res = await this.request<{ suite: BenchmarkSuiteDto }>(
      `/api/benchmarks/suites/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
    return res.suite;
  }

  async deleteBenchmarkSuite(id: string): Promise<void> {
    await this.request<{ deleted: boolean }>(
      `/api/benchmarks/suites/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  }

  async listBenchmarkRuns(filter?: {
    suiteId?: string;
    mode?: BenchmarkMode;
    status?: BenchmarkRunStatus;
  }): Promise<BenchmarkRunDto[]> {
    const params = new URLSearchParams();
    if (filter?.suiteId) params.set('suiteId', filter.suiteId);
    if (filter?.mode) params.set('mode', filter.mode);
    if (filter?.status) params.set('status', filter.status);
    const qs = params.toString();
    const res = await this.request<{ runs: BenchmarkRunDto[] }>(
      `/api/benchmarks/runs${qs ? `?${qs}` : ''}`,
    );
    return res.runs;
  }

  async startBenchmarkRun(
    input: CreateBenchmarkRunInput,
  ): Promise<{ run: BenchmarkRunDto; cells: BenchmarkCellDto[] }> {
    return this.request<{ run: BenchmarkRunDto; cells: BenchmarkCellDto[] }>(
      '/api/benchmarks/runs',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async getBenchmarkRun(
    id: string,
  ): Promise<{ run: BenchmarkRunDto; cells: BenchmarkCellDto[] }> {
    return this.request<{ run: BenchmarkRunDto; cells: BenchmarkCellDto[] }>(
      `/api/benchmarks/runs/${encodeURIComponent(id)}`,
    );
  }

  async cancelBenchmarkRun(id: string): Promise<BenchmarkRunDto> {
    const res = await this.request<{ run: BenchmarkRunDto }>(
      `/api/benchmarks/runs/${encodeURIComponent(id)}/cancel`,
      { method: 'POST', body: JSON.stringify({}) },
    );
    return res.run;
  }

  async deleteBenchmarkRun(id: string): Promise<void> {
    await this.request<{ deleted: boolean }>(
      `/api/benchmarks/runs/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  }

  async reviewBenchmarkCell(
    runId: string,
    cellId: string,
    input: UpdateBenchmarkReviewInput,
  ): Promise<{ cell: BenchmarkCellDto | null; run: BenchmarkRunDto | null }> {
    return this.request<{ cell: BenchmarkCellDto | null; run: BenchmarkRunDto | null }>(
      `/api/benchmarks/runs/${encodeURIComponent(runId)}/cells/${encodeURIComponent(cellId)}/review`,
      {
        method: 'PATCH',
        body: JSON.stringify(input),
      },
    );
  }

  async captureBenchmarkRun(
    runId: string,
    input: TriggerBenchmarkCaptureInput = {},
  ): Promise<{ run: BenchmarkRunDto; cells: BenchmarkCellDto[] }> {
    return this.request<{ run: BenchmarkRunDto; cells: BenchmarkCellDto[] }>(
      `/api/benchmarks/runs/${encodeURIComponent(runId)}/capture`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  async judgeBenchmarkRun(
    runId: string,
    input: TriggerBenchmarkJudgeInput = {},
  ): Promise<{ run: BenchmarkRunDto; cells: BenchmarkCellDto[] }> {
    return this.request<{ run: BenchmarkRunDto; cells: BenchmarkCellDto[] }>(
      `/api/benchmarks/runs/${encodeURIComponent(runId)}/judge`,
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    );
  }

  buildBenchmarkStreamUrl(runId: string): string {
    const base = this.buildUrl(`/api/benchmarks/runs/${encodeURIComponent(runId)}/stream`);
    const token = this.getToken();
    if (!token) return base;
    const params = new URLSearchParams();
    params.set('token', token);
    return `${base}?${params.toString()}`;
  }

  async getDashboardOverview(): Promise<DashboardOverviewResponse> {
    return this.request<DashboardOverviewResponse>('/api/dashboard/overview');
  }

  async getDashboardAnalytics(params: {
    range?: AnalyticsRange;
    projectId?: string | null;
  } = {}): Promise<DashboardAnalyticsResponse> {
    const qs = new URLSearchParams();
    qs.set('range', params.range ?? '7d');
    if (params.projectId) qs.set('projectId', params.projectId);
    return this.request<DashboardAnalyticsResponse>(
      `/api/dashboard/analytics?${qs.toString()}`,
    );
  }

  async scanAllSecurity(): Promise<ScanAllSecurityResponse> {
    return this.request<ScanAllSecurityResponse>('/api/security/scan-all', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  }

  buildBenchmarkExportUrl(runId: string, format: 'json' | 'csv'): string {
    const base = this.buildUrl(`/api/benchmarks/runs/${encodeURIComponent(runId)}/export`);
    const params = new URLSearchParams();
    params.set('format', format);
    const token = this.getToken();
    if (token) params.set('token', token);
    return `${base}?${params.toString()}`;
  }
}

export const apiClient = new ApiClient({
  baseUrl: import.meta.env.VITE_API_URL ?? '',
});
