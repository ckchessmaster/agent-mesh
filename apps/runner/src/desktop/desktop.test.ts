import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDesktopController,
  DESKTOP_MCP_TOOLS,
  DesktopError,
  DesktopMcpServer,
  parseDesktopMcpCliArgs,
  runDesktopMcpServerStdio,
  UnsupportedDesktopController,
  Win32UiaDesktopController,
  type DesktopController,
  type Win32WorkerRequest,
  type Win32WorkerResponse,
  type Win32WorkerTransport,
} from './index.js';

function createMockController(): DesktopController {
  return {
    platform: 'win32',
    listWindows: vi.fn(async () => [
      {
        handle: '0x1001',
        title: 'Untitled - Notepad',
        processName: 'notepad',
        pid: 4242,
        bounds: { x: 100, y: 100, width: 800, height: 600 },
        isForeground: true,
        isMinimized: false,
      },
    ]),
    focusWindow: vi.fn(async () => ({
      handle: '0x1001',
      title: 'Untitled - Notepad',
      processName: 'notepad',
      pid: 4242,
      bounds: { x: 100, y: 100, width: 800, height: 600 },
      isForeground: true,
      isMinimized: false,
    })),
    getUiTree: vi.fn(async () => ({
      window: {
        handle: '0x1001',
        title: 'Untitled - Notepad',
        processName: 'notepad',
        pid: 4242,
        bounds: { x: 100, y: 100, width: 800, height: 600 },
        isForeground: true,
        isMinimized: false,
      },
      tree: {
        ref: 'e1',
        name: 'Untitled - Notepad',
        automationId: '',
        controlType: 'Window',
        className: 'Notepad',
        value: null,
        isEnabled: true,
        isOffscreen: false,
        bounds: { x: 100, y: 100, width: 800, height: 600 },
        patterns: [],
        children: [
          {
            ref: 'e2',
            name: 'Text Editor',
            automationId: '15',
            controlType: 'Document',
            className: 'RichEditD2DPT',
            value: 'Hello',
            isEnabled: true,
            isOffscreen: false,
            bounds: { x: 110, y: 150, width: 780, height: 520 },
            patterns: ['Value'],
            children: [],
          },
        ],
      },
      nodeCount: 2,
      truncated: false,
    })),
    clickElement: vi.fn(async () => ({
      clicked: 'Save',
      method: 'uia_pattern' as const,
      bounds: { x: 200, y: 120, width: 60, height: 24 },
    })),
    typeText: vi.fn(async ({ text }) => ({
      typedLength: text.length,
      method: 'uia_value' as const,
    })),
    keyPress: vi.fn(async ({ keys }) => ({ keys })),
    scroll: vi.fn(async () => ({
      scrolled: true,
      method: 'uia_scroll' as const,
    })),
    clickAt: vi.fn(async ({ x, y, button }) => ({
      x,
      y,
      button: button ?? 'left',
    })),
    screenshot: vi.fn(async () => ({
      base64Png: Buffer.from('fake-png-bytes').toString('base64'),
      width: 1920,
      height: 1080,
      mimeType: 'image/png' as const,
    })),
    launchApp: vi.fn(async ({ executable }) => ({
      pid: 9001,
      executable,
      window: {
        handle: '0x2002',
        title: 'Logos',
        processName: 'Logos',
        pid: 9001,
        bounds: { x: 0, y: 0, width: 1280, height: 800 },
        isForeground: true,
        isMinimized: false,
      },
      desktopLocked: false,
    })),
    isDesktopLocked: vi.fn(async () => false),
    dispose: vi.fn(async () => {}),
  };
}

describe('Desktop control MCP server & controllers', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('implements MCP JSON-RPC initialize, ping, tools/list, and unknown method handling', async () => {
    const worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'am-desktop-'));
    tempDirs.push(worktree);
    const server = new DesktopMcpServer({
      controller: createMockController(),
      worktreePath: worktree,
    });

    const init = await server.handleRequest({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(init?.result).toMatchObject({
      serverInfo: { name: 'agentmesh-desktop', version: '3.0.0' },
    });

    expect(
      await server.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    ).toBeNull();

    const ping = await server.handleRequest({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(ping?.result).toEqual({});

    const list = await server.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect((list?.result as { tools: unknown[] }).tools).toHaveLength(DESKTOP_MCP_TOOLS.length);

    const unknown = await server.handleRequest({ jsonrpc: '2.0', id: 4, method: 'nope' });
    expect(unknown?.error?.code).toBe(-32601);
  });

  it('executes UIA tools, saves screenshots to .agentmesh/screenshots/, and gates click_at vision fallback', async () => {
    const worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'am-desktop-'));
    tempDirs.push(worktree);
    const controller = createMockController();
    const fixedNow = new Date('2026-12-06T12:34:56.789Z');
    const server = new DesktopMcpServer({
      controller,
      worktreePath: worktree,
      allowVisionFallback: true,
      now: () => fixedNow,
    });

    const winRes = await server.callTool('list_windows', { filter: 'Notepad' });
    expect(winRes.isError).toBeUndefined();
    expect(winRes.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Untitled - Notepad'),
    });
    expect(JSON.parse((winRes.content[0] as { type: 'text'; text: string }).text)).toMatchObject({
      desktopLocked: false,
    });

    const launchRes = await server.callTool('launch_app', {
      executable: 'C:\\Apps\\Logos.exe',
      args: ['--workspace', 'study'],
      waitForWindowMs: 2500,
    });
    expect(launchRes.isError).toBeUndefined();
    expect(JSON.parse((launchRes.content[0] as { type: 'text'; text: string }).text)).toMatchObject({
      pid: 9001,
      executable: 'C:\\Apps\\Logos.exe',
      desktopLocked: false,
    });

    const treeRes = await server.callTool('get_ui_tree', { title: 'Notepad', maxDepth: 4 });
    expect(treeRes.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"ref":"e2"'),
    });

    const clickEl = await server.callTool('click_element', { ref: 'e2' });
    expect(clickEl.isError).toBeUndefined();

    const typeRes = await server.callTool('type_text', { ref: 'e2', text: 'Hello UIA' });
    expect(typeRes.content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"typedLength":9'),
    });

    const keyRes = await server.callTool('key_press', { keys: 'Ctrl+S' });
    expect(keyRes.isError).toBeUndefined();

    const scrollRes = await server.callTool('scroll', { ref: 'e2', deltaY: -3 });
    expect(scrollRes.isError).toBeUndefined();

    // Screenshot saves PNG under .agentmesh/screenshots/ and returns image + text content
    const shotRes = await server.callTool('screenshot', { label: 'Notepad Check' });
    expect(shotRes.isError).toBeUndefined();
    expect(shotRes.content).toHaveLength(2);
    expect(shotRes.content[0]).toMatchObject({
      type: 'image',
      mimeType: 'image/png',
      data: Buffer.from('fake-png-bytes').toString('base64'),
    });
    const shotMeta = JSON.parse((shotRes.content[1] as { type: 'text'; text: string }).text) as {
      savedPath: string;
      width: number;
      height: number;
    };
    expect(shotMeta.savedPath).toMatch(/^\.agentmesh\/screenshots\/2026-12-06_12-34-56-789-notepad-check\.png$/);
    const savedBytes = await fs.readFile(path.join(worktree, shotMeta.savedPath));
    expect(savedBytes.toString('utf8')).toBe('fake-png-bytes');

    // click_at without fallbackReason fails
    const badClickAt = await server.callTool('click_at', { x: 10, y: 20 });
    expect(badClickAt.isError).toBe(true);
    expect((badClickAt.content[0] as { type: 'text'; text: string }).text).toContain(
      'fallbackReason',
    );

    // click_at with fallbackReason succeeds when enabled
    const okClickAt = await server.callTool('click_at', {
      x: 400,
      y: 300,
      fallbackReason: 'Game canvas has no UIA buttons',
    });
    expect(okClickAt.isError).toBeUndefined();

    // click_at rejected when vision fallback disabled
    const gatedServer = new DesktopMcpServer({
      controller,
      worktreePath: worktree,
      allowVisionFallback: false,
    });
    const blockedClickAt = await gatedServer.callTool('click_at', {
      x: 400,
      y: 300,
      fallbackReason: 'Canvas button',
    });
    expect(blockedClickAt.isError).toBe(true);
    expect((blockedClickAt.content[0] as { type: 'text'; text: string }).text).toContain(
      'DESKTOP_VISION_FALLBACK_DISABLED',
    );
  });

  it('throws DESKTOP_UNSUPPORTED_PLATFORM on non-win32 platforms and supports stdio framing', async () => {
    const unsupported = createDesktopController('linux');
    expect(unsupported).toBeInstanceOf(UnsupportedDesktopController);
    await expect(unsupported.listWindows()).rejects.toMatchObject({
      name: 'DesktopError',
      code: 'DESKTOP_UNSUPPORTED_PLATFORM',
    });

    const worktree = await fs.mkdtemp(path.join(os.tmpdir(), 'am-desktop-stdio-'));
    tempDirs.push(worktree);
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const lines: string[] = [];
    stdout.on('data', (chunk: Buffer) => {
      lines.push(...chunk.toString('utf8').split(/\r?\n/).filter(Boolean));
    });

    const controller = createMockController();
    const done = runDesktopMcpServerStdio({
      worktreePath: worktree,
      controller,
      stdin,
      stdout,
    });

    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n');
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
    stdin.end();
    await done;

    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).result.serverInfo.name).toBe('agentmesh-desktop');
    expect(controller.dispose).toHaveBeenCalledTimes(1);

    const cliArgs = parseDesktopMcpCliArgs(
      ['--desktop-mcp-server', '--worktree', worktree, '--no-vision-fallback'],
      {},
    );
    expect(cliArgs).toEqual({
      worktreePath: path.resolve(worktree),
      allowVisionFallback: false,
    });
  });

  it('frames Win32UiaDesktopController requests and maps structured worker errors', async () => {
    const sent: Win32WorkerRequest[] = [];
    let responseHandler: ((res: Win32WorkerResponse) => void) | null = null;
    const mockTransport: Win32WorkerTransport = {
      send(req) {
        sent.push(req);
        queueMicrotask(() => {
          if (req.op === 'list_windows') {
            responseHandler?.({
              id: req.id,
              ok: true,
              result: [{ handle: '0x2', title: 'Calc', processName: 'calc', pid: 1, bounds: { x: 0, y: 0, width: 100, height: 100 }, isForeground: true, isMinimized: false }],
            });
          } else if (req.op === 'desktop_status') {
            responseHandler?.({
              id: req.id,
              ok: true,
              result: { desktopLocked: true },
            });
          } else if (req.op === 'screenshot') {
            responseHandler?.({
              id: req.id,
              ok: false,
              errorCode: 'DESKTOP_SESSION_LOCKED',
              error: 'The Windows desktop session is currently locked.',
              hint: 'Unlock Windows.',
            });
          } else {
            responseHandler?.({
              id: req.id,
              ok: false,
              errorCode: 'DESKTOP_WINDOW_NOT_FOUND',
              error: 'Missing window',
              hint: 'Call list_windows',
            });
          }
        });
      },
      onResponse(handler) {
        responseHandler = handler;
        return () => {
          responseHandler = null;
        };
      },
      onExit() {
        return () => {};
      },
      async dispose() {},
    };

    const winController = new Win32UiaDesktopController({
      transportFactory: () => mockTransport,
      requestTimeoutMs: 2_000,
    });

    const windows = await winController.listWindows();
    expect(windows).toHaveLength(1);
    expect(windows[0]!.title).toBe('Calc');
    expect(sent[0]!.op).toBe('list_windows');

    await expect(winController.focusWindow({ title: 'Missing' })).rejects.toBeInstanceOf(
      DesktopError,
    );
    await expect(winController.focusWindow({ title: 'Missing' })).rejects.toMatchObject({
      code: 'DESKTOP_WINDOW_NOT_FOUND',
      hint: 'Call list_windows',
    });

    expect(await winController.isDesktopLocked()).toBe(true);
    await expect(winController.screenshot({})).rejects.toMatchObject({
      code: 'DESKTOP_SESSION_LOCKED',
      retryable: true,
    });

    await winController.dispose();
  });
});
