CREATE TABLE IF NOT EXISTS "runner_tokens" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL UNIQUE,
  "token_hash" text NOT NULL UNIQUE,
  "token_prefix" text NOT NULL,
  "last_used_at" timestamp with time zone,
  "last_runner_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "idx_runner_tokens_token_hash" ON "runner_tokens" ("token_hash");
