-- First-class Strata: provider accounts can target a specific runner + Strata
-- instance, and runner tokens can force Strata-only (inference host) mode.
ALTER TABLE "provider_accounts" ADD COLUMN IF NOT EXISTS "strata_runner_id" text;
ALTER TABLE "provider_accounts" ADD COLUMN IF NOT EXISTS "strata_instance_id" text;

ALTER TABLE "runner_tokens" ADD COLUMN IF NOT EXISTS "agent_execution" boolean;
