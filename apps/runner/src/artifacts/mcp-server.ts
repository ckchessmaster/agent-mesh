import type { Readable, Writable } from 'node:stream';

export const ARTIFACTS_MCP_PROTOCOL_VERSION = '2024-11-05';
export const ARTIFACTS_MCP_SERVER_NAME = 'agentmesh-artifacts';

export interface ArtifactsJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface ArtifactsJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface ArtifactsMcpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface ArtifactsMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const SESSION_ARTIFACT_TOOLS: readonly ArtifactsMcpToolDefinition[] = [
  {
    name: 'session_artifact_upload',
    description:
      'Upload (or update) a session-scoped artifact for the current session. Artifacts are documents the user can view in the session UI (reports, specs, notes). Re-uploading the same name updates the existing artifact and bumps its version.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Artifact name (e.g. "qa-report.md" or "Release Notes"). Max 200 chars.',
        },
        content: { type: 'string', description: 'Artifact content (max 1 MiB).' },
        kind: {
          type: 'string',
          enum: [
            'spec',
            'plan',
            'handoff_brief',
            'diff',
            'qa_report',
            'pr_review',
            'release_notes',
            'screenshot',
            'custom',
          ],
          description: 'Optional artifact kind; inferred from the name when omitted.',
        },
        contentType: {
          type: 'string',
          description: 'Optional content type (text/* or application/json); defaults to text/markdown.',
        },
      },
      required: ['name', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_artifact_list',
    description: 'List session-scoped artifacts attached to the current session.',
    inputSchema: {
      type: 'object',
      properties: {
        includeContent: {
          type: 'boolean',
          description: 'When false, omit artifact bodies from the response (default true).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'session_artifact_get',
    description:
      'Read one session-scoped artifact by id or name (provide exactly one of artifactId / name).',
    inputSchema: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'Artifact id to read.' },
        name: { type: 'string', description: 'Artifact name to read.' },
      },
      additionalProperties: false,
    },
  },
];

const PROJECT_ARTIFACT_TOOLS: readonly ArtifactsMcpToolDefinition[] = [
  {
    name: 'project_artifact_upload',
    description:
      'Upload (or update) a project-scoped artifact for the current project. Project artifacts persist beyond this session and are readable via the AgentMesh project dashboard and external MCP API.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Artifact name (e.g. "spec.md" or "architecture.md"). Max 200 chars.',
        },
        content: { type: 'string', description: 'Artifact content (max 1 MiB).' },
        kind: {
          type: 'string',
          enum: [
            'spec',
            'plan',
            'handoff_brief',
            'diff',
            'qa_report',
            'pr_review',
            'release_notes',
            'screenshot',
            'custom',
          ],
          description: 'Optional artifact kind; inferred from the name when omitted.',
        },
        contentType: {
          type: 'string',
          description: 'Optional content type (text/* or application/json); defaults to text/markdown.',
        },
      },
      required: ['name', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'project_artifact_list',
    description: 'List project-scoped artifacts for the current project.',
    inputSchema: {
      type: 'object',
      properties: {
        includeContent: {
          type: 'boolean',
          description: 'When false, omit artifact bodies from the response (default true).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'project_artifact_get',
    description:
      'Read one project-scoped artifact by id or name (provide exactly one of artifactId / name).',
    inputSchema: {
      type: 'object',
      properties: {
        artifactId: { type: 'string', description: 'Artifact id to read.' },
        name: { type: 'string', description: 'Artifact name to read.' },
      },
      additionalProperties: false,
    },
  },
];

/**
 * Tool list for a turn: project tools only appear when the session has a project.
 * In read-only Plan Mode, `project_artifact_upload` is omitted so agents cannot
 * mutate durable cross-session project artifacts without Autopilot mode.
 */
export function listArtifactsMcpTools(
  hasProject: boolean,
  planMode = false,
): ArtifactsMcpToolDefinition[] {
  if (!hasProject) {
    return [...SESSION_ARTIFACT_TOOLS];
  }
  const projectTools = planMode
    ? PROJECT_ARTIFACT_TOOLS.filter((tool) => tool.name !== 'project_artifact_upload')
    : PROJECT_ARTIFACT_TOOLS;
  return [...SESSION_ARTIFACT_TOOLS, ...projectTools];
}

export interface ArtifactsMcpServerOptions {
  apiBaseUrl: string;
  turnToken: string;
  projectId?: string | null;
  sessionId?: string | null;
  turnId?: string | null;
  /** When true (read-only Plan Mode), durable `project_artifact_upload` is disabled. */
  planMode?: boolean;
  fetchImpl?: typeof fetch;
}

export class ArtifactsMcpServer {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ArtifactsMcpServerOptions) {
    this.baseUrl = options.apiBaseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async handleRequest(
    request: ArtifactsJsonRpcRequest,
  ): Promise<ArtifactsJsonRpcResponse | null> {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId = Object.prototype.hasOwnProperty.call(request, 'id') && request.id !== undefined;
    const id = hasId ? request.id! : null;

    if (typeof request.method !== 'string' || !request.method) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    if (!hasId) {
      return null;
    }

    if (request.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: ARTIFACTS_MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: ARTIFACTS_MCP_SERVER_NAME, version: '1.0.0' },
        },
      };
    }

    if (request.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (request.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: listArtifactsMcpTools(
            Boolean(this.options.projectId),
            this.options.planMode === true,
          ),
        },
      };
    }

    if (request.method === 'tools/call') {
      const name = typeof request.params?.name === 'string' ? request.params.name : '';
      const args =
        request.params?.arguments &&
        typeof request.params.arguments === 'object' &&
        !Array.isArray(request.params.arguments)
          ? (request.params.arguments as Record<string, unknown>)
          : {};
      const result = await this.callTool(name, args);
      return { jsonrpc: '2.0', id, result };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${request.method}` },
    };
  }

  private async callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ArtifactsMcpToolResult> {
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.options.turnToken}`,
      };
      const isProject = name.startsWith('project_');
      if (isProject && !this.options.projectId) {
        return this.toolError(
          'This session is not attached to a project, so project-scoped artifact tools are unavailable.',
        );
      }
      if (name === 'project_artifact_upload' && this.options.planMode === true) {
        return this.toolError(
          'Plan Mode is read-only for durable project artifacts. Use session_artifact_upload for this session or ask the user to switch to Autopilot.',
        );
      }

      if (name === 'session_artifact_upload' || name === 'project_artifact_upload') {
        const artifactName = typeof args.name === 'string' ? args.name.trim() : '';
        const content = typeof args.content === 'string' ? args.content : undefined;
        if (!artifactName || content === undefined) {
          return this.toolError('name and content are required.');
        }
        const body: Record<string, unknown> = { name: artifactName, content };
        if (typeof args.kind === 'string' && args.kind) body.kind = args.kind;
        if (typeof args.contentType === 'string' && args.contentType) {
          body.contentType = args.contentType;
        }
        const res = await this.fetchImpl(
          `${this.baseUrl}/api/runner/artifacts/${isProject ? 'project' : 'session'}`,
          {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
        );
        return this.formatFetchResult(res);
      }

      if (name === 'session_artifact_list' || name === 'project_artifact_list') {
        const query = new URLSearchParams();
        if (args.includeContent === false) query.set('includeContent', 'false');
        const qs = query.toString();
        const res = await this.fetchImpl(
          `${this.baseUrl}/api/runner/artifacts/${isProject ? 'project' : 'session'}${qs ? `?${qs}` : ''}`,
          { method: 'GET', headers },
        );
        return this.formatFetchResult(res);
      }

      if (name === 'session_artifact_get' || name === 'project_artifact_get') {
        const artifactId = typeof args.artifactId === 'string' ? args.artifactId.trim() : '';
        const artifactName = typeof args.name === 'string' ? args.name.trim() : '';
        if (!artifactId && !artifactName) {
          return this.toolError('Provide either artifactId or name.');
        }
        const query = new URLSearchParams();
        if (artifactId) query.set('artifactId', artifactId);
        if (artifactName) query.set('name', artifactName);
        const res = await this.fetchImpl(
          `${this.baseUrl}/api/runner/artifacts/${isProject ? 'project' : 'session'}/lookup?${query.toString()}`,
          { method: 'GET', headers },
        );
        return this.formatFetchResult(res);
      }

      return this.toolError(`Unknown tool: ${name}`);
    } catch (err) {
      return this.toolError(err instanceof Error ? err.message : String(err));
    }
  }

  private toolError(message: string): ArtifactsMcpToolResult {
    return {
      isError: true,
      content: [{ type: 'text', text: JSON.stringify({ error: message }) }],
    };
  }

  private async formatFetchResult(res: Response): Promise<ArtifactsMcpToolResult> {
    const text = await res.text();
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: text || '{}' }],
    };
  }
}

export function parseArtifactsMcpCliArgs(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): {
  apiBaseUrl: string;
  turnToken: string;
  projectId: string | null;
  sessionId: string | null;
  turnId: string | null;
  planMode: boolean;
} {
  let apiBaseUrl = env.AGENTMESH_ARTIFACT_API_URL?.trim() ?? '';
  let turnToken = env.AGENTMESH_ARTIFACT_TURN_TOKEN?.trim() ?? '';
  let projectId: string | null = env.AGENTMESH_ARTIFACT_PROJECT_ID?.trim() || null;
  let sessionId: string | null = env.AGENTMESH_ARTIFACT_SESSION_ID?.trim() || null;
  let turnId: string | null = env.AGENTMESH_ARTIFACT_TURN_ID?.trim() || null;
  const planModeEnv = env.AGENTMESH_ARTIFACT_PLAN_MODE?.trim().toLowerCase();
  let planMode = planModeEnv === '1' || planModeEnv === 'true';

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === '--api-url' && args[i + 1]) {
      apiBaseUrl = args[i + 1]!.trim();
      i += 1;
    } else if (flag === '--token' && args[i + 1]) {
      turnToken = args[i + 1]!.trim();
      i += 1;
    } else if (flag === '--project-id' && args[i + 1]) {
      projectId = args[i + 1]!.trim() || null;
      i += 1;
    } else if (flag === '--session-id' && args[i + 1]) {
      sessionId = args[i + 1]!.trim() || null;
      i += 1;
    } else if (flag === '--turn-id' && args[i + 1]) {
      turnId = args[i + 1]!.trim() || null;
      i += 1;
    } else if (flag === '--plan-mode') {
      planMode = true;
    }
  }

  return { apiBaseUrl, turnToken, projectId, sessionId, turnId, planMode };
}

export interface RunArtifactsMcpServerStdioOptions extends ArtifactsMcpServerOptions {
  stdin?: Readable;
  stdout?: Writable;
}

function safeWriteJsonRpc(stdout: Writable, message: ArtifactsJsonRpcResponse): void {
  if (stdout.destroyed || !stdout.writable) return;
  try {
    stdout.write(`${JSON.stringify(message)}\n`);
  } catch {
    // Ignore write failures (e.g. broken pipe) so subsequent lines remain unpoisoned.
  }
}

export async function runArtifactsMcpServerStdio(
  options: RunArtifactsMcpServerStdioOptions,
): Promise<void> {
  const server = new ArtifactsMcpServer(options);
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;

  let buffer = '';
  let processing = Promise.resolve();

  const handleLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      safeWriteJsonRpc(stdout, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    try {
      const res = await server.handleRequest(parsed as ArtifactsJsonRpcRequest);
      if (res) {
        safeWriteJsonRpc(stdout, res);
      }
    } catch (err) {
      const rawId =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? ((parsed as { id?: string | number | null }).id ?? null)
          : null;
      safeWriteJsonRpc(stdout, {
        jsonrpc: '2.0',
        id: rawId,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  };

  await new Promise<void>((resolve) => {
    stdin.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        processing = processing.then(() => handleLine(line)).catch(() => undefined);
      }
    });

    stdin.once('end', () => {
      if (buffer.trim()) {
        const tail = buffer;
        buffer = '';
        processing = processing.then(() => handleLine(tail)).catch(() => undefined);
      }
      void processing.finally(() => resolve());
    });

    stdin.resume();
  });
}