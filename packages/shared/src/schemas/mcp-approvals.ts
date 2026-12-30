import { z } from 'zod';

// ---------------------------------------------------------------------------
// Approval Gates for Agent-Turn MCP Servers
// ---------------------------------------------------------------------------
//
// Users may attach MCP servers with write capabilities to AgentMesh sessions.
// Mutating tool calls are held behind human-in-the-loop approval gates enforced
// by a runner-side built-in stdio MCP proxy (`--mcp-approval-proxy`) so the
// harness never receives the raw upstream command/URL/credentials and Autopilot
// permission-bypass flags cannot skip the gate.

/** Per-server approval gating mode. */
export const McpApprovalModeSchema = z.enum(['off', 'gate_writes', 'gate_all']);
export type McpApprovalMode = z.infer<typeof McpApprovalModeSchema>;

/**
 * Per-tool classification within a gated server.
 *
 * - `read`: the tool is read-only; auto-runs under `gate_writes` (and is the
 *   only policy that auto-runs in read-only Plan Mode).
 * - `write`: the tool may mutate; gated under both approval modes.
 * - `deny`: the tool is hidden from `tools/list` and always blocked.
 * - `always`: the user gave a standing approval ("Always approve" on an
 *   approval card). Auto-runs under BOTH `gate_writes` and `gate_all`, but is
 *   NOT a read-only classification: Plan Mode still blocks it. Keeping this
 *   distinct from `read` is what makes "Always approve" meaningful under
 *   `gate_all` without silently bypassing Plan Mode's read-only guarantee.
 */
export const McpToolPolicySchema = z.enum(['read', 'write', 'deny', 'always']);
export type McpToolPolicy = z.infer<typeof McpToolPolicySchema>;

export const MCP_TOOL_POLICY_MAX_ENTRIES = 500;
export const MCP_TOOL_NAME_MAX_LENGTH = 200;

/** One persisted per-tool policy entry (`toolPolicies` on an MCP server). */
export const McpToolPolicyEntrySchema = z.object({
  name: z.string().trim().min(1).max(MCP_TOOL_NAME_MAX_LENGTH),
  policy: McpToolPolicySchema,
});
export type McpToolPolicyEntry = z.infer<typeof McpToolPolicyEntrySchema>;

/**
 * Fail-closed default: under `gate_writes`, any tool not explicitly listed as
 * `read` (including newly discovered tools) requires approval.
 */
export const MCP_GATE_UNCLASSIFIED_POLICY: McpToolPolicy = 'write';

/** Lifecycle of an approval request row. */
export const McpApprovalStatusSchema = z.enum([
  'pending',
  'approved',
  'denied',
  'expired',
  'cancelled',
]);
export type McpApprovalStatus = z.infer<typeof McpApprovalStatusSchema>;

/** User decision actions on the approval card. */
export const McpApprovalDecisionSchema = z.enum([
  'approve_once',
  'approve_session',
  'approve_always',
  'deny',
]);
export type McpApprovalDecision = z.infer<typeof McpApprovalDecisionSchema>;

/** Outcome reported by the runner proxy after an approved call executed. */
export const McpApprovalOutcomeSchema = z.enum(['ok', 'tool_error', 'upstream_error']);
export type McpApprovalOutcome = z.infer<typeof McpApprovalOutcomeSchema>;

/** Default wait budget for a gated tool call before it fails closed. */
export const MCP_APPROVAL_DEFAULT_TIMEOUT_MS = 600_000;
export const MCP_APPROVAL_TIMEOUT_MIN_MS = 60_000;
export const MCP_APPROVAL_TIMEOUT_MAX_MS = 3_600_000;

/** Placeholder stored in place of a secret-looking argument value. */
export const MCP_REDACTED_PLACEHOLDER = '***redacted***';

/** Local mirror of domain.ts's name cap (kept here to avoid a circular import). */
const MCP_SERVER_NAME_MAX_LENGTH_LOCAL = 64;

/**
 * Key patterns whose values are treated as secrets when redacting MCP tool
 * arguments for storage / SSE / API payloads.
 */
export const MCP_SECRET_KEY_RE =
  /(token|secret|password|passwd|authorization|api[_-]?key|cookie|credential|private[_-]?key|client[_-]?secret)/i;

/** Redacts `Bearer <...>` tokens inside free-form string values. */
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Recursively masks values whose keys match {@link MCP_SECRET_KEY_RE} and
 * bearer-token substrings inside string values. Safe to call on arbitrary
 * JSON-shaped tool arguments before persisting or broadcasting them.
 */
export function redactMcpSecrets(value: unknown, depth = 0): unknown {
  if (depth > 12) return MCP_REDACTED_PLACEHOLDER;
  if (Array.isArray(value)) {
    return value.map((item) => redactMcpSecrets(item, depth + 1));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = MCP_SECRET_KEY_RE.test(key)
        ? MCP_REDACTED_PLACEHOLDER
        : redactMcpSecrets(item, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') {
    return value.replace(BEARER_TOKEN_RE, 'Bearer ' + MCP_REDACTED_PLACEHOLDER);
  }
  return value;
}

/** Recursively sorts object keys so two equal argument sets hash identically. */
export function canonicalizeMcpArgs(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeMcpArgs(item));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalizeMcpArgs(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * Canonical JSON serialization used as the input to the approval args hash.
 * Both the runner proxy and the server hash over this exact string so the
 * approval record is bound to the precise arguments the user saw.
 */
export function canonicalizeMcpArgsJson(value: unknown): string {
  return JSON.stringify(canonicalizeMcpArgs(value) ?? null);
}

export const McpApprovalRequestDtoSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  serverId: z.string().min(1),
  serverName: z.string().min(1),
  toolName: z.string().min(1),
  /** SHA-256 (hex) over the canonicalized tool arguments. */
  argsHash: z.string().min(1),
  /** Secret-redacted tool arguments (never the raw values). */
  redactedArgs: z.unknown().nullable().default(null),
  status: McpApprovalStatusSchema,
  decision: McpApprovalDecisionSchema.nullable().default(null),
  reason: z.string().nullable().default(null),
  outcome: McpApprovalOutcomeSchema.nullable().default(null),
  createdAt: z.string().datetime(),
  decidedAt: z.string().datetime().nullable().default(null),
  expiresAt: z.string().datetime(),
});
export type McpApprovalRequestDto = z.infer<typeof McpApprovalRequestDtoSchema>;

// ---------------------------------------------------------------------------
// Runner-facing API contracts (Bearer scoped turn token)
// ---------------------------------------------------------------------------

/** Body of `POST /api/runner/mcp-approvals` from the runner approval proxy. */
export const RunnerMcpApprovalCreateBodySchema = z.object({
  serverId: z.string().trim().min(1).max(128),
  serverName: z.string().trim().min(1).max(MCP_SERVER_NAME_MAX_LENGTH_LOCAL),
  toolName: z.string().trim().min(1).max(MCP_TOOL_NAME_MAX_LENGTH),
  /** Raw tool arguments; the server hashes + redacts them immediately. */
  args: z.unknown().nullable().optional(),
  /** Client-computed canonical args hash (server recomputes and binds it). */
  argsHash: z.string().trim().regex(/^[a-f0-9]{64}$/),
});
export type RunnerMcpApprovalCreateBody = z.infer<typeof RunnerMcpApprovalCreateBodySchema>;

/**
 * Response of `POST /api/runner/mcp-approvals` and of the long-poll
 * `GET /api/runner/mcp-approvals/:id/wait`. The proxy only forwards the call
 * when `status === 'approved'` AND `argsHash` matches its own computation.
 */
export const McpApprovalWaitResponseSchema = z.object({
  id: z.string().min(1),
  status: McpApprovalStatusSchema,
  decision: McpApprovalDecisionSchema.nullable(),
  reason: z.string().nullable(),
  argsHash: z.string().min(1),
  expiresAt: z.string().datetime(),
});
export type McpApprovalWaitResponse = z.infer<typeof McpApprovalWaitResponseSchema>;

/** Body of `POST /api/runner/mcp-approvals/:id/outcome`. */
export const RunnerMcpApprovalOutcomeBodySchema = z.object({
  outcome: McpApprovalOutcomeSchema,
  detail: z.string().max(2_000).optional(),
});
export type RunnerMcpApprovalOutcomeBody = z.infer<typeof RunnerMcpApprovalOutcomeBodySchema>;

/** Body of `POST /api/mcp-approvals/:id/decide` (user-facing). */
export const DecideMcpApprovalBodySchema = z.object({
  decision: McpApprovalDecisionSchema,
  reason: z.string().trim().max(2_000).optional(),
});
export type DecideMcpApprovalBody = z.infer<typeof DecideMcpApprovalBodySchema>;

/** `GET /api/mcp-approvals` query (audit tab). */
export const ListMcpApprovalsQuerySchema = z.object({
  sessionId: z.string().trim().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/**
 * Resolves the effective policy for a tool call under a gating mode.
 * Returns `null` when the call needs no approval (`read`/`always` under
 * gate_writes, `always` under gate_all, or approvalMode `off`).
 *
 * - `gate_writes`: explicit `read` and standing `always` approvals auto-run;
 *   `write`/`deny`/unclassified follow the explicit policy (unclassified
 *   fails closed to `write`).
 * - `gate_all`: every tool requires approval unless explicitly `deny` or
 *   carrying a standing `always` approval — even tools classified `read`
 *   (the mode means "gate everything the user has not explicitly approved").
 *
 * Plan Mode read-only enforcement happens in the runner approval proxy, which
 * only auto-runs `read` there; `always` approvals never bypass Plan Mode.
 */
export function resolveMcpToolPolicy(
  approvalMode: McpApprovalMode,
  toolPolicies: readonly McpToolPolicyEntry[],
  toolName: string,
): McpToolPolicy | null {
  if (approvalMode === 'off') {
    return null;
  }
  const explicit = toolPolicies.find((entry) => entry.name === toolName);
  if (explicit?.policy === 'deny') {
    return 'deny';
  }
  // Standing user approval: auto-runs under both gating modes. Plan Mode
  // still blocks it because the proxy only auto-runs `read` there.
  if (explicit?.policy === 'always') {
    return null;
  }
  if (approvalMode === 'gate_all') {
    return MCP_GATE_UNCLASSIFIED_POLICY;
  }
  return explicit?.policy ?? MCP_GATE_UNCLASSIFIED_POLICY;
}