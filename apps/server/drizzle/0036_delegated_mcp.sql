ALTER TABLE "mcp_servers"
  ADD COLUMN IF NOT EXISTS "allow_delegation" boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "delegated_allowed_tools" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "delegated_tool_prefix" text;

CREATE UNIQUE INDEX IF NOT EXISTS "uq_mcp_servers_delegated_tool_prefix"
  ON "mcp_servers" ("delegated_tool_prefix")
  WHERE "delegated_tool_prefix" IS NOT NULL;

ALTER TABLE "mcp_keys"
  ADD COLUMN IF NOT EXISTS "allowed_delegated_server_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "delegated_tool_allowlist" jsonb;

ALTER TABLE "mcp_oauth_clients"
  ADD COLUMN IF NOT EXISTS "allowed_delegated_server_ids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS "delegated_tool_allowlist" jsonb;
