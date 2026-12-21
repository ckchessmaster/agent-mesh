-- Preserve any leftover AgentMesh v2 `mcp_servers` table (which lacks v3's `project_id` column)
-- by renaming it out of the way before creating the v3 `mcp_servers` table.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = current_schema()
      AND table_name = 'mcp_servers'
  ) AND NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = 'mcp_servers'
      AND column_name = 'project_id'
  ) THEN
    IF EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema()
        AND c.relname = 'mcp_servers_pkey'
    ) THEN
      ALTER INDEX mcp_servers_pkey RENAME TO mcp_servers_v2_legacy_pkey;
    END IF;
    IF EXISTS (
      SELECT 1
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema()
        AND c.relname = 'pk_mcp_servers'
    ) THEN
      ALTER INDEX pk_mcp_servers RENAME TO pk_mcp_servers_v2_legacy;
    END IF;
    IF NOT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name = 'mcp_servers_v2_legacy'
    ) THEN
      ALTER TABLE mcp_servers RENAME TO mcp_servers_v2_legacy;
    ELSE
      ALTER TABLE mcp_servers RENAME TO mcp_servers_v2_legacy_dup;
    END IF;
  END IF;
END $$;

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