ALTER TABLE "provider_accounts" ADD COLUMN IF NOT EXISTS "context_window_tokens" integer;
ALTER TABLE "usage_ledger" ADD COLUMN IF NOT EXISTS "cache_read_tokens" integer NOT NULL DEFAULT 0;
ALTER TABLE "usage_ledger" ADD COLUMN IF NOT EXISTS "cache_write_tokens" integer NOT NULL DEFAULT 0;
ALTER TABLE "usage_ledger" ADD COLUMN IF NOT EXISTS "context_tokens" integer;
ALTER TABLE "usage_ledger" ADD COLUMN IF NOT EXISTS "context_window_tokens" integer;