ALTER TABLE "cli_companions"
  ADD COLUMN IF NOT EXISTS "models_command" text,
  ADD COLUMN IF NOT EXISTS "health_check_command" text;
