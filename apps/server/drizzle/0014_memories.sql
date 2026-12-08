CREATE TABLE IF NOT EXISTS "memories" (
  "id" text PRIMARY KEY NOT NULL,
  "scope" text NOT NULL,
  "project_id" text REFERENCES "projects"("id") ON DELETE CASCADE,
  "title" text NOT NULL,
  "content" text NOT NULL,
  "category" text NOT NULL DEFAULT 'other',
  "tags" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "pinned" boolean NOT NULL DEFAULT false,
  "source" text NOT NULL DEFAULT 'user',
  "source_session_id" text REFERENCES "sessions"("id") ON DELETE SET NULL,
  "search_vector" tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce("title", '')), 'A') ||
    setweight(to_tsvector('english', coalesce("content", '')), 'B')
  ) STORED,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "last_accessed_at" timestamp with time zone,
  CONSTRAINT "memories_scope_project_check" CHECK (
    ("scope" = 'global' AND "project_id" IS NULL) OR
    ("scope" = 'project' AND "project_id" IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS "idx_memories_scope_project_pinned"
  ON "memories" ("scope", "project_id", "pinned" DESC, "updated_at" DESC);
CREATE INDEX IF NOT EXISTS "idx_memories_search_vector" ON "memories" USING gin ("search_vector");
CREATE INDEX IF NOT EXISTS "idx_memories_tags" ON "memories" USING gin ("tags");
CREATE INDEX IF NOT EXISTS "idx_memories_source_session_id" ON "memories" ("source_session_id");

ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "memory_enabled" boolean NOT NULL DEFAULT true;