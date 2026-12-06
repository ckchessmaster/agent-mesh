ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "computer_use" boolean NOT NULL DEFAULT false;
ALTER TABLE "runner_tokens" ADD COLUMN IF NOT EXISTS "labels" jsonb;
