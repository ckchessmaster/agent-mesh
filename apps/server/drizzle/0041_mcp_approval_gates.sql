-- Approval gates for agent-turn MCP servers:
--  * per-server approval mode + per-tool policies on `mcp_servers`
--  * `mcp_approval_requests` audit/pending queue
--  * `mcp_approval_grants` powers "Approve for this session"

ALTER TABLE "mcp_servers"
  ADD COLUMN IF NOT EXISTS "approval_mode" text NOT NULL DEFAULT 'off',
  ADD COLUMN IF NOT EXISTS "tool_policies" jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE "mcp_servers"
  DROP CONSTRAINT IF EXISTS "mcp_servers_approval_mode_check";
ALTER TABLE "mcp_servers"
  ADD CONSTRAINT "mcp_servers_approval_mode_check"
  CHECK ("approval_mode" IN ('off', 'gate_writes', 'gate_all'));

CREATE TABLE IF NOT EXISTS "mcp_approval_requests" (
  "id" text PRIMARY KEY,
  "session_id" text NOT NULL REFERENCES "sessions"("id") ON DELETE CASCADE,
  "turn_id" text NOT NULL,
  "server_id" text NOT NULL,
  "server_name" text NOT NULL,
  "tool_name" text NOT NULL,
  "args_hash" text NOT NULL,
  "redacted_args" jsonb,
  "status" text NOT NULL DEFAULT 'pending',
  "decision" text,
  "reason" text,
  "outcome" text,
  "created_at" timestamptz NOT NULL DEFAULT NOW(),
  "decided_at" timestamptz,
  "expires_at" timestamptz NOT NULL
);

ALTER TABLE "mcp_approval_requests"
  DROP CONSTRAINT IF EXISTS "mcp_approval_requests_status_check";
ALTER TABLE "mcp_approval_requests"
  ADD CONSTRAINT "mcp_approval_requests_status_check"
  CHECK ("status" IN ('pending', 'approved', 'denied', 'expired', 'cancelled'));

ALTER TABLE "mcp_approval_requests"
  DROP CONSTRAINT IF EXISTS "mcp_approval_requests_decision_check";
ALTER TABLE "mcp_approval_requests"
  ADD CONSTRAINT "mcp_approval_requests_decision_check"
  CHECK ("decision" IS NULL OR "decision" IN ('approve_once', 'approve_session', 'approve_always', 'deny'));

ALTER TABLE "mcp_approval_requests"
  DROP CONSTRAINT IF EXISTS "mcp_approval_requests_outcome_check";
ALTER TABLE "mcp_approval_requests"
  ADD CONSTRAINT "mcp_approval_requests_outcome_check"
  CHECK ("outcome" IS NULL OR "outcome" IN ('ok', 'tool_error', 'upstream_error'));

CREATE INDEX IF NOT EXISTS "idx_mcp_approval_requests_session_id"
  ON "mcp_approval_requests" ("session_id");
CREATE INDEX IF NOT EXISTS "idx_mcp_approval_requests_status"
  ON "mcp_approval_requests" ("status");
CREATE INDEX IF NOT EXISTS "idx_mcp_approval_requests_server_id"
  ON "mcp_approval_requests" ("server_id");

CREATE TABLE IF NOT EXISTS "mcp_approval_grants" (
  "id" text PRIMARY KEY,
  "session_id" text NOT NULL REFERENCES "sessions"("id") ON DELETE CASCADE,
  "server_id" text NOT NULL,
  "tool_name" text NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_mcp_approval_grants_session_server_tool"
  ON "mcp_approval_grants" ("session_id", "server_id", "tool_name");