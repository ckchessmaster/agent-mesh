import fs from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';
import type { TurnSkillCatalogEntry } from '@agentmesh/shared';

export const SKILLS_MCP_PROTOCOL_VERSION = '2024-11-05';
export const SKILLS_MCP_SERVER_NAME = 'agentmesh-skills';

export interface SkillsJsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface SkillsJsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type SkillsMcpToolContent = { type: 'text'; text: string };

export interface SkillsMcpToolResult {
  content: SkillsMcpToolContent[];
  isError?: boolean;
}

export interface SkillsMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const SKILLS_MCP_TOOLS: readonly SkillsMcpToolDefinition[] = [
  {
    name: 'skill_get',
    description:
      'Load the full Markdown instructions for an AgentMesh auto-trigger custom skill by name, slashCommand, or id. Call this only when the user request is relevant to the skill description.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Skill name, slash command (e.g. "/memory"), or skill id.',
        },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  {
    name: 'skill_list',
    description: 'List all auto-trigger custom skills available in this turn (metadata only).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

export interface SkillsMcpServerOptions {
  skillsFilePath?: string;
  skills?: readonly TurnSkillCatalogEntry[];
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export class SkillsMcpServer {
  private readonly skillsFilePath: string | null;
  private readonly inlineSkills: readonly TurnSkillCatalogEntry[] | null;

  constructor(options: SkillsMcpServerOptions) {
    this.skillsFilePath = options.skillsFilePath?.trim() || null;
    this.inlineSkills = options.skills ?? null;
  }

  private async loadSkills(): Promise<TurnSkillCatalogEntry[]> {
    if (this.inlineSkills !== null) {
      return [...this.inlineSkills];
    }
    if (!this.skillsFilePath) {
      return [];
    }
    const raw = await fs.readFile(this.skillsFilePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed as TurnSkillCatalogEntry[];
    }
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray((parsed as { skills?: unknown }).skills)
    ) {
      return (parsed as { skills: TurnSkillCatalogEntry[] }).skills;
    }
    return [];
  }

  async handleRequest(req: SkillsJsonRpcRequest): Promise<SkillsJsonRpcResponse | null> {
    const hasId = req.id !== undefined && req.id !== null;
    const id = req.id ?? null;

    if (req.method === 'notifications/initialized' || req.method === 'initialized') {
      return null;
    }

    if (req.method === 'initialize') {
      return hasId
        ? {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: SKILLS_MCP_PROTOCOL_VERSION,
              capabilities: {
                tools: {},
              },
              serverInfo: {
                name: SKILLS_MCP_SERVER_NAME,
                version: '3.0.0',
              },
            },
          }
        : null;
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
              tools: SKILLS_MCP_TOOLS,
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

  async callTool(name: string, args: Record<string, unknown>): Promise<SkillsMcpToolResult> {
    try {
      const skills = await this.loadSkills();

      switch (name) {
        case 'skill_list': {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  skills: skills.map((s) => ({
                    id: s.id,
                    name: s.name,
                    description: s.description,
                    slashCommand: s.slashCommand,
                    projectId: s.projectId,
                  })),
                }),
              },
            ],
          };
        }

        case 'skill_get': {
          const rawName = asNonEmptyString(args.name);
          if (!rawName) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    errorCode: 'skill_validation_error',
                    message: 'skill_get requires a non-empty name.',
                  }),
                },
              ],
            };
          }

          const query = rawName.toLowerCase();
          const queryWithSlash = query.startsWith('/') ? query : `/${query}`;

          const matched =
            skills.find((s) => s.id.toLowerCase() === query) ??
            skills.find((s) => s.name.trim().toLowerCase() === query) ??
            skills.find(
              (s) =>
                s.slashCommand != null &&
                (s.slashCommand.toLowerCase() === query ||
                  s.slashCommand.toLowerCase() === queryWithSlash),
            );

          if (!matched) {
            return {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    errorCode: 'skill_not_found',
                    message: `Skill "${rawName}" not found in this turn's auto-trigger catalog.`,
                    availableSkills: skills.map((s) => s.name),
                  }),
                },
              ],
            };
          }

          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  id: matched.id,
                  name: matched.name,
                  description: matched.description,
                  slashCommand: matched.slashCommand,
                  projectId: matched.projectId,
                  content: matched.content,
                }),
              },
            ],
          };
        }

        default:
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  errorCode: 'skill_validation_error',
                  message: `Unknown tool "${name}"`,
                }),
              },
            ],
          };
      }
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              errorCode: 'skill_io_error',
              message: err instanceof Error ? err.message : String(err),
            }),
          },
        ],
      };
    }
  }
}

export interface ParsedSkillsMcpCliArgs {
  skillsFilePath: string;
}

export function parseSkillsMcpCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedSkillsMcpCliArgs {
  let skillsFilePath = env.AGENTMESH_SKILLS_FILE?.trim() ?? '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--skills-file' && argv[i + 1]) {
      skillsFilePath = argv[++i]!;
    } else if (arg.startsWith('--skills-file=')) {
      skillsFilePath = arg.slice('--skills-file='.length);
    }
  }

  if (!skillsFilePath) {
    throw new Error(
      'agentmesh-skills MCP server requires AGENTMESH_SKILLS_FILE (or --skills-file).',
    );
  }

  return { skillsFilePath };
}

export interface RunSkillsMcpServerStdioOptions extends SkillsMcpServerOptions {
  stdin?: Readable;
  stdout?: Writable;
}

export async function runSkillsMcpServerStdio(
  options: RunSkillsMcpServerStdioOptions,
): Promise<void> {
  const server = new SkillsMcpServer(options);

  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;

  let buffer = '';
  let processing = Promise.resolve();

  const handleLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: SkillsJsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as SkillsJsonRpcRequest;
    } catch {
      const errRes: SkillsJsonRpcResponse = {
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
      buffer += chunk.toString();
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        processing = processing.then(() => handleLine(line));
      }
    });
    stdin.on('end', () => {
      if (buffer.trim()) {
        processing = processing.then(() => handleLine(buffer));
      }
      void processing.finally(resolve);
    });
    stdin.resume();
  });
}

export function buildSkillsSystemPrompt(skills: readonly TurnSkillCatalogEntry[]): string {
  if (skills.length === 0) return '';
  const lines = [
    '[AgentMesh Auto-Trigger Skills]',
    'The following custom skills are available for this session. Only load a skill with `skill_get` (from the `agentmesh-skills` MCP server) when the user request is relevant to its description:',
  ];
  for (const skill of skills) {
    const slash = skill.slashCommand ? ` (${skill.slashCommand})` : '';
    const desc = skill.description?.trim() ? `: ${skill.description.trim()}` : '';
    lines.push(`- ${skill.name}${slash}${desc}`);
  }
  return lines.join('\n');
}
