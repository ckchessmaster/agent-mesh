ALTER TABLE "provider_accounts" ADD COLUMN IF NOT EXISTS "http_timeout_ms" integer;
ALTER TABLE "provider_accounts" ADD COLUMN IF NOT EXISTS "fallback_provider_id" text REFERENCES "provider_accounts"("id") ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS "idx_provider_accounts_fallback_provider_id" ON "provider_accounts" ("fallback_provider_id");
