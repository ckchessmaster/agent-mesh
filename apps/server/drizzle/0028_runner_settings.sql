CREATE TABLE IF NOT EXISTS "runner_settings" (
  "runner_id" text PRIMARY KEY NOT NULL,
  "max_concurrent_turns" integer,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
