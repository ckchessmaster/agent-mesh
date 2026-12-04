ALTER TABLE "provider_accounts"
  ADD COLUMN IF NOT EXISTS "command_prefix" jsonb NOT NULL DEFAULT '[]'::jsonb;
