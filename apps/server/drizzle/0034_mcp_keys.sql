CREATE TABLE IF NOT EXISTS "mcp_keys" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL UNIQUE,
  "key_hash" text NOT NULL UNIQUE,
  "key_prefix" text NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  "scopes" jsonb NOT NULL,
  "allowed_project_ids" jsonb,
  "expires_at" timestamp with time zone,
  "last_used_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_mcp_keys_key_hash" ON "mcp_keys" ("key_hash");