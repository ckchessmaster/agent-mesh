CREATE TABLE IF NOT EXISTS "custom_skills" (
  "id" text PRIMARY KEY NOT NULL,
  "project_id" text REFERENCES "projects"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "description" text NOT NULL DEFAULT '',
  "slash_command" text,
  "mode_hint" text NOT NULL DEFAULT 'inherit',
  "auto_inject" boolean NOT NULL DEFAULT false,
  "enabled" boolean NOT NULL DEFAULT true,
  "content" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS "idx_custom_skills_project_id" ON "custom_skills" ("project_id");
CREATE INDEX IF NOT EXISTS "idx_custom_skills_enabled" ON "custom_skills" ("enabled");
CREATE UNIQUE INDEX IF NOT EXISTS "uq_custom_skills_scope_name"
  ON "custom_skills" (COALESCE("project_id", ''), lower("name"));
CREATE UNIQUE INDEX IF NOT EXISTS "uq_custom_skills_scope_slash"
  ON "custom_skills" (COALESCE("project_id", ''), lower("slash_command"))
  WHERE "slash_command" IS NOT NULL;
