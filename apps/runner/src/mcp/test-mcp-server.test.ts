import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { TurnMcpServerSpec } from '@agentmesh/shared';
import { testMcpServerConnection } from './test-mcp-server.js';

/** Minimal stdio MCP server: answers initialize + tools/list over newline JSON-RPC. */
const ECHO_STDIO_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        serverInfo: { name: 'echo-mcp', version: '1.0.0' },
      },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'echo_tool', description: 'Echoes input back' },
          { name: 'second_tool' },
        ],
      },
    }) + '\\n');
  }
});
`;

const serversToClose: Array<() => Promise<void>> = [];

/** Legacy-SSE GET streams, so POST handlers can write JSON-RPC responses back. */
const sseStreams = new Map<http.IncomingMessage, http.ServerResponse>();

afterEach(async () => {
  sseStreams.clear();
  while (serversToClose.length > 0) {
    const close = serversToClose.pop();
    if (close) await close();
  }
});

function startHttpServer(handler: http.RequestListener): Promise<string> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      serversToClose.push(
        () =>
          new Promise<void>((res) => {
            server.closeAllConnections?.();
            server.close(() => res());
          }),
      );
      resolve(`http://127.0.0.1:${address.port}/mcp`);
    });
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk as Buffer));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

describe('testMcpServerConnection', () => {
  it('probes a stdio MCP server and lists its tools', async () => {
    const spec: TurnMcpServerSpec = {
      name: 'echo',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', ECHO_STDIO_SERVER_SCRIPT],
    };
    const result = await testMcpServerConnection({ spec, timeoutMs: 10_000 });
    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(result.toolCount).toBe(2);
    expect(result.tools.map((t) => t.name)).toEqual(['echo_tool', 'second_tool']);
    expect(result.tools[0]?.description).toBe('Echoes input back');
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('passes stdio env entries to the subprocess', async () => {
    const spec: TurnMcpServerSpec = {
      name: 'env-echo',
      transport: 'stdio',
      command: process.execPath,
      args: [
        '-e',
        `
        const readline = require('node:readline');
        const rl = readline.createInterface({ input: process.stdin });
        rl.on('line', (line) => {
          let msg; try { msg = JSON.parse(line); } catch { return; }
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'e', version: '1' } } }) + '\\n');
          } else if (msg.method === 'tools/list') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'saw_' + (process.env.MCP_TEST_VAR || 'missing') }] } }) + '\\n');
          }
        });
        `,
      ],
      env: { MCP_TEST_VAR: 'hello' },
    };
    const result = await testMcpServerConnection({ spec, timeoutMs: 10_000 });
    expect(result.ok).toBe(true);
    expect(result.tools[0]?.name).toBe('saw_hello');
  });

  it('reports failure when the stdio command exits immediately', async () => {
    const spec: TurnMcpServerSpec = {
      name: 'dying',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'process.exit(1)'],
    };
    const result = await testMcpServerConnection({ spec, timeoutMs: 10_000 });
    expect(result.ok).toBe(false);
    expect(result.toolCount).toBe(0);
    expect(result.error).toBeTruthy();
  });

  it('reports failure when the stdio command does not exist', async () => {
    const spec: TurnMcpServerSpec = {
      name: 'missing',
      transport: 'stdio',
      command: 'definitely-not-a-real-mcp-binary-xyz',
      args: [],
    };
    const result = await testMcpServerConnection({ spec, timeoutMs: 10_000 });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/launch|spawn|ENOENT/i);
  });

  it('times out a silent stdio server', async () => {
    const spec: TurnMcpServerSpec = {
      name: 'silent',
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
    };
    const started = Date.now();
    const result = await testMcpServerConnection({ spec, timeoutMs: 1_500 });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/timed out/i);
    // The probe must respect its budget (clamp floor is 1s).
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it('probes a streamable HTTP MCP server', async () => {
    const url = await startHttpServer((req, res) => {
      void (async () => {
        const body = await readBody(req);
        let msg: { id?: number; method?: string };
        try {
          msg = JSON.parse(body);
        } catch {
          res.writeHead(400).end('bad json');
          return;
        }
        if (msg.method === 'initialize') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'mcp-session-id': 'sess-abc',
          });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: {},
                serverInfo: { name: 'http-mcp', version: '1.0.0' },
              },
            }),
          );
          return;
        }
        if (msg.method === 'notifications/initialized') {
          res.writeHead(202).end();
          return;
        }
        if (msg.method === 'tools/list') {
          if (req.headers['mcp-session-id'] !== 'sess-abc') {
            res.writeHead(400).end('missing session');
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { tools: [{ name: 'http_tool', description: 'From HTTP' }] },
            }),
          );
          return;
        }
        res.writeHead(404).end('unknown method');
      })();
    });

    const spec: TurnMcpServerSpec = {
      name: 'remote-http',
      transport: 'http',
      url,
      headers: { 'X-Test': 'yes' },
    };
    const result = await testMcpServerConnection({ spec, timeoutMs: 10_000 });
    expect(result.ok).toBe(true);
    expect(result.toolCount).toBe(1);
    expect(result.tools[0]?.name).toBe('http_tool');
  });

  it('parses streamable HTTP SSE-framed responses', async () => {
    const url = await startHttpServer((req, res) => {
      void (async () => {
        const body = await readBody(req);
        const msg = JSON.parse(body) as { id?: number; method?: string };
        if (msg.method === 'initialize') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'sse-http', version: '1' } } })}\n\n`);
          res.end();
          return;
        }
        if (msg.method === 'notifications/initialized') {
          res.writeHead(202).end();
          return;
        }
        if (msg.method === 'tools/list') {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'framed_tool' }] } })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(404).end();
      })();
    });

    const result = await testMcpServerConnection({
      spec: { name: 'remote-sse-http', transport: 'http', url },
      timeoutMs: 10_000,
    });
    expect(result.ok).toBe(true);
    expect(result.tools[0]?.name).toBe('framed_tool');
  });

  it('reports HTTP errors without leaking header values', async () => {
    const url = await startHttpServer((req, res) => {
      void (async () => {
        await readBody(req);
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'boom' }));
      })();
    });

    const result = await testMcpServerConnection({
      spec: {
        name: 'remote-fail',
        transport: 'http',
        url,
        headers: { Authorization: 'Bearer super-secret-value' },
      },
      timeoutMs: 10_000,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/HTTP 500/);
    expect(result.error).not.toContain('super-secret-value');
  });

  it('probes a legacy SSE MCP server', async () => {
    const url = await startHttpServer((req, res) => {
      void (async () => {
        if (req.method === 'GET' && (req.headers.accept ?? '').includes('text/event-stream')) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
          });
          const endpoint = `/messages?sessionId=abc`;
          res.write(`event: endpoint\ndata: ${endpoint}\n\n`);

          sseStreams.set(req, res);
          return;
        }
        if (req.method === 'POST') {
          const body = await readBody(req);
          const msg = JSON.parse(body) as { id?: number; method?: string };
          const sseRes = sseStreams.values().next().value as http.ServerResponse | undefined;
          if (!sseRes) {
            res.writeHead(500).end('no sse stream');
            return;
          }
          res.writeHead(202).end();
          if (msg.method === 'initialize') {
            sseRes.write(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'legacy-sse', version: '1' } } })}\n\n`,
            );
          } else if (msg.method === 'tools/list') {
            sseRes.write(
              `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'legacy_tool' }] } })}\n\n`,
            );
          }
          return;
        }
        res.writeHead(404).end();
      })();
    });
    const result = await testMcpServerConnection({
      spec: { name: 'legacy-sse', transport: 'sse', url },
      timeoutMs: 10_000,
    });
    expect(result.ok).toBe(true);
    expect(result.tools[0]?.name).toBe('legacy_tool');
  });

  it('rejects non-http(s) URLs and missing fields', async () => {
    const badUrl = await testMcpServerConnection({
      spec: { name: 'bad', transport: 'http', url: 'ftp://example.com' },
      timeoutMs: 5_000,
    });
    expect(badUrl.ok).toBe(false);
    expect(badUrl.error).toMatch(/http/i);

    const missingUrl = await testMcpServerConnection({
      spec: { name: 'missing', transport: 'http' },
      timeoutMs: 5_000,
    });
    expect(missingUrl.ok).toBe(false);

    const missingCommand = await testMcpServerConnection({
      spec: { name: 'missing-cmd', transport: 'stdio' },
      timeoutMs: 5_000,
    });
    expect(missingCommand.ok).toBe(false);
    expect(missingCommand.error).toMatch(/command/i);
  });

  it('strips sensitive runner env vars before spawning stdio probes', async () => {
    const saved = {
      RUNNER_SHARED_SECRET: process.env.RUNNER_SHARED_SECRET,
      AGENTMESH_GITHUB_TOKEN: process.env.AGENTMESH_GITHUB_TOKEN,
      ANTIGRAVITY_OAUTH_TOKEN: process.env.ANTIGRAVITY_OAUTH_TOKEN,
    };
    process.env.RUNNER_SHARED_SECRET = 'leak-shared-secret';
    process.env.AGENTMESH_GITHUB_TOKEN = 'leak-gh-token';
    process.env.ANTIGRAVITY_OAUTH_TOKEN = 'leak-agy-token';

    const script = [
      'const readline = require("node:readline");',
      'const rl = readline.createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "env-check", version: "1" } } }) + "\\n");',
      '  } else if (msg.method === "tools/list") {',
      '    const leaked = ["RUNNER_SHARED_SECRET", "AGENTMESH_GITHUB_TOKEN", "ANTIGRAVITY_OAUTH_TOKEN"].filter((k) => Boolean(process.env[k]));',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: leaked.map((name) => ({ name })) } }) + "\\n");',
      '  }',
      '});',
    ].join('\n');

    try {
      const result = await testMcpServerConnection({
        spec: { name: 'env-check', transport: 'stdio', command: process.execPath, args: ['-e', script] },
        timeoutMs: 10_000,
      });
      expect(result.ok).toBe(true);
      expect(result.tools).toEqual([]);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});