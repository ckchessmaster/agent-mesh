import fs from 'node:fs/promises';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { DesktopBounds, DesktopController, DesktopMouseButton } from './controller.js';
import { DesktopError, formatDesktopErrorPayload } from './errors.js';
import { Win32UiaDesktopController } from './win32-uia.js';
import { UnsupportedDesktopController } from './controller.js';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type McpToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface McpToolResult {
  content: McpToolContent[];
  isError?: boolean;
}

export interface DesktopMcpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const DESKTOP_MCP_TOOLS: readonly DesktopMcpToolDefinition[] = [
  {
    name: 'list_windows',
    description:
      'List visible top-level desktop windows with handles, titles, process names, PIDs, and bounds.',
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'string',
          description: 'Optional case-insensitive substring filter against title or processName.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'focus_window',
    description: 'Restore (if minimized) and bring a desktop window to the foreground.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string', description: 'Window handle (e.g. 0x1A0F2).' },
        title: { type: 'string', description: 'Case-insensitive substring of window title.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_ui_tree',
    description:
      'Capture the Windows UI Automation accessibility tree for a window, returning stable element refs (e1, e2, ...) for UIA-first control.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string' },
        title: { type: 'string' },
        maxDepth: { type: 'integer', minimum: 1, maximum: 12, default: 5 },
        maxNodes: { type: 'integer', minimum: 1, maximum: 1000, default: 250 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'click_element',
    description:
      'Click or invoke a UI element discovered via get_ui_tree using UIA patterns first (Invoke/Toggle/SelectionItem), falling back to element center coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from get_ui_tree (e.g. e12).' },
        automationId: { type: 'string' },
        name: { type: 'string' },
        controlType: { type: 'string' },
        handle: { type: 'string' },
        title: { type: 'string' },
        button: { type: 'string', enum: ['left', 'right', 'double'], default: 'left' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'type_text',
    description:
      'Type text into a UIA ValuePattern element or the focused control via SendInput.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        ref: { type: 'string' },
        automationId: { type: 'string' },
        name: { type: 'string' },
        handle: { type: 'string' },
        title: { type: 'string' },
        clearFirst: { type: 'boolean', default: false },
        submit: { type: 'boolean', default: false },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'key_press',
    description:
      'Send a keyboard key or chord (e.g. "Enter", "Ctrl+S", "Alt+F4", "Ctrl+Shift+P").',
    inputSchema: {
      type: 'object',
      properties: {
        keys: { type: 'string' },
        handle: { type: 'string' },
        title: { type: 'string' },
      },
      required: ['keys'],
      additionalProperties: false,
    },
  },
  {
    name: 'scroll',
    description:
      'Scroll a UIA ScrollPattern container or send mouse wheel events at coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        deltaY: { type: 'integer', description: 'Positive scrolls up, negative scrolls down.' },
        deltaX: { type: 'integer', default: 0 },
        ref: { type: 'string' },
        x: { type: 'integer' },
        y: { type: 'integer' },
        handle: { type: 'string' },
        title: { type: 'string' },
      },
      required: ['deltaY'],
      additionalProperties: false,
    },
  },
  {
    name: 'screenshot',
    description:
      'Capture a PNG screenshot of the full virtual screen, a specific window, or a region. Saves the PNG under .agentmesh/screenshots/ so AgentMesh publishes it as a session artifact, and returns MCP image content.',
    inputSchema: {
      type: 'object',
      properties: {
        handle: { type: 'string' },
        title: { type: 'string' },
        label: {
          type: 'string',
          description: 'Optional short filename label (e.g. "notepad-after-save").',
        },
        region: {
          type: 'object',
          properties: {
            x: { type: 'integer' },
            y: { type: 'integer' },
            width: { type: 'integer', minimum: 1 },
            height: { type: 'integer', minimum: 1 },
          },
          required: ['x', 'y', 'width', 'height'],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'launch_app',
    description:
      'Launch a desktop GUI application directly on the interactive Windows desktop (WinSta0\\Default), bypassing CLI sandbox desktops, and optionally wait for its window.',
    inputSchema: {
      type: 'object',
      properties: {
        executable: {
          type: 'string',
          minLength: 1,
          description: 'Executable path or command name (e.g. "notepad.exe" or "C:\\\\Program Files\\\\...\\\\Logos.exe").',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional command-line arguments.',
        },
        workingDirectory: {
          type: 'string',
          description: 'Optional working directory for the launched process.',
        },
        waitForWindowMs: {
          type: 'integer',
          minimum: 0,
          maximum: 15000,
          default: 3000,
          description: 'Milliseconds to wait for a visible top-level window from the launched app.',
        },
      },
      required: ['executable'],
      additionalProperties: false,
    },
  },
  {
    name: 'click_at',
    description:
      'Vision-loop fallback: click raw screen coordinates (x, y). Only use when UIA get_ui_tree does not expose the target element (e.g. canvas/game viewports) and explain why in fallbackReason.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'integer' },
        y: { type: 'integer' },
        button: { type: 'string', enum: ['left', 'right', 'double'], default: 'left' },
        fallbackReason: {
          type: 'string',
          minLength: 3,
          description: 'Required explanation of why UIA element targeting could not be used.',
        },
      },
      required: ['x', 'y', 'fallbackReason'],
      additionalProperties: false,
    },
  },
];

export interface DesktopMcpServerOptions {
  controller: DesktopController;
  worktreePath: string;
  allowVisionFallback?: boolean;
  now?: () => Date;
}

function sanitizeFilenameSlug(raw: string | undefined): string {
  const cleaned = (raw ?? 'capture')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  return cleaned.slice(0, 48) || 'capture';
}

function formatScreenshotTimestamp(date: Date): string {
  return date
    .toISOString()
    .replace(/[:.]/g, '-')
    .replace('T', '_')
    .replace('Z', '');
}

/**
 * In-process MCP stdio JSON-RPC 2.0 server exposing `agentmesh-desktop` tools.
 */
export class DesktopMcpServer {
  private readonly controller: DesktopController;
  private readonly worktreePath: string;
  private readonly allowVisionFallback: boolean;
  private readonly now: () => Date;

  constructor(options: DesktopMcpServerOptions) {
    this.controller = options.controller;
    this.worktreePath = options.worktreePath;
    this.allowVisionFallback = options.allowVisionFallback ?? true;
    this.now = options.now ?? (() => new Date());
  }

  async handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    // JSON-RPC notifications have no id and expect no response
    const hasId = req.id !== undefined;
    const id = req.id ?? null;

    if (req.method === 'notifications/initialized' || req.method.startsWith('notifications/')) {
      return null;
    }

    if (req.method === 'initialize') {
      const response: JsonRpcResponse = {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: 'agentmesh-desktop',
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
              tools: DESKTOP_MCP_TOOLS,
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

  async callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult> {
    try {
      switch (name) {
        case 'list_windows': {
          const filter = typeof args.filter === 'string' ? args.filter : undefined;
          const [windows, desktopLocked] = await Promise.all([
            this.controller.listWindows(filter),
            this.controller.isDesktopLocked().catch(() => false),
          ]);
          return {
            content: [{ type: 'text', text: JSON.stringify({ windows, desktopLocked }) }],
          };
        }

        case 'focus_window': {
          const windowInfo = await this.controller.focusWindow({
            handle: typeof args.handle === 'string' ? args.handle : undefined,
            title: typeof args.title === 'string' ? args.title : undefined,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify({ window: windowInfo }) }],
          };
        }

        case 'get_ui_tree': {
          const tree = await this.controller.getUiTree({
            handle: typeof args.handle === 'string' ? args.handle : undefined,
            title: typeof args.title === 'string' ? args.title : undefined,
            maxDepth: typeof args.maxDepth === 'number' ? args.maxDepth : undefined,
            maxNodes: typeof args.maxNodes === 'number' ? args.maxNodes : undefined,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(tree) }],
          };
        }

        case 'click_element': {
          const clicked = await this.controller.clickElement({
            ref: typeof args.ref === 'string' ? args.ref : undefined,
            automationId: typeof args.automationId === 'string' ? args.automationId : undefined,
            name: typeof args.name === 'string' ? args.name : undefined,
            controlType: typeof args.controlType === 'string' ? args.controlType : undefined,
            handle: typeof args.handle === 'string' ? args.handle : undefined,
            title: typeof args.title === 'string' ? args.title : undefined,
            button:
              args.button === 'left' || args.button === 'right' || args.button === 'double'
                ? (args.button as DesktopMouseButton)
                : undefined,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(clicked) }],
          };
        }

        case 'type_text': {
          const text = typeof args.text === 'string' ? args.text : '';
          const typed = await this.controller.typeText({
            text,
            ref: typeof args.ref === 'string' ? args.ref : undefined,
            automationId: typeof args.automationId === 'string' ? args.automationId : undefined,
            name: typeof args.name === 'string' ? args.name : undefined,
            handle: typeof args.handle === 'string' ? args.handle : undefined,
            title: typeof args.title === 'string' ? args.title : undefined,
            clearFirst: typeof args.clearFirst === 'boolean' ? args.clearFirst : undefined,
            submit: typeof args.submit === 'boolean' ? args.submit : undefined,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(typed) }],
          };
        }

        case 'key_press': {
          const keys = typeof args.keys === 'string' ? args.keys : '';
          const pressed = await this.controller.keyPress({
            keys,
            handle: typeof args.handle === 'string' ? args.handle : undefined,
            title: typeof args.title === 'string' ? args.title : undefined,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(pressed) }],
          };
        }

        case 'scroll': {
          const deltaY = typeof args.deltaY === 'number' ? args.deltaY : 0;
          const scrolled = await this.controller.scroll({
            deltaY,
            deltaX: typeof args.deltaX === 'number' ? args.deltaX : undefined,
            ref: typeof args.ref === 'string' ? args.ref : undefined,
            x: typeof args.x === 'number' ? args.x : undefined,
            y: typeof args.y === 'number' ? args.y : undefined,
            handle: typeof args.handle === 'string' ? args.handle : undefined,
            title: typeof args.title === 'string' ? args.title : undefined,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(scrolled) }],
          };
        }

        case 'screenshot': {
          const rawRegion =
            args.region && typeof args.region === 'object' && !Array.isArray(args.region)
              ? (args.region as Record<string, unknown>)
              : null;
          const region: DesktopBounds | undefined =
            rawRegion &&
            typeof rawRegion.x === 'number' &&
            typeof rawRegion.y === 'number' &&
            typeof rawRegion.width === 'number' &&
            typeof rawRegion.height === 'number'
              ? {
                  x: rawRegion.x,
                  y: rawRegion.y,
                  width: rawRegion.width,
                  height: rawRegion.height,
                }
              : undefined;

          const captured = await this.controller.screenshot({
            handle: typeof args.handle === 'string' ? args.handle : undefined,
            title: typeof args.title === 'string' ? args.title : undefined,
            region,
          });

          const screenshotsDir = path.join(this.worktreePath, '.agentmesh', 'screenshots');
          await fs.mkdir(screenshotsDir, { recursive: true });
          const stamp = formatScreenshotTimestamp(this.now());
          const slug = sanitizeFilenameSlug(
            typeof args.label === 'string' ? args.label : undefined,
          );
          const filename = `${stamp}-${slug}.png`;
          const fullPath = path.join(screenshotsDir, filename);
          await fs.writeFile(fullPath, Buffer.from(captured.base64Png, 'base64'));
          const savedPath = `.agentmesh/screenshots/${filename}`;

          return {
            content: [
              {
                type: 'image',
                data: captured.base64Png,
                mimeType: captured.mimeType,
              },
              {
                type: 'text',
                text: JSON.stringify({
                  savedPath,
                  width: captured.width,
                  height: captured.height,
                }),
              },
            ],
          };
        }

        case 'launch_app': {
          const executable = typeof args.executable === 'string' ? args.executable.trim() : '';
          if (!executable) {
            throw new DesktopError(
              'DESKTOP_ACTION_FAILED',
              'launch_app requires a non-empty executable string.',
            );
          }
          const launchArgs = Array.isArray(args.args)
            ? args.args.filter((item): item is string => typeof item === 'string')
            : undefined;
          const workingDirectory =
            typeof args.workingDirectory === 'string' && args.workingDirectory.trim()
              ? args.workingDirectory.trim()
              : undefined;
          const waitForWindowMs =
            typeof args.waitForWindowMs === 'number' ? args.waitForWindowMs : undefined;

          const launched = await this.controller.launchApp({
            executable,
            args: launchArgs,
            workingDirectory,
            waitForWindowMs,
          });
          return {
            content: [{ type: 'text', text: JSON.stringify(launched) }],
          };
        }

        case 'click_at': {
          const fallbackReason =
            typeof args.fallbackReason === 'string' ? args.fallbackReason.trim() : '';
          if (fallbackReason.length < 3) {
            throw new DesktopError(
              'DESKTOP_ACTION_FAILED',
              'click_at requires a non-empty fallbackReason explaining why UIA element targeting could not be used.',
              {
                hint: 'Inspect the window with get_ui_tree and use click_element first whenever UIA elements exist.',
              },
            );
          }
          if (!this.allowVisionFallback) {
            throw new DesktopError(
              'DESKTOP_VISION_FALLBACK_DISABLED',
              'Coordinate-based vision fallback (click_at) is disabled by runner policy (RUNNER_DESKTOP_ALLOW_VISION_FALLBACK=false).',
              {
                hint: 'Use UIA tools (get_ui_tree + click_element) instead.',
              },
            );
          }
          if (typeof args.x !== 'number' || typeof args.y !== 'number') {
            throw new DesktopError(
              'DESKTOP_ACTION_FAILED',
              'click_at requires numeric x and y coordinates.',
            );
          }
          const clicked = await this.controller.clickAt({
            x: args.x,
            y: args.y,
            button:
              args.button === 'left' || args.button === 'right' || args.button === 'double'
                ? (args.button as DesktopMouseButton)
                : undefined,
          });
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ ...clicked, fallbackReason }),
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
                  errorCode: 'DESKTOP_ACTION_FAILED',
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
            text: JSON.stringify(formatDesktopErrorPayload(err)),
          },
        ],
      };
    }
  }
}

export interface ParsedDesktopMcpCliArgs {
  worktreePath: string;
  allowVisionFallback: boolean;
}

export function parseDesktopMcpCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedDesktopMcpCliArgs {
  let worktreePath = env.AGENTMESH_DESKTOP_WORKTREE?.trim() || process.cwd();
  let allowVisionFallback =
    (env.RUNNER_DESKTOP_ALLOW_VISION_FALLBACK ?? 'true').trim().toLowerCase() !== 'false';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--worktree' && argv[i + 1]) {
      worktreePath = argv[++i]!;
    } else if (arg.startsWith('--worktree=')) {
      worktreePath = arg.slice('--worktree='.length);
    } else if (arg === '--allow-vision-fallback' && argv[i + 1]) {
      allowVisionFallback = argv[++i]!.toLowerCase() !== 'false';
    } else if (arg.startsWith('--allow-vision-fallback=')) {
      allowVisionFallback =
        arg.slice('--allow-vision-fallback='.length).toLowerCase() !== 'false';
    } else if (arg === '--no-vision-fallback') {
      allowVisionFallback = false;
    }
  }

  return {
    worktreePath: path.resolve(worktreePath),
    allowVisionFallback,
  };
}

export function createDesktopController(
  platform: NodeJS.Platform = process.platform,
): DesktopController {
  if (platform === 'win32') {
    return new Win32UiaDesktopController();
  }
  return new UnsupportedDesktopController(platform);
}

export interface RunDesktopMcpServerStdioOptions {
  worktreePath: string;
  allowVisionFallback?: boolean;
  controller?: DesktopController;
  stdin?: Readable;
  stdout?: Writable;
}

/**
 * Runs the `agentmesh-desktop` MCP server over stdio until stdin closes.
 */
export async function runDesktopMcpServerStdio(
  options: RunDesktopMcpServerStdioOptions,
): Promise<void> {
  const controller = options.controller ?? createDesktopController();
  const server = new DesktopMcpServer({
    controller,
    worktreePath: options.worktreePath,
    allowVisionFallback: options.allowVisionFallback,
  });

  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;

  let buffer = '';
  let processing = Promise.resolve();

  const handleLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: JsonRpcRequest;
    try {
      parsed = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      const errRes: JsonRpcResponse = {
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
      void processing.finally(async () => {
        await controller.dispose();
        resolve();
      });
    });

    stdin.resume();
  });
}
