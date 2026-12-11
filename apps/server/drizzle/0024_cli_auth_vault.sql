CREATE TABLE IF NOT EXISTS "cli_auth_bundles" (
  "id" text PRIMARY KEY NOT NULL,
  "scope_type" text NOT NULL,
  "scope_key" text NOT NULL,
  "cli_profile" text DEFAULT '' NOT NULL,
  "encrypted_bundle" text NOT NULL,
  "content_hash" text NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "source_runner_id" text,
  "source_platform" text,
  "account_hint" text,
  "file_count" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_cli_auth_bundles_scope"
  ON "cli_auth_bundles" ("scope_type", "scope_key", "cli_profile");
