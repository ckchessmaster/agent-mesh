import { z } from 'zod';

/**
 * Prefix for inbound MCP keys (`amm_...`). Distinct from OpenAI-compatible
 * API keys (`am_...`, `/v1/*` only) and runner tokens (`amr_...`): MCP keys
 * authenticate external agents against the stateless Streamable HTTP MCP
 * endpoint (`POST /mcp`) and are never accepted on any other surface.
 */
export const MCP_KEY_PREFIX = 'amm_';

/** Granular capability scopes an MCP key may carry. */
export const MCP_KEY_SCOPES = [
  'memories:read',
  'memories:write',
  'memories:delete',
  'skills:read',
  'skills:write',
  'projects:read',
  'sessions:read',
  'sessions:plan',
  'sessions:write',
  'mcp_servers:read',
  'mcp_servers:write',
  'ephemeral_db:read',
  'ephemeral_db:write',
  'mcp:delegate',
] as const;

export const McpKeyScopeSchema = z.enum(MCP_KEY_SCOPES);
export type McpKeyScope = z.infer<typeof McpKeyScopeSchema>;

/** Permission-level presets offered in the UI / management API. */
export const McpKeyPermissionPresetSchema = z.enum([
  'read_only',
  'planner',
  'agent',
  'full',
  'custom',
]);
export type McpKeyPermissionPreset = z.infer<typeof McpKeyPermissionPresetSchema>;

/** Scope sets backing the named presets (`custom` is an arbitrary subset). */
export const MCP_KEY_PRESET_SCOPES: Record<
  Exclude<McpKeyPermissionPreset, 'custom'>,
  readonly McpKeyScope[]
> = {
  read_only: [
    'memories:read',
    'skills:read',
    'projects:read',
    'sessions:read',
    'mcp_servers:read',
    'ephemeral_db:read',
  ],
  planner: [
    'memories:read',
    'memories:write',
    'skills:read',
    'projects:read',
    'sessions:read',
    'sessions:plan',
    'mcp_servers:read',
    'ephemeral_db:read',
  ],
  agent: [
    'memories:read',
    'skills:read',
    'projects:read',
    'sessions:read',
    'mcp_servers:read',
    'ephemeral_db:read',
    'memories:write',
    'memories:delete',
    'sessions:write',
    'ephemeral_db:write',
  ],
  full: [
    'memories:read',
    'memories:write',
    'memories:delete',
    'skills:read',
    'skills:write',
    'projects:read',
    'sessions:read',
    'sessions:plan',
    'sessions:write',
    'mcp_servers:read',
    'mcp_servers:write',
    'ephemeral_db:read',
    'ephemeral_db:write',
  ],
};

/**
 * Resolves a preset to its scope list. Returns `null` for `custom` (the
 * caller supplies explicit scopes).
 */
export function mcpKeyPresetScopes(
  preset: McpKeyPermissionPreset,
): readonly McpKeyScope[] | null {
  if (preset === 'custom') return null;
  return MCP_KEY_PRESET_SCOPES[preset];
}

/**
 * Best-effort preset label for a stored scope set (UI badge). Returns
 * `custom` when the scopes do not exactly match a named preset.
 */
export function mcpKeyScopesToPreset(scopes: readonly string[]): McpKeyPermissionPreset {
  const normalized = [...new Set(scopes)].sort();
  for (const [preset, presetScopes] of Object.entries(MCP_KEY_PRESET_SCOPES) as Array<
    [Exclude<McpKeyPermissionPreset, 'custom'>, readonly McpKeyScope[]]
  >) {
    const expected = [...presetScopes].sort();
    if (normalized.length === expected.length && normalized.every((s, i) => s === expected[i])) {
      return preset;
    }
  }
  return 'custom';
}

export const DelegatedToolAllowlistSchema = z.record(
  z.string().min(1),
  z.array(z.string().min(1)).max(500),
);
export type DelegatedToolAllowlist = z.infer<typeof DelegatedToolAllowlistSchema>;

export const McpKeySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** Display-safe prefix of the raw key (full key is shown exactly once at creation). */
  keyPrefix: z.string().min(1),
  enabled: z.boolean(),
  /** Granular capability scopes; always non-empty. */
  scopes: z.array(McpKeyScopeSchema).min(1),
  /** `null` = all projects (and global resources); otherwise only these project ids are reachable. */
  allowedProjectIds: z.array(z.string().min(1)).max(64).nullable(),
  /** Fail-closed list of delegated MCP server IDs this key may access (`[]` = none). */
  allowedDelegatedServerIds: z.array(z.string().min(1)).max(64).default([]),
  /** Optional per-server tool allowlist; omitted key = all server-allowed tools, `[]` = none. */
  delegatedToolAllowlist: DelegatedToolAllowlistSchema.nullable().default(null),
  /** Optional expiry; `null` = never expires. Expired keys never authenticate. */
  expiresAt: z.string().datetime().nullable(),
  lastUsedAt: z.string().datetime().nullable(),
  /** Non-null once the key has been revoked; revoked keys never authenticate. */
  revokedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type McpKey = z.infer<typeof McpKeySchema>;

export const CreateMcpKeyInputSchema = z.object({
  name: z.string().trim().min(1, 'Key name is required').max(80),
  /** Explicit scope subset; must be non-empty. */
  scopes: z.array(McpKeyScopeSchema).min(1, 'At least one scope is required').max(32),
  /** Defaults to true when omitted. */
  enabled: z.boolean().optional(),
  /** `null` / `[]` = all projects; otherwise a project allowlist. */
  allowedProjectIds: z
    .array(z.string().trim().min(1).max(200))
    .max(64)
    .nullable()
    .optional(),
  /** Fail-closed list of delegated MCP server IDs this key may access (defaults to `[]`). */
  allowedDelegatedServerIds: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
  /** Optional per-server tool allowlist override. */
  delegatedToolAllowlist: DelegatedToolAllowlistSchema.nullable().optional(),
  /** Optional expiry timestamp (ISO 8601). */
  expiresAt: z.string().datetime().nullable().optional(),
});
export type CreateMcpKeyInput = z.input<typeof CreateMcpKeyInputSchema>;

/**
 * Partial update for an MCP key. Passing `null` for a scoping field clears it
 * back to unrestricted. `revoked: true` sets `revokedAt` (revoking is one-way;
 * a revoked key cannot be re-enabled).
 */
export const UpdateMcpKeyInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  enabled: z.boolean().optional(),
  scopes: z.array(McpKeyScopeSchema).min(1, 'At least one scope is required').max(32).optional(),
  allowedProjectIds: z
    .array(z.string().trim().min(1).max(200))
    .max(64)
    .nullable()
    .optional(),
  allowedDelegatedServerIds: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
  delegatedToolAllowlist: DelegatedToolAllowlistSchema.nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  revoked: z.boolean().optional(),
});
export type UpdateMcpKeyInput = z.input<typeof UpdateMcpKeyInputSchema>;

export const CreateMcpKeyResponseSchema = z.object({
  mcpKey: McpKeySchema,
  /** Raw key — returned ONCE at creation, never again. */
  key: z.string().min(1),
});
export type CreateMcpKeyResponse = z.infer<typeof CreateMcpKeyResponseSchema>;

export const UpdateMcpKeyResponseSchema = z.object({
  mcpKey: McpKeySchema,
});
export type UpdateMcpKeyResponse = z.infer<typeof UpdateMcpKeyResponseSchema>;

export const McpKeyListResponseSchema = z.object({
  mcpKeys: z.array(McpKeySchema),
});
export type McpKeyListResponse = z.infer<typeof McpKeyListResponseSchema>;