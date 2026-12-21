CREATE TABLE IF NOT EXISTS "mcp_servers" (
  "id" text PRIMARY KEY NOT NULL,
  "scope" text NOT NULL DEFAULT 'global',
  "project_id" text REFERENCES "projects"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "description" text NOT NULL DEFAULT '',
  "transport" text NOT NULL DEFAULT 'stdio',
  "command" text,
  "args_json" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "url" text,
  "enabled" boolean NOT NULL DEFAULT true,
  "allow_in_plan_mode" boolean NOT NULL DEFAULT false,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "idx_mcp_servers_project_id" ON "mcp_servers" ("project_id");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_mcp_servers_global_name" ON "mcp_servers" ("name") WHERE "scope" = 'global';
CREATE UNIQUE INDEX IF NOT EXISTS "uq_mcp_servers_project_name" ON "mcp_servers" ("project_id", "name") WHERE "scope" = 'project';

CREATE TABLE IF NOT EXISTS "mcp_server_entries" (
  "id" text PRIMARY KEY NOT NULL,
  "server_id" text NOT NULL REFERENCES "mcp_servers"("id") ON DELETE CASCADE,
  "kind" text NOT NULL DEFAULT 'env',
  "key" text NOT NULL,
  "encrypted_value" text NOT NULL,
  "is_secret" boolean NOT NULL DEFAULT true,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "idx_mcp_server_entries_server_id" ON "mcp_server_entries" ("server_id");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_mcp_server_entries_server_kind_key" ON "mcp_server_entries" ("server_id", "kind", "key");