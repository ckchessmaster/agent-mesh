ALTER TABLE "custom_skills" ADD COLUMN IF NOT EXISTS "trigger_mode" text NOT NULL DEFAULT 'manual';
UPDATE "custom_skills" SET "trigger_mode" = 'always' WHERE "auto_inject" = true;
