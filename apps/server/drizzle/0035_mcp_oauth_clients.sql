CREATE TABLE IF NOT EXISTS "mcp_oauth_clients" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL UNIQUE,
  "slug" text NOT NULL UNIQUE,
  "client_id" text NOT NULL UNIQUE,
  "issuer" text NOT NULL,
  "authentik_provider_id" integer,
  "authentik_app_pk" text,
  "redirect_uris" jsonb NOT NULL,
  "enabled" boolean NOT NULL DEFAULT true,
  "scopes" jsonb NOT NULL,
  "allowed_project_ids" jsonb,
  "allowed_groups" jsonb,
  "group_scope_overrides" jsonb,
  "expires_at" timestamp with time zone,
  "last_used_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_mcp_oauth_clients_client_id" ON "mcp_oauth_clients" ("client_id");