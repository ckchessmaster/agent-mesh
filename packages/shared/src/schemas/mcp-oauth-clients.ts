import { z } from 'zod';
import { DelegatedToolAllowlistSchema, McpKeyScopeSchema } from './mcp-keys.js';

/** Valid redirect URI: HTTPS anywhere, or HTTP on localhost/127.0.0.1 for local dev. */
export const McpOAuthRedirectUriSchema = z
  .string()
  .trim()
  .min(1, 'Redirect URI is required')
  .max(512)
  .refine((value) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return false;
    }
    if (parsed.protocol === 'https:') return true;
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
    return false;
  }, 'Redirect URI must use https:// (or http://localhost for local testing).');

export const McpOAuthSlugSchema = z
  .string()
  .trim()
  .min(3, 'Slug must be at least 3 characters')
  .max(64, 'Slug must be at most 64 characters')
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must be lowercase alphanumeric with hyphens');

export const GroupScopeOverridesSchema = z.record(
  z.string().trim().min(1).max(120),
  z.array(McpKeyScopeSchema).min(1).max(32),
);

/**
 * Managed OAuth 2.1 MCP client backed by a dedicated Authentik OAuth2/OpenID
 * Provider & Application. Client secrets are returned once at creation and
 * never stored or re-exposed by AgentMesh.
 */
export const McpOAuthClientSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1),
  /** Authentik OAuth2 `client_id` (verified as JWT `aud`). */
  clientId: z.string().min(1),
  /** Authentik OAuth2/OIDC issuer URL for this provider. */
  issuer: z.string().url(),
  authentikProviderId: z.number().int().nullable(),
  authentikAppPk: z.string().nullable(),
  redirectUris: z.array(z.string().min(1)).min(1),
  enabled: z.boolean(),
  /** Client-level permission ceiling; effective scopes never exceed this set. */
  scopes: z.array(McpKeyScopeSchema).min(1),
  /** `null` = all projects and global resources; otherwise project allowlist. */
  allowedProjectIds: z.array(z.string().min(1)).max(64).nullable(),
  /** Fail-closed list of delegated MCP server IDs this client may access (`[]` = none). */
  allowedDelegatedServerIds: z.array(z.string().min(1)).max(64).default([]),
  /** Optional per-server tool allowlist; omitted key = all server-allowed tools, `[]` = none. */
  delegatedToolAllowlist: DelegatedToolAllowlistSchema.nullable().default(null),
  /** Optional Authentik group names bound to the app and checked on JWT claims. */
  allowedGroups: z.array(z.string().min(1)).max(64).nullable(),
  /** Optional per-group narrowing overrides (intersected with `scopes`). */
  groupScopeOverrides: GroupScopeOverridesSchema.nullable(),
  expiresAt: z.string().datetime().nullable(),
  lastUsedAt: z.string().datetime().nullable(),
  revokedAt: z.string().datetime().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type McpOAuthClient = z.infer<typeof McpOAuthClientSchema>;

export const CreateMcpOAuthClientInputSchema = z.object({
  name: z.string().trim().min(1, 'Client name is required').max(80),
  slug: McpOAuthSlugSchema.optional(),
  redirectUris: z
    .array(McpOAuthRedirectUriSchema)
    .min(1, 'At least one redirect URI is required')
    .max(20),
  scopes: z.array(McpKeyScopeSchema).min(1, 'At least one scope is required').max(32),
  enabled: z.boolean().optional(),
  allowedProjectIds: z
    .array(z.string().trim().min(1).max(200))
    .max(64)
    .nullable()
    .optional(),
  allowedDelegatedServerIds: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
  delegatedToolAllowlist: DelegatedToolAllowlistSchema.nullable().optional(),
  allowedGroups: z
    .array(z.string().trim().min(1).max(120))
    .max(64)
    .nullable()
    .optional(),
  groupScopeOverrides: GroupScopeOverridesSchema.nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
});
export type CreateMcpOAuthClientInput = z.infer<typeof CreateMcpOAuthClientInputSchema>;

export const UpdateMcpOAuthClientInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  redirectUris: z.array(McpOAuthRedirectUriSchema).min(1).max(20).optional(),
  scopes: z.array(McpKeyScopeSchema).min(1).max(32).optional(),
  enabled: z.boolean().optional(),
  allowedProjectIds: z
    .array(z.string().trim().min(1).max(200))
    .max(64)
    .nullable()
    .optional(),
  allowedDelegatedServerIds: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
  delegatedToolAllowlist: DelegatedToolAllowlistSchema.nullable().optional(),
  allowedGroups: z
    .array(z.string().trim().min(1).max(120))
    .max(64)
    .nullable()
    .optional(),
  groupScopeOverrides: GroupScopeOverridesSchema.nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  revoked: z.boolean().optional(),
});
export type UpdateMcpOAuthClientInput = z.infer<typeof UpdateMcpOAuthClientInputSchema>;

export const CreateMcpOAuthClientResponseSchema = z.object({
  client: McpOAuthClientSchema,
  /** Returned once at creation; never stored in AgentMesh Postgres. */
  clientSecret: z.string().min(1),
});
export type CreateMcpOAuthClientResponse = z.infer<typeof CreateMcpOAuthClientResponseSchema>;

export const McpOAuthClientsStatusSchema = z.object({
  authentikConfigured: z.boolean(),
  authentikBaseUrl: z.string().nullable(),
});
export type McpOAuthClientsStatus = z.infer<typeof McpOAuthClientsStatusSchema>;

export const AuthentikGroupSchema = z.object({
  pk: z.string().min(1),
  name: z.string().min(1),
});
export type AuthentikGroup = z.infer<typeof AuthentikGroupSchema>;

export function slugifyMcpOAuthClientName(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const slug = base ? `agentmesh-mcp-${base}` : 'agentmesh-mcp-client';
  return slug.replace(/-+$/g, '').slice(0, 64);
}
