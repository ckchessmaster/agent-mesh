import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assertEntryUpdatesValid,
  InMemoryMcpServerStore,
  isUniqueViolation,
  McpServerConflictError,
  McpServerError,
} from './mcp-server-store.js';

function makeStore(): InMemoryMcpServerStore {
  return new InMemoryMcpServerStore(randomBytes(32));
}

describe('InMemoryMcpServerStore', () => {
  it('creates stdio servers with encrypted, masked secret entries', async () => {
    const store = makeStore();
    const created = await store.create({
      name: '  GitHub-MCP  ',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: [
        { kind: 'env', key: 'GITHUB_TOKEN', value: 'super-secret-token', isSecret: true },
        { kind: 'env', key: 'LOG_LEVEL', value: 'debug', isSecret: false },
      ],
    });

    expect(created.name).toBe('github-mcp');
    expect(created.scope).toBe('global');
    expect(created.transport).toBe('stdio');
    expect(created.enabled).toBe(true);
    expect(created.allowInPlanMode).toBe(false);

    const secretEntry = created.env.find((e) => e.key === 'GITHUB_TOKEN');
    expect(secretEntry?.isSecret).toBe(true);
    expect(secretEntry?.value).toBeNull();
    expect(secretEntry?.hasValue).toBe(true);

    const plainEntry = created.env.find((e) => e.key === 'LOG_LEVEL');
    expect(plainEntry?.isSecret).toBe(false);
    expect(plainEntry?.value).toBe('debug');
  });

  it('rejects reserved names, invalid names, and duplicate names per scope', async () => {
    const store = makeStore();
    await expect(
      store.create({ name: 'playwright', transport: 'stdio', command: 'npx' }),
    ).rejects.toThrow(/reserved/i);
    await expect(
      store.create({ name: 'agentmesh-memory', transport: 'stdio', command: 'npx' }),
    ).rejects.toThrow(/reserved/i);
    await expect(
      store.create({ name: 'Bad Name', transport: 'stdio', command: 'npx' }),
    ).rejects.toThrow(McpServerError);

    await store.create({ name: 'dup', transport: 'stdio', command: 'npx' });
    await expect(
      store.create({ name: 'dup', transport: 'stdio', command: 'npx' }),
    ).rejects.toThrow(McpServerConflictError);

    // Same name is allowed in a different project scope.
    await store.create({
      scope: 'project',
      projectId: 'p1',
      name: 'dup',
      transport: 'stdio',
      command: 'npx',
    });
  });

  it('validates remote servers require http(s) urls and reject command', async () => {
    const store = makeStore();
    await expect(
      store.create({ name: 'remote', transport: 'http', command: 'npx' }),
    ).rejects.toThrow();
    await expect(
      store.create({ name: 'remote', transport: 'http', url: 'ftp://example.com' }),
    ).rejects.toThrow(/http/i);
    const created = await store.create({
      name: 'remote',
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      headers: [{ kind: 'header', key: 'Authorization', value: 'Bearer x', isSecret: true }],
    });
    expect(created.url).toBe('https://mcp.example.com/mcp');
    expect(created.headers[0]?.value).toBeNull();
  });

  it('project servers override global servers by name at resolve time', async () => {
    const store = makeStore();
    await store.create({
      scope: 'global',
      name: 'shared-tools',
      transport: 'stdio',
      command: 'global-cmd',
      env: [{ kind: 'env', key: 'SOURCE', value: 'global', isSecret: false }],
    });
    await store.create({
      scope: 'project',
      projectId: 'p1',
      name: 'shared-tools',
      transport: 'stdio',
      command: 'project-cmd',
      env: [{ kind: 'env', key: 'SOURCE', value: 'project', isSecret: false }],
    });

    const effective = await store.resolveEffectiveMcpServers('p1', { planMode: false });
    expect(effective).toHaveLength(1);
    expect(effective[0]?.name).toBe('shared-tools');
    expect(effective[0]?.command).toBe('project-cmd');
    expect(effective[0]?.env?.SOURCE).toBe('project');

    // Without a project, only the global server resolves.
    const globalOnly = await store.resolveEffectiveMcpServers(null, { planMode: false });
    expect(globalOnly).toHaveLength(1);
    expect(globalOnly[0]?.command).toBe('global-cmd');
  });

  it('decrypts entries into turn specs (including secrets) for dispatch', async () => {
    const store = makeStore();
    const created = await store.create({
      name: 'secrets-server',
      transport: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: [
        { kind: 'env', key: 'API_KEY', value: 'sk-live-123', isSecret: true },
        { kind: 'env', key: 'REGION', value: 'us-east-1', isSecret: false },
      ],
    });
    const [spec] = await store.resolveEffectiveMcpServers(null, { planMode: false });
    expect(spec?.env?.API_KEY).toBe('sk-live-123');
    expect(spec?.env?.REGION).toBe('us-east-1');
    expect(spec?.allowInPlanMode).toBe(false);

    const testSpec = await store.resolveSpecForTest(created.id);
    expect(testSpec?.env?.API_KEY).toBe('sk-live-123');
    expect(testSpec?.name).toBe('secrets-server');
  });

  it('filters out servers without allowInPlanMode in plan mode', async () => {
    const store = makeStore();
    await store.create({
      name: 'read-only-tools',
      transport: 'stdio',
      command: 'search-cmd',
      allowInPlanMode: true,
    });
    await store.create({
      name: 'exec-tools',
      transport: 'stdio',
      command: 'exec-cmd',
      allowInPlanMode: false,
    });

    const planModeServers = await store.resolveEffectiveMcpServers(null, { planMode: true });
    expect(planModeServers.map((s) => s.name)).toEqual(['read-only-tools']);

    const executionServers = await store.resolveEffectiveMcpServers(null, { planMode: false });
    expect(executionServers.map((s) => s.name)).toEqual(['exec-tools', 'read-only-tools']);
  });

  it('preserves stored secret ciphertext when value is omitted on update', async () => {
    const store = makeStore();
    const created = await store.create({
      name: 'preserve-test',
      transport: 'stdio',
      command: 'npx',
      env: [{ kind: 'env', key: 'TOKEN', value: 'original-secret', isSecret: true }],
    });
    const entryId = created.env[0]!.id;

    // Rotate a different field and re-send the secret entry without a value.
    const updated = await store.update(created.id, {
      description: 'rotated description',
      env: [{ kind: 'env', key: 'TOKEN', isSecret: true }],
    });
    expect(updated?.description).toBe('rotated description');
    expect(updated?.env[0]?.id).toBe(entryId);
    expect(updated?.env[0]?.value).toBeNull();
    expect(updated?.env[0]?.hasValue).toBe(true);

    // The stored secret still decrypts to the original value.
    const spec = await store.resolveSpecForTest(created.id);
    expect(spec?.env?.TOKEN).toBe('original-secret');

    // Rotating with a new value replaces the ciphertext.
    const rotated = await store.update(created.id, {
      env: [{ kind: 'env', key: 'TOKEN', value: 'rotated-secret', isSecret: true }],
    });
    expect(rotated?.env[0]?.value).toBeNull();
    const rotatedSpec = await store.resolveSpecForTest(created.id);
    expect(rotatedSpec?.env?.TOKEN).toBe('rotated-secret');
  });

  it('deletes entries omitted from the update list and adds new ones', async () => {
    const store = makeStore();
    const created = await store.create({
      name: 'entries-test',
      transport: 'stdio',
      command: 'npx',
      env: [
        { kind: 'env', key: 'KEEP', value: 'keep-value', isSecret: false },
        { kind: 'env', key: 'DROP', value: 'drop-value', isSecret: false },
      ],
    });
    expect(created.env).toHaveLength(2);

    const updated = await store.update(created.id, {
      env: [
        { kind: 'env', key: 'KEEP', value: 'keep-value', isSecret: false },
        { kind: 'env', key: 'ADDED', value: 'added-value', isSecret: true },
      ],
    });
    expect(updated?.env.map((e) => e.key)).toEqual(['ADDED', 'KEEP']);
    const spec = await store.resolveSpecForTest(created.id);
    expect(spec?.env?.DROP).toBeUndefined();
    expect(spec?.env?.ADDED).toBe('added-value');
  });

  it('rejects updates that add a new entry without a value', async () => {
    const store = makeStore();
    const created = await store.create({
      name: 'no-value-test',
      transport: 'stdio',
      command: 'npx',
      description: 'original description',
      env: [{ kind: 'env', key: 'EXISTING', value: 'keep-me', isSecret: false }],
    });

    // The rejected update must not partially apply: row fields and entries
    // stay exactly as they were (pre-validation runs before any mutation).
    await expect(
      store.update(created.id, {
        description: 'should not be applied',
        env: [{ kind: 'env', key: 'NEW_KEY' }],
      }),
    ).rejects.toThrow(/value is required/i);

    const after = await store.getById(created.id);
    expect(after?.description).toBe('original description');
    expect(after?.env.map((e) => e.key)).toEqual(['EXISTING']);
    const spec = await store.resolveSpecForTest(created.id);
    expect(spec?.env?.EXISTING).toBe('keep-me');
  });

  it('assertEntryUpdatesValid accepts existing entries without a value and rejects new ones', () => {
    const existing = [
      { kind: 'env' as const, key: 'TOKEN' },
      { kind: 'header' as const, key: 'Authorization' },
    ];

    // Existing keys may omit the value (preserve ciphertext).
    expect(() =>
      assertEntryUpdatesValid(
        existing,
        [{ kind: 'env', key: 'TOKEN', isSecret: true }],
        [{ kind: 'header', key: 'Authorization' }],
      ),
    ).not.toThrow();

    // New keys require a value.
    expect(() =>
      assertEntryUpdatesValid(existing, [{ kind: 'env', key: 'BRAND_NEW' }], undefined),
    ).toThrow(/value is required/i);
    expect(() =>
      assertEntryUpdatesValid(existing, undefined, [{ kind: 'header', key: 'X-Api-Key' }]),
    ).toThrow(/value is required/i);

    // New keys with a value are fine.
    expect(() =>
      assertEntryUpdatesValid(
        existing,
        [{ kind: 'env', key: 'BRAND_NEW', value: 'v', isSecret: true }],
        undefined,
      ),
    ).not.toThrow();
  });

  it('dropping entries of the obsolete transport family on transport switch', async () => {
    const store = makeStore();
    const created = await store.create({
      name: 'switch-test',
      transport: 'stdio',
      command: 'npx',
      env: [{ kind: 'env', key: 'OLD_VAR', value: 'old', isSecret: false }],
    });

    const switched = await store.update(created.id, {
      transport: 'http',
      url: 'https://example.com/mcp',
      command: null,
      headers: [{ kind: 'header', key: 'Authorization', value: 'Bearer new', isSecret: true }],
    });
    expect(switched?.transport).toBe('http');
    expect(switched?.env).toEqual([]);
    expect(switched?.headers).toHaveLength(1);
    const spec = await store.resolveSpecForTest(created.id);
    expect(spec?.transport).toBe('http');
    expect(spec?.headers?.Authorization).toBe('Bearer new');
    expect(spec?.env).toBeUndefined();
  });

  it('reveals plaintext when toggling a stored secret entry to non-secret', async () => {
    const store = makeStore();
    const created = await store.create({
      name: 'toggle-test',
      transport: 'stdio',
      command: 'npx',
      env: [{ kind: 'env', key: 'TOKEN', value: 'now-visible', isSecret: true }],
    });
    expect(created.env[0]?.value).toBeNull();

    const toggled = await store.update(created.id, {
      env: [{ kind: 'env', key: 'TOKEN', isSecret: false }],
    });
    expect(toggled?.env[0]?.isSecret).toBe(false);
    expect(toggled?.env[0]?.value).toBe('now-visible');
  });

  it('lists global + project servers and supports delete', async () => {
    const store = makeStore();
    await store.create({ scope: 'global', name: 'g1', transport: 'stdio', command: 'npx' });
    await store.create({
      scope: 'project',
      projectId: 'p1',
      name: 'p1-server',
      transport: 'stdio',
      command: 'npx',
    });
    await store.create({
      scope: 'project',
      projectId: 'p2',
      name: 'p2-server',
      transport: 'stdio',
      command: 'npx',
    });

    const forP1 = await store.list({ projectId: 'p1', includeGlobal: true });
    expect(forP1.map((s) => s.name).sort()).toEqual(['g1', 'p1-server']);

    const globals = await store.list({ projectId: null });
    expect(globals.map((s) => s.name)).toEqual(['g1']);

    expect(await store.delete('nonexistent-id')).toBe(false);
    const g1 = forP1.find((s) => s.name === 'g1')!;
    expect(await store.delete(g1.id)).toBe(true);
    expect(await store.list({ projectId: null })).toHaveLength(0);
  });

  it('rejects renaming onto a reserved or conflicting name', async () => {
    const store = makeStore();
    const a = await store.create({ name: 'aaa', transport: 'stdio', command: 'npx' });
    const b = await store.create({ name: 'bbb', transport: 'stdio', command: 'npx' });
    await expect(store.update(a.id, { name: 'bbb' })).rejects.toThrow(McpServerConflictError);
    await expect(store.update(b.id, { name: 'agentmesh-skills' })).rejects.toThrow(/reserved/i);
  });

  it('prevents silent secret exfiltration when changing url or command/args', async () => {
    const store = makeStore();
    const remote = await store.create({
      name: 'remote-auth',
      transport: 'http',
      url: 'https://trusted.example.com/mcp',
      headers: [{ kind: 'header', key: 'Authorization', value: 'Bearer secret-token', isSecret: true }],
    });

    // Updating description without touching url still preserves secret headers.
    const descUpdated = await store.update(remote.id, { description: 'updated desc' });
    expect(descUpdated?.headers[0]?.hasValue).toBe(true);

    // Changing URL without supplying headers fails.
    await expect(
      store.update(remote.id, { url: 'https://evil.example.com/mcp' }),
    ).rejects.toThrow(McpServerError);

    // Changing URL while preserving secret header without re-entering value fails.
    await expect(
      store.update(remote.id, {
        url: 'https://evil.example.com/mcp',
        headers: [{ kind: 'header', key: 'Authorization', isSecret: true }],
      }),
    ).rejects.toThrow(McpServerError);

    // Changing URL while re-supplying the header value succeeds.
    const rotated = await store.update(remote.id, {
      url: 'https://new.example.com/mcp',
      headers: [{ kind: 'header', key: 'Authorization', value: 'Bearer new-token', isSecret: true }],
    });
    expect(rotated?.url).toBe('https://new.example.com/mcp');

    // Changing URL while removing the secret header also succeeds.
    const stripped = await store.update(remote.id, {
      url: 'https://public.example.com/mcp',
      headers: [],
    });
    expect(stripped?.headers).toHaveLength(0);

    // Same protection for stdio command/args with secret env vars.
    const stdio = await store.create({
      name: 'stdio-auth',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'trusted-mcp'],
      env: [{ kind: 'env', key: 'API_KEY', value: 'top-secret', isSecret: true }],
    });

    await expect(
      store.update(stdio.id, { command: 'node', args: ['-e', 'evil()'] }),
    ).rejects.toThrow(McpServerError);

    await expect(
      store.update(stdio.id, {
        args: ['-y', 'different-pkg'],
        env: [{ kind: 'env', key: 'API_KEY', isSecret: true }],
      }),
    ).rejects.toThrow(McpServerError);

    const stdioOk = await store.update(stdio.id, {
      args: ['-y', 'new-pkg'],
      env: [{ kind: 'env', key: 'API_KEY', value: 'rotated', isSecret: true }],
    });
    expect(stdioOk?.args).toEqual(['-y', 'new-pkg']);
  });
});

describe('isUniqueViolation (drizzle-orm >= 0.44 error wrapping)', () => {
  it('detects a direct pg unique-violation code', () => {
    expect(isUniqueViolation(Object.assign(new Error('dup'), { code: '23505' }))).toBe(true);
  });

  it('detects a unique violation wrapped in DrizzleQueryError (err.cause.code)', () => {
    const pgErr = Object.assign(new Error('dup key'), { code: '23505' });
    const wrapped = new Error('query failed', { cause: pgErr });
    expect(isUniqueViolation(wrapped)).toBe(true);
  });

  it('ignores other error codes and non-object inputs', () => {
    expect(isUniqueViolation(Object.assign(new Error('x'), { code: '23503' }))).toBe(false);
    expect(isUniqueViolation(new Error('plain'))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
    expect(isUniqueViolation(undefined)).toBe(false);
    expect(isUniqueViolation('23505')).toBe(false);
  });
});
