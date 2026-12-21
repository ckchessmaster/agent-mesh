import type { Readable, Writable } from 'node:stream';

export const MEMORY_MCP_PROTOCOL_VERSION = '2024-11-05';
export const MEMORY_MCP_SERVER_NAME = 'agentmesh-memory';

export interface MemoryJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface MemoryJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type MemoryMcpToolContent = { type: 'text'; text: string };

export interface MemoryMcpToolResult {
  content: MemoryMcpToolContent[];
  isError?: boolean;
}

export interface MemoryMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MEMORY_MCP_TOOLS: readonly MemoryMcpToolDefinition[] = [
  {
    name: 'memory_search',
    description:
      'Search persistent AgentMesh memories (global + this project) via full-text search. Use before assuming you lack context about user preferences, repo conventions, architecture decisions, or past troubleshooting.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search terms (natural language or exact identifiers/flags/paths).',
        },
        scope: {
          type: 'string',
          enum: ['all', 'global', 'project'],
          description: 'Limit to global memories, this project, or both (default: all).',
        },
        category: {
          type: 'string',
          enum: ['preference', 'architecture', 'convention', 'fact', 'workflow', 'troubleshooting', 'other'],
          description: 'Optional category filter.',
        },
        tags: {
          type: 'string',
          description: 'Optional comma-separated tags; a memory must contain all of them.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 10,
          description: 'Maximum number of memories to return.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'memory_get',
    description: 'Read a single persistent memory (full content) by id.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory id (from search results or the loaded memory block).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_save',
    description:
      'Save a new durable memory (user preference, repo convention, architecture fact, workflow, or troubleshooting lesson). Never save secrets, credentials, API keys, or tokens.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short descriptive title (max 200 chars).' },
        content: {
          type: 'string',
          description: 'Markdown memory body with the durable knowledge (max 32,000 chars).',
        },
        scope: {
          type: 'string',
          enum: ['global', 'project'],
          description: 'Global memories apply everywhere; project memories apply to the current project (default: project when the session has one).',
        },
        category: {
          type: 'string',
          enum: ['preference', 'architecture', 'convention', 'fact', 'workflow', 'troubleshooting', 'other'],
        },
        tags: {
          type: 'string',
          description:
            'Optional comma-separated tags for filtering (e.g. "git,conventions"). Use at most 6 focused tags; extras are dropped.',
        },
      },
      required: ['title', 'content'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_update',
    description:
      'Update an existing memory by id (title, content, category, or tags). Pinned state and scope cannot be changed by models.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory id to update.' },
        title: { type: 'string', description: 'New title (optional).' },
        content: { type: 'string', description: 'New Markdown body (optional).' },
        category: {
          type: 'string',
          enum: ['preference', 'architecture', 'convention', 'fact', 'workflow', 'troubleshooting', 'other'],
        },
        tags: {
          type: 'string',
          description:
            'Replacement comma-separated tag list (optional). Use at most 6 focused tags; extras are dropped.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_delete',
    description:
      'Delete an agent-created, non-pinned memory by id. Pinned and user-created memories are protected and cannot be deleted by models.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory id to delete.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

export interface MemoryApiErrorPayload {
  errorCode: string;
  message: string;
  status?: number;
}

export class MemoryMcpError extends Error {
  readonly payload: MemoryApiErrorPayload;
  constructor(payload: MemoryApiErrorPayload) {
    super(payload.message);
    this.name = 'MemoryMcpError';
    this.payload = payload;
  }
}

export interface MemoryApiClient {
  request<T = unknown>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T>;
}

function normalizeMemoryApiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.search = '';
    parsed.hash = '';
    parsed.pathname = parsed.pathname.replace(/\/ws\/runner\/?$/i, '') || '/';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return trimmed.replace(/\/ws\/runner\/?$/i, '').replace(/\/+$/, '');
  }
}

/** HTTP client for the server's `/api/runner/memories/*` endpoints (turn-token auth). */
export function createMemoryApiClient(options: {
  apiBaseUrl: string;
  turnToken: string;
  fetchImpl?: typeof fetch;
}): MemoryApiClient {
  const fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  const baseUrl = normalizeMemoryApiBaseUrl(options.apiBaseUrl);

  return {
    async request<T>(
      method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
      path: string,
      body?: unknown,
    ): Promise<T> {
      const url = `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
      const response = await fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${options.turnToken}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

      let parsed: unknown = null;
      const text = await response.text();
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = null;
        }
      }

      if (!response.ok) {
        const record = (parsed ?? {}) as { message?: unknown; error?: unknown };
        throw new MemoryMcpError({
          errorCode:
            typeof record.error === 'string' && record.error ? record.error : 'memory_api_error',
          message:
            typeof record.message === 'string' && record.message
              ? record.message
              : `Memory API request failed (${response.status})`,
          status: response.status,
        });
      }

      return parsed as T;
    },
  };
}

export interface MemoryMcpServerOptions {
  apiBaseUrl: string;
  turnToken: string;
  fetchImpl?: typeof fetch;
  projectId?: string | null;
  sessionId?: string | null;
  turnId?: string | null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asTags(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const tags = value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    return tags.length > 0 ? tags : undefined;
  }
  const raw = asString(value);
  if (!raw) return undefined;
  const tags = raw
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  return tags.length > 0 ? tags : undefined;
}

function formatErrorPayload(err: unknown): MemoryApiErrorPayload {
  if (err instanceof MemoryMcpError) {
    return err.payload;
  }
  return {
    errorCode: 'memory_mcp_error',
    message: err instanceof Error ? err.message : String(err),
  };
}

/**
 * In-process MCP stdio JSON-RPC 2.0 server exposing the `agentmesh-memory`
 * tools. Talks to the AgentMesh server over HTTP with a short-lived scoped
 * turn token (never the user API key or runner master secret).
 */
export class MemoryMcpServer {
  private readonly client: MemoryApiClient;
  private readonly projectId: string | null;
  private readonly sessionId: string | null;
  private readonly turnId: string | null;

  constructor(options: MemoryMcpServerOptions) {
    this.client = createMemoryApiClient({
      apiBaseUrl: options.apiBaseUrl,
      turnToken: options.turnToken,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    this.projectId = options.projectId ?? null;
    this.sessionId = options.sessionId ?? null;
    this.turnId = options.turnId ?? null;
  }

  async handleRequest(req: MemoryJsonRpcRequest): Promise<MemoryJsonRpcResponse | null> {
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
      return null;
    }

    if (req.method === 'initialize') {
      const response: MemoryJsonRpcResponse = {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MEMORY_MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: MEMORY_MCP_SERVER_NAME,
            version: '3.0.0',
          },
        },
      };
      return hasId ? response : null;
    }

    if (req.method === 'ping') {
      return hasId ? { jsonrpc: '2.0', id, result: {} } : null;
    }

    if (req.method === 'tools/list') {
      return hasId
        ? {
            jsonrpc: '2.0',
            id,
            result: {
              tools: MEMORY_MCP_TOOLS,
            },
          }
        : null;
    }

    if (req.method === 'tools/call') {
      const params = req.params ?? {};
      const name = typeof params.name === 'string' ? params.name : '';
      const args =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      const toolResult = await this.callTool(name, args);
      return hasId ? { jsonrpc: '2.0', id, result: toolResult } : null;
    }

    if (!hasId) {
      return null;
    }

    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${req.method}`,
      },
    };
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<MemoryMcpToolResult> {
    try {
      switch (name) {
        case 'memory_search': {
          const params = new URLSearchParams();
          const query = asString(args.query);
          if (query) params.set('q', query);
          const scope = asString(args.scope);
          if (scope && scope !== 'all') params.set('scope', scope);
          const category = asString(args.category);
          if (category) params.set('category', category);
          const tags = asTags(args.tags);
          if (tags) params.set('tags', tags.join(','));
          const limit = typeof args.limit === 'number' ? args.limit : undefined;
          if (limit) params.set('limit', String(limit));

          const qs = params.toString();
          const result = await this.client.request<{ memories: unknown[]; total: number }>(
            'GET',
            `/api/runner/memories/search${qs ? `?${qs}` : ''}`,
          );
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  memories: result.memories ?? [],
                  total: result.total ?? (result.memories?.length ?? 0),
                }),
              },
            ],
          };
        }

        case 'memory_get': {
          const id = asString(args.id);
          if (!id) {
            throw new MemoryMcpError({
              errorCode: 'memory_validation_error',
              message: 'memory_get requires a non-empty id.',
            });
          }
          const result = await this.client.request<{ memory: unknown }>(
            'GET',
            `/api/runner/memories/${encodeURIComponent(id)}`,
          );
          return { content: [{ type: 'text', text: JSON.stringify(result.memory ?? null) }] };
        }

        case 'memory_save': {
          const title = asString(args.title);
          const content = asString(args.content);
          if (!title || !content) {
            throw new MemoryMcpError({
              errorCode: 'memory_validation_error',
              message: 'memory_save requires non-empty title and content.',
            });
          }
          const scope = asString(args.scope);
          const category = asString(args.category);
          const tags = asTags(args.tags);
          const result = await this.client.request<{ memory: unknown }>(
            'POST',
            '/api/runner/memories',
            {
              title,
              content,
              ...(scope === 'global' || scope === 'project' ? { scope } : {}),
              ...(category ? { category } : {}),
              ...(tags ? { tags } : {}),
            },
          );
          return {
            content: [
              { type: 'text', text: JSON.stringify({ ...(result.memory as object), saved: true }) },
            ],
          };
        }

        case 'memory_update': {
          const id = asString(args.id);
          if (!id) {
            throw new MemoryMcpError({
              errorCode: 'memory_validation_error',
              message: 'memory_update requires a non-empty id.',
            });
          }
          const title = asString(args.title);
          const content = asString(args.content);
          const category = asString(args.category);
          const tags = asTags(args.tags);
          if (title === undefined && content === undefined && category === undefined && tags === undefined) {
            throw new MemoryMcpError({
              errorCode: 'memory_validation_error',
              message: 'memory_update requires at least one of title, content, category, or tags.',
            });
          }
          const result = await this.client.request<{ memory: unknown }>(
            'PATCH',
            `/api/runner/memories/${encodeURIComponent(id)}`,
            {
              ...(title !== undefined ? { title } : {}),
              ...(content !== undefined ? { content } : {}),
              ...(category !== undefined ? { category } : {}),
              ...(tags !== undefined ? { tags } : {}),
            },
          );
          return { content: [{ type: 'text', text: JSON.stringify(result.memory ?? null) }] };
        }

        case 'memory_delete': {
          const id = asString(args.id);
          if (!id) {
            throw new MemoryMcpError({
              errorCode: 'memory_validation_error',
              message: 'memory_delete requires a non-empty id.',
            });
          }
          await this.client.request('DELETE', `/api/runner/memories/${encodeURIComponent(id)}`);
          return { content: [{ type: 'text', text: JSON.stringify({ deleted: true, id }) }] };
        }

        default:
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  errorCode: 'memory_validation_error',
                  message: `Unknown tool "${name}"`,
                }),
              },
            ],
          };
      }
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify(formatErrorPayload(err)) }],
      };
    }
  }

  /** Non-secret session metadata echoed for observability/tests. */
  getSessionInfo(): { projectId: string | null; sessionId: string | null; turnId: string | null } {
    return { projectId: this.projectId, sessionId: this.sessionId, turnId: this.turnId };
  }
}

export interface ParsedMemoryMcpCliArgs {
  apiBaseUrl: string;
  turnToken: string;
  projectId: string | null;
  sessionId: string | null;
  turnId: string | null;
}

/**
 * Parses the `--memory-mcp-server` subprocess arguments. The turn token and
 * API URL are normally provided via environment variables (so the token never
 * appears in the process list); CLI flags act as fallbacks/overrides.
 */
export function parseMemoryMcpCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedMemoryMcpCliArgs {
  let apiBaseUrl = env.AGENTMESH_MEMORY_API_URL?.trim() ?? '';
  let turnToken = env.AGENTMESH_MEMORY_TURN_TOKEN?.trim() ?? '';
  let projectId = env.AGENTMESH_MEMORY_PROJECT_ID?.trim() || null;
  let sessionId = env.AGENTMESH_MEMORY_SESSION_ID?.trim() || null;
  let turnId = env.AGENTMESH_MEMORY_TURN_ID?.trim() || null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--api-url' && argv[i + 1]) {
      apiBaseUrl = argv[++i]!;
    } else if (arg.startsWith('--api-url=')) {
      apiBaseUrl = arg.slice('--api-url='.length);
    } else if (arg === '--token' && argv[i + 1]) {
      turnToken = argv[++i]!;
    } else if (arg.startsWith('--token=')) {
      turnToken = arg.slice('--token='.length);
    } else if (arg === '--project-id' && argv[i + 1]) {
      projectId = argv[++i]!;
    } else if (arg.startsWith('--project-id=')) {
      projectId = arg.slice('--project-id='.length);
    } else if (arg === '--session-id' && argv[i + 1]) {
      sessionId = argv[++i]!;
    } else if (arg.startsWith('--session-id=')) {
      sessionId = arg.slice('--session-id='.length);
    } else if (arg === '--turn-id' && argv[i + 1]) {
      turnId = argv[++i]!;
    } else if (arg.startsWith('--turn-id=')) {
      turnId = arg.slice('--turn-id='.length);
    }
  }

  if (!apiBaseUrl) {
    throw new Error(
      'agentmesh-memory MCP server requires AGENTMESH_MEMORY_API_URL (or --api-url).',
    );
  }
  if (!turnToken) {
    throw new Error(
      'agentmesh-memory MCP server requires AGENTMESH_MEMORY_TURN_TOKEN (or --token).',
    );
  }

  return { apiBaseUrl, turnToken, projectId, sessionId, turnId };
}

export interface RunMemoryMcpServerStdioOptions extends MemoryMcpServerOptions {
  stdin?: Readable;
  stdout?: Writable;
}

/**
 * Runs the `agentmesh-memory` MCP server over stdio until stdin closes.
 */
export async function runMemoryMcpServerStdio(
  options: RunMemoryMcpServerStdioOptions,
): Promise<void> {
  const server = new MemoryMcpServer(options);

  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;

  let buffer = '';
  let processing = Promise.resolve();

  const handleLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: MemoryJsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as MemoryJsonRpcRequest;
    } catch {
      const errRes: MemoryJsonRpcResponse = {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      };
      stdout.write(`${JSON.stringify(errRes)}\n`);
      return;
    }

    const res = await server.handleRequest(parsed);
    if (res) {
      stdout.write(`${JSON.stringify(res)}\n`);
    }
  };

  await new Promise<void>((resolve) => {
    stdin.on('data', (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        processing = processing.then(() => handleLine(line));
      }
    });

    stdin.once('end', () => {
      if (buffer.trim()) {
        const tail = buffer;
        buffer = '';
        processing = processing.then(() => handleLine(tail));
      }
      void processing.finally(() => resolve());
    });

    stdin.resume();
  });
}