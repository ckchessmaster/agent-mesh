ALTER TABLE "cli_companions"
  ADD COLUMN IF NOT EXISTS "install_command_windows" text,
  ADD COLUMN IF NOT EXISTS "required_runner_labels" jsonb NOT NULL DEFAULT '[]'::jsonb;
