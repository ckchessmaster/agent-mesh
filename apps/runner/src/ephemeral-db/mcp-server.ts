import type { Readable, Writable } from 'node:stream';

export const EPHEMERAL_DB_MCP_PROTOCOL_VERSION = '2024-11-05';
export const EPHEMERAL_DB_MCP_SERVER_NAME = 'agentmesh-ephemeral-db';

export interface EphemeralDbJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface EphemeralDbJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface EphemeralDbMcpToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

export interface EphemeralDbMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const EPHEMERAL_DB_MCP_TOOLS: readonly EphemeralDbMcpToolDefinition[] = [
  {
    name: 'ephemeral_db_create',
    description:
      'Create (or reuse) an isolated ephemeral PostgreSQL database for this session on the dedicated non-prod CNPG cluster. Automatically selects the in-cluster or home-LAN endpoint based on the runner role.',
    inputSchema: {
      type: 'object',
      properties: {
        forceNew: {
          type: 'boolean',
          description: 'When true, provision a brand-new DB instead of reusing the session DB.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'ephemeral_db_drop',
    description: 'Drop an ephemeral test PostgreSQL database owned by this session.',
    inputSchema: {
      type: 'object',
      properties: {
        leaseId: { type: 'string', description: 'Lease ID or dbName to drop.' },
      },
      required: ['leaseId'],
      additionalProperties: false,
    },
  },
  {
    name: 'ephemeral_db_list',
    description: 'List active ephemeral test PostgreSQL databases owned by this session (no passwords).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

export interface EphemeralDbMcpServerOptions {
  apiBaseUrl: string;
  turnToken: string;
  runnerId?: string | null;
  fetchImpl?: typeof fetch;
}

export class EphemeralDbMcpServer {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: EphemeralDbMcpServerOptions) {
    this.baseUrl = options.apiBaseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  async handleRequest(
    request: EphemeralDbJsonRpcRequest,
  ): Promise<EphemeralDbJsonRpcResponse | null> {
    const id = request.id ?? null;
    if (request.id === undefined) {
      return null;
    }

    if (request.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: EPHEMERAL_DB_MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: EPHEMERAL_DB_MCP_SERVER_NAME, version: '1.0.0' },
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
        result: { tools: EPHEMERAL_DB_MCP_TOOLS },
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
  ): Promise<EphemeralDbMcpToolResult> {
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.options.turnToken}`,
      };
      if (name === 'ephemeral_db_list') {
        const res = await this.fetchImpl(`${this.baseUrl}/api/runner/ephemeral-dbs`, {
          method: 'GET',
          headers,
        });
        return this.formatFetchResult(res);
      }
      if (name === 'ephemeral_db_create') {
        const body: Record<string, unknown> = {};
        if (this.options.runnerId) body.runnerId = this.options.runnerId;
        if (typeof args.forceNew === 'boolean') body.forceNew = args.forceNew;
        const res = await this.fetchImpl(`${this.baseUrl}/api/runner/ephemeral-dbs`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        return this.formatFetchResult(res);
      }
      if (name === 'ephemeral_db_drop') {
        const ref = typeof args.leaseId === 'string' ? args.leaseId.trim() : '';
        if (!ref) {
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ error: 'leaseId is required' }) }],
          };
        }
        const res = await this.fetchImpl(
          `${this.baseUrl}/api/runner/ephemeral-dbs/${encodeURIComponent(ref)}`,
          { method: 'DELETE', headers },
        );
        return this.formatFetchResult(res);
      }
      return {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error: `Unknown tool: ${name}` }) }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: err instanceof Error ? err.message : String(err),
            }),
          },
        ],
      };
    }
  }

  private async formatFetchResult(res: Response): Promise<EphemeralDbMcpToolResult> {
    const text = await res.text();
    return {
      isError: !res.ok,
      content: [{ type: 'text', text: text || '{}' }],
    };
  }
}

export function parseEphemeralDbMcpCliArgs(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): { apiBaseUrl: string; turnToken: string; runnerId: string | null } {
  let apiBaseUrl = env.AGENTMESH_EPHEMERAL_DB_API_URL?.trim() ?? '';
  let turnToken = env.AGENTMESH_EPHEMERAL_DB_TURN_TOKEN?.trim() ?? '';
  let runnerId: string | null = env.AGENTMESH_EPHEMERAL_DB_RUNNER_ID?.trim() || null;

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === '--api-url' && args[i + 1]) {
      apiBaseUrl = args[i + 1]!.trim();
      i += 1;
    } else if (flag === '--turn-token' && args[i + 1]) {
      turnToken = args[i + 1]!.trim();
      i += 1;
    } else if (flag === '--runner-id' && args[i + 1]) {
      runnerId = args[i + 1]!.trim() || null;
      i += 1;
    }
  }

  return { apiBaseUrl, turnToken, runnerId };
}

export interface RunEphemeralDbMcpServerStdioOptions extends EphemeralDbMcpServerOptions {
  stdin?: Readable;
  stdout?: Writable;
}

export async function runEphemeralDbMcpServerStdio(
  options: RunEphemeralDbMcpServerStdioOptions,
): Promise<void> {
  const server = new EphemeralDbMcpServer(options);
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;

  let buffer = '';
  let processing = Promise.resolve();

  const handleLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: EphemeralDbJsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as EphemeralDbJsonRpcRequest;
    } catch {
      const errRes: EphemeralDbJsonRpcResponse = {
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
