CREATE TABLE IF NOT EXISTS "cli_companions" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "binary" text NOT NULL,
  "install_command" text,
  "login_command" text,
  "auth_check_command" text,
  "quota_command" text,
  "quota_regex" text,
  "quota_label" text,
  "quota_unit" text,
  "state_dirs" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "enabled" boolean NOT NULL DEFAULT true,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "uq_cli_companions_name" ON "cli_companions" ("name");
CREATE INDEX IF NOT EXISTS "idx_cli_companions_enabled" ON "cli_companions" ("enabled");

ALTER TABLE "provider_accounts"
  ADD COLUMN IF NOT EXISTS "companion_id" text REFERENCES "cli_companions"("id") ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS "idx_provider_accounts_companion_id" ON "provider_accounts" ("companion_id");
