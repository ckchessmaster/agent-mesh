import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  DecideMcpApprovalBodySchema,
  McpApprovalRequestDtoSchema,
  McpApprovalModeSchema,
  McpToolPolicyEntrySchema,
  RunnerMcpApprovalCreateBodySchema,
  canonicalizeMcpArgsJson,
  redactMcpSecrets,
  resolveMcpToolPolicy,
  type McpApprovalRequestDto,
} from './mcp-approvals.js';

describe('mcp-approvals schemas', () => {
  it('parses approval modes and tool policies', () => {
    expect(McpApprovalModeSchema.parse('gate_writes')).toBe('gate_writes');
    expect(McpApprovalModeSchema.safeParse('gate_everything').success).toBe(false);
    expect(McpToolPolicyEntrySchema.parse({ name: 'create_issue', policy: 'deny' })).toEqual({
      name: 'create_issue',
      policy: 'deny',
    });
    expect(
      McpToolPolicyEntrySchema.safeParse({ name: '', policy: 'read' }).success,
    ).toBe(false);
  });

  it('validates the runner create body (argsHash must be sha256 hex)', () => {
    const ok = RunnerMcpApprovalCreateBodySchema.safeParse({
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      args: { title: 'x' },
      argsHash: 'a'.repeat(64),
    });
    expect(ok.success).toBe(true);
    const bad = RunnerMcpApprovalCreateBodySchema.safeParse({
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      argsHash: 'not-a-hash',
    });
    expect(bad.success).toBe(false);
  });

  it('validates the decide body', () => {
    expect(DecideMcpApprovalBodySchema.parse({ decision: 'approve_session' })).toEqual({
      decision: 'approve_session',
    });
    expect(
      DecideMcpApprovalBodySchema.safeParse({ decision: 'approve_forever' }).success,
    ).toBe(false);
  });

  it('round-trips the request DTO', () => {
    const dto: McpApprovalRequestDto = {
      id: 'req-1',
      sessionId: 'sess-1',
      turnId: 'turn-1',
      serverId: 'srv-1',
      serverName: 'github-mcp',
      toolName: 'create_issue',
      argsHash: 'b'.repeat(64),
      redactedArgs: { title: 'hello' },
      status: 'pending',
      decision: null,
      reason: null,
      outcome: null,
      createdAt: '2026-12-30T00:00:00.000Z',
      decidedAt: null,
      expiresAt: '2026-12-30T00:10:00.000Z',
    };
    expect(McpApprovalRequestDtoSchema.parse(dto)).toEqual(dto);
  });
});

describe('canonicalizeMcpArgsJson', () => {
  it('sorts object keys recursively so equal arg sets hash identically', () => {
    const a = { b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } };
    const b = { a: { c: [3, { y: 2, z: 1 }], d: 2 }, b: 1 };
    expect(canonicalizeMcpArgsJson(a)).toBe(canonicalizeMcpArgsJson(b));
    const hash = (v: unknown) =>
      createHash('sha256').update(canonicalizeMcpArgsJson(v)).digest('hex');
    expect(hash(a)).toBe(hash(b));
  });

  it('preserves array order and coerces undefined to null', () => {
    expect(canonicalizeMcpArgsJson([2, 1])).toBe('[2,1]');
    expect(canonicalizeMcpArgsJson(undefined)).toBe('null');
  });
});

describe('redactMcpSecrets', () => {
  it('masks secret-looking keys recursively', () => {
    const redacted = redactMcpSecrets({
      username: 'octocat',
      api_key: 'sk-supersecret',
      nested: { Authorization: 'basic abc', keep: 'ok', token_count: 5 },
    }) as Record<string, unknown>;
    expect(redacted.username).toBe('octocat');
    expect(redacted.api_key).toBe('***redacted***');
    const nested = redacted.nested as Record<string, unknown>;
    expect(nested.Authorization).toBe('***redacted***');
    expect(nested.keep).toBe('ok');
    // token_count contains "token" — conservative masking is acceptable.
    expect(nested.token_count).toBe('***redacted***');
  });

  it('redacts bearer tokens inside string values', () => {
    const redacted = redactMcpSecrets({
      header: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      other: 'no secrets here',
    }) as Record<string, unknown>;
    expect(redacted.header).toBe('Bearer ***redacted***');
    expect(redacted.other).toBe('no secrets here');
  });

  it('handles arrays and deep nesting without throwing', () => {
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: 'x' } } } } } } } } } };
    expect(() => redactMcpSecrets(deep)).not.toThrow();
    expect(redactMcpSecrets([{ password: 'p' }, 'plain'])).toEqual([
      { password: '***redacted***' },
      'plain',
    ]);
  });
});

describe('resolveMcpToolPolicy', () => {
  const policies = [
    { name: 'read_file', policy: 'read' as const },
    { name: 'write_file', policy: 'write' as const },
    { name: 'rm_rf', policy: 'deny' as const },
    { name: 'deploy_prod', policy: 'always' as const },
  ];

  it('returns null only when approvalMode is off', () => {
    expect(resolveMcpToolPolicy('off', policies, 'write_file')).toBeNull();
  });

  it('honors explicit per-tool policies', () => {
    expect(resolveMcpToolPolicy('gate_writes', policies, 'read_file')).toBe('read');
    expect(resolveMcpToolPolicy('gate_writes', policies, 'write_file')).toBe('write');
    expect(resolveMcpToolPolicy('gate_writes', policies, 'rm_rf')).toBe('deny');
  });

  it('fails closed for unclassified/newly discovered tools', () => {
    expect(resolveMcpToolPolicy('gate_writes', policies, 'brand_new_tool')).toBe('write');
    expect(resolveMcpToolPolicy('gate_all', policies, 'brand_new_tool')).toBe('write');
  });

  it('gates everything under gate_all except explicit deny', () => {
    // gate_all means "gate everything": even read-classified tools require
    // approval; only explicit deny short-circuits.
    expect(resolveMcpToolPolicy('gate_all', policies, 'read_file')).toBe('write');
    expect(resolveMcpToolPolicy('gate_all', policies, 'rm_rf')).toBe('deny');
    expect(resolveMcpToolPolicy('gate_all', [], 'anything')).toBe('write');
  });

  it('treats standing `always` approvals as ungated under both modes', () => {
    // "Always approve" persists `always` so the tool auto-runs under
    // gate_writes AND gate_all (this is what makes it meaningful under
    // gate_all, where plain `read` entries stay gated).
    expect(resolveMcpToolPolicy('gate_writes', policies, 'deploy_prod')).toBeNull();
    expect(resolveMcpToolPolicy('gate_all', policies, 'deploy_prod')).toBeNull();
    // deny still short-circuits ahead of an always approval.
    expect(resolveMcpToolPolicy('gate_all', policies, 'rm_rf')).toBe('deny');
  });
});
