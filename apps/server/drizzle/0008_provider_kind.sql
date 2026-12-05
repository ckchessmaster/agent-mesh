ALTER TABLE "provider_accounts"
  ADD COLUMN IF NOT EXISTS "kind" text NOT NULL DEFAULT 'cli';

UPDATE "provider_accounts"
SET "kind" = 'openrouter'
WHERE "kind" = 'cli'
  AND (
    lower(coalesce("base_url", '')) LIKE '%openrouter.ai%'
    OR coalesce(("quota_config_json"->>'openRouterKeyCheck')::boolean, false) = true
  );

UPDATE "provider_accounts"
SET "kind" = 'custom'
WHERE "kind" = 'cli'
  AND "base_url" IS NOT NULL
  AND btrim("base_url") <> '';
