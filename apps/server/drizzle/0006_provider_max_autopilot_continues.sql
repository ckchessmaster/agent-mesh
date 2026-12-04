ALTER TABLE "provider_accounts"
  ADD COLUMN IF NOT EXISTS "max_autopilot_continues" integer;
