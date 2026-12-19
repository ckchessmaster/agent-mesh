CREATE TABLE IF NOT EXISTS "skill_packages" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "command" text NOT NULL,
  "project_id" text REFERENCES "projects"("id") ON DELETE CASCADE,
  "default_trigger_mode" text NOT NULL DEFAULT 'auto',
  "last_installed_at" timestamp with time zone NOT NULL DEFAULT now(),
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "idx_skill_packages_project_id" ON "skill_packages" ("project_id");

ALTER TABLE "custom_skills" ADD COLUMN IF NOT EXISTS "package_id" text REFERENCES "skill_packages"("id") ON DELETE CASCADE;
ALTER TABLE "custom_skills" ADD COLUMN IF NOT EXISTS "source_path" text;
ALTER TABLE "custom_skills" ADD COLUMN IF NOT EXISTS "companion_files" jsonb;
CREATE INDEX IF NOT EXISTS "idx_custom_skills_package_id" ON "custom_skills" ("package_id");
