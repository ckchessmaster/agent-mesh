ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "required_labels" jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE "runner_tokens" ADD COLUMN IF NOT EXISTS "priority" integer;
ALTER TABLE "runner_tokens" ADD COLUMN IF NOT EXISTS "dedicated" boolean;