import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOKI_URL,
  HOMELAB_HELPER_SCRIPTS,
  HomelabDiagnostics,
  buildHomelabContextPrompt,
  buildHomelabSystemNote,
  isAllowedHomelabCommand,
  loadHomelabConfig,
  queryLokiLogs,
  validateHomelabCommand,
} from './index.js';

describe('loadHomelabConfig', () => {
  it('parses environment variables and filters invalid namespace names', () => {
    const cfg = loadHomelabConfig({
      HOMELAB_CONTEXT_ENABLED: 'true',
      HOMELAB_ALLOWED_NAMESPACES: 'budget-app, agent-mesh, INVALID_NS, budget-app',
      HOMELAB_LOKI_URL: 'http://loki.monitoring.svc.cluster.local',
      HOMELAB_PROMETHEUS_URL: 'http://prom.monitoring.svc.cluster.local:9090',
    });

    expect(cfg).toEqual({
      enabled: true,
      allowedNamespaces: ['budget-app', 'agent-mesh'],
      lokiUrl: 'http://loki.monitoring.svc.cluster.local',
      prometheusUrl: 'http://prom.monitoring.svc.cluster.local:9090',
    });
  });

  it('defaults to disabled with empty namespaces', () => {
    expect(loadHomelabConfig({})).toEqual({
      enabled: false,
      allowedNamespaces: [],
    });
  });
});

describe('isAllowedHomelabCommand / validateHomelabCommand', () => {
  const allowedNamespaces = ['budget-app', 'agent-mesh'];

  it('allows strictly read-only kubectl commands inside allowed namespaces', () => {
    expect(isAllowedHomelabCommand(['get', 'pods', '-n', 'budget-app'], allowedNamespaces)).toBe(
      true,
    );
    expect(
      isAllowedHomelabCommand(
        ['kubectl', 'describe', 'pod/budget-api-1', '--namespace=budget-app'],
        allowedNamespaces,
      ),
    ).toBe(true);
    expect(
      isAllowedHomelabCommand(
        ['logs', 'deploy/budget-api', '-n', 'budget-app', '--tail=200', '--since=15m'],
        allowedNamespaces,
      ),
    ).toBe(true);
    expect(isAllowedHomelabCommand(['top', 'pods', '-nbudget-app'], allowedNamespaces)).toBe(true);
    expect(
      isAllowedHomelabCommand(['events', '-n', 'agent-mesh', '--types=Warning'], allowedNamespaces),
    ).toBe(true);
    expect(
      isAllowedHomelabCommand(['get', 'deployments,services', '-n', 'agent-mesh'], {
        allowedNamespaces,
      }),
    ).toBe(true);
  });

  it('blocks mutating and interactive kubectl verbs', () => {
    const mutatingCommands = [
      ['delete', 'pod', 'budget-api-1', '-n', 'budget-app'],
      ['apply', '-f', 'manifest.yaml', '-n', 'budget-app'],
      ['create', 'configmap', 'test', '-n', 'budget-app'],
      ['patch', 'deploy/api', '-n', 'budget-app', '-p', '{}'],
      ['edit', 'deploy/api', '-n', 'budget-app'],
      ['exec', '-it', 'pod/api', '-n', 'budget-app', '--', 'sh'],
      ['port-forward', 'pod/api', '8080:80', '-n', 'budget-app'],
      ['scale', 'deploy/api', '--replicas=0', '-n', 'budget-app'],
      ['rollout', 'restart', 'deploy/api', '-n', 'budget-app'],
      ['cp', 'pod/api:/etc/passwd', './out', '-n', 'budget-app'],
    ];

    for (const args of mutatingCommands) {
      const result = validateHomelabCommand(args, allowedNamespaces);
      expect(result.allowed, `Expected blocked: ${args.join(' ')}`).toBe(false);
    }
  });

  it('blocks secret and privileged RBAC resources in every form', () => {
    const secretCommands = [
      ['get', 'secret', '-n', 'budget-app'],
      ['get', 'secrets', '-n', 'budget-app'],
      ['get', 'secret/db-credentials', '-n', 'budget-app'],
      ['get', 'secrets/db-credentials', '-o', 'yaml', '-n', 'budget-app'],
      ['describe', 'secret', 'db-credentials', '-n', 'budget-app'],
      ['get', 'pods,secrets', '-n', 'budget-app'],
      ['get', 'secrets.v1', '-n', 'budget-app'],
      ['get', 'externalsecrets.external-secrets.io', '-n', 'budget-app'],
      ['get', 'serviceaccounts', '-n', 'budget-app'],
      ['get', 'sa', '-n', 'budget-app'],
      ['get', '--raw', '/api/v1/namespaces/budget-app/secrets', '-n', 'budget-app'],
    ];

    for (const args of secretCommands) {
      const result = validateHomelabCommand(args, allowedNamespaces);
      expect(result.allowed, `Expected blocked: ${args.join(' ')}`).toBe(false);
    }
  });

  it('enforces strict namespace scoping and rejects escapes', () => {
    expect(
      validateHomelabCommand(['get', 'pods', '-n', 'kube-system'], allowedNamespaces).allowed,
    ).toBe(false);
    expect(
      validateHomelabCommand(['get', 'pods', '-n', 'default'], allowedNamespaces).allowed,
    ).toBe(false);
    expect(validateHomelabCommand(['get', 'pods', '-A'], allowedNamespaces).allowed).toBe(false);
    expect(
      validateHomelabCommand(['get', 'pods', '--all-namespaces'], allowedNamespaces).allowed,
    ).toBe(false);
    expect(validateHomelabCommand(['get', 'pods'], allowedNamespaces).allowed).toBe(false);
    expect(
      validateHomelabCommand(['get', 'pods', '-n', 'budget-app'], []).allowed,
    ).toBe(false);
    expect(
      validateHomelabCommand(
        ['get', 'pods', '-n', 'budget-app', '--kubeconfig=/tmp/other'],
        allowedNamespaces,
      ).allowed,
    ).toBe(false);
    expect(
      validateHomelabCommand(['top', 'nodes', '-n', 'budget-app'], allowedNamespaces).allowed,
    ).toBe(false);
  });
});

describe('buildHomelabContextPrompt / buildHomelabSystemNote', () => {
  it('returns empty string when disabled or no namespaces allowed', () => {
    expect(
      buildHomelabContextPrompt({
        homelabContextEnabled: false,
        allowedNamespaces: ['budget-app'],
      }),
    ).toBe('');

    expect(
      buildHomelabContextPrompt({
        homelabContextEnabled: true,
        allowedNamespaces: [],
      }),
    ).toBe('');
  });

  it('produces a concise (~300-700 byte) read-only context note with namespaces and CLI helpers', () => {
    const prompt = buildHomelabContextPrompt({
      homelabContextEnabled: true,
      allowedNamespaces: ['budget-app', 'agent-mesh'],
      lokiUrl: DEFAULT_LOKI_URL,
      prometheusUrl: 'http://prometheus.monitoring.svc.cluster.local:9090',
    });

    expect(prompt).toBe(
      buildHomelabSystemNote({
        homelabContextEnabled: true,
        allowedNamespaces: ['budget-app', 'agent-mesh'],
        lokiUrl: DEFAULT_LOKI_URL,
        prometheusUrl: 'http://prometheus.monitoring.svc.cluster.local:9090',
      }),
    );

    const bytes = Buffer.byteLength(prompt, 'utf8');
    expect(bytes).toBeGreaterThan(200);
    expect(bytes).toBeLessThan(800);

    expect(prompt).toContain('budget-app, agent-mesh');
    expect(prompt).toContain('homelab-pods');
    expect(prompt).toContain('homelab-logs');
    expect(prompt).toContain('homelab-loki');
    expect(prompt).toContain('never mutate or read secrets');
    expect(prompt).toContain(DEFAULT_LOKI_URL);
    expect(prompt).toContain('http://prometheus.monitoring.svc.cluster.local:9090');
  });
});

describe('queryLokiLogs', () => {
  it('queries Loki query_range and returns sorted, formatted entries', async () => {
    let requestedUrl = '';
    const mockFetch: typeof fetch = vi.fn(async (input) => {
      requestedUrl = String(input);
      return new Response(
        JSON.stringify({
          status: 'success',
          data: {
            resultType: 'streams',
            result: [
              {
                stream: { namespace: 'budget-app', pod: 'budget-api-1' },
                values: [
                  ['1700000001000000000', 'INFO Server started'],
                  ['1700000005000000000', 'ERROR Database connection timeout'],
                ],
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await queryLokiLogs({
      lokiUrl: DEFAULT_LOKI_URL,
      query: '{namespace="budget-app"} |= "ERROR"',
      since: '30m',
      limit: 50,
      nowMs: 1_700_000_100_000,
      fetchFn: mockFetch,
    });

    expect(requestedUrl).toContain(`${DEFAULT_LOKI_URL}/loki/api/v1/query_range?`);
    expect(requestedUrl).toContain('limit=50');
    expect(requestedUrl).toContain('direction=backward');

    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]?.line).toBe('ERROR Database connection timeout');
    expect(result.entries[1]?.line).toBe('INFO Server started');
    expect(result.formatted).toContain('[budget-api-1] ERROR Database connection timeout');
    expect(result.truncated).toBe(false);
  });

  it('bounds formatted output when exceeding maxOutputBytes', async () => {
    const longLine = 'X'.repeat(200);
    const mockFetch: typeof fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          status: 'success',
          data: {
            resultType: 'streams',
            result: [
              {
                stream: { pod: 'api-0' },
                values: [
                  ['1700000001000000000', longLine],
                  ['1700000002000000000', longLine],
                  ['1700000003000000000', longLine],
                ],
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );

    const result = await queryLokiLogs({
      query: '{namespace="budget-app"}',
      maxOutputBytes: 300,
      fetchFn: mockFetch,
    });

    expect(result.truncated).toBe(true);
    expect(result.formatted).toContain('... [truncated]');
  });

  it('validates inputs and propagates HTTP errors', async () => {
    await expect(queryLokiLogs({ query: '   ' })).rejects.toThrow(/must not be empty/i);
    await expect(
      queryLokiLogs({ query: '{app="a"}', since: 'invalid' }),
    ).rejects.toThrow(/Invalid Loki "since" duration/i);

    const failFetch: typeof fetch = vi.fn(
      async () => new Response('bad logql', { status: 400 }),
    );
    await expect(
      queryLokiLogs({ query: '{app="a"}', fetchFn: failFetch }),
    ).rejects.toThrow(/HTTP 400/);
  });
});

describe('HomelabDiagnostics & HOMELAB_HELPER_SCRIPTS', () => {
  it('executes allowed kubectl commands and refuses disallowed commands before invoking execFn', async () => {
    const execFn = vi.fn(async () => ({
      exitCode: 0,
      stdout: 'NAME\nbudget-api-1\n',
      stderr: '',
    }));

    const diag = new HomelabDiagnostics({
      config: {
        enabled: true,
        allowedNamespaces: ['budget-app'],
      },
      execFn,
    });

    expect(diag.isEnabled()).toBe(true);
    expect(diag.buildSystemNote(true)).toContain('budget-app');
    expect(diag.buildSystemNote(false)).toBe('');

    const ok = await diag.runKubectl(['get', 'pods', '-n', 'budget-app']);
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout).toContain('budget-api-1');
    expect(execFn).toHaveBeenCalledTimes(1);

    await expect(
      diag.runKubectl(['get', 'secrets', '-n', 'budget-app']),
    ).rejects.toThrow(/Blocked homelab kubectl command/i);
    // Must never invoke execFn for blocked commands
    expect(execFn).toHaveBeenCalledTimes(1);
  });

  it('exports bash helper scripts for Dockerfile.runner', () => {
    expect(Object.keys(HOMELAB_HELPER_SCRIPTS).sort()).toEqual([
      'homelab-logs',
      'homelab-loki',
      'homelab-pods',
    ]);
    for (const script of Object.values(HOMELAB_HELPER_SCRIPTS)) {
      expect(script.startsWith('#!/usr/bin/env bash')).toBe(true);
      expect(script).toContain('set -euo pipefail');
    }
    expect(HOMELAB_HELPER_SCRIPTS['homelab-pods']).toContain('HOMELAB_ALLOWED_NAMESPACES');
    expect(HOMELAB_HELPER_SCRIPTS['homelab-logs']).toContain('HOMELAB_ALLOWED_NAMESPACES');
    expect(HOMELAB_HELPER_SCRIPTS['homelab-loki']).toContain('/loki/api/v1/query_range');
  });
});
