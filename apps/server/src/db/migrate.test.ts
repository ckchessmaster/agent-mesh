import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool, PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { runMigrations } from './migrate.js';

function createFakePgPool() {
  const executedSql: string[] = [];
  const appliedRows = new Map<string, string>();
  let released = false;

  const client = {
    async query(sql: string, params?: unknown[]) {
      executedSql.push(sql.trim());

      if (sql.includes('SELECT filename, checksum FROM _agentmesh_migrations')) {
        return {
          rows: Array.from(appliedRows.entries()).map(([filename, checksum]) => ({
            filename,
            checksum,
          })),
        };
      }

      if (sql.includes('INSERT INTO _agentmesh_migrations')) {
        const [filename, checksum] = params as [string, string];
        appliedRows.set(filename, checksum);
        return { rows: [] };
      }

      return { rows: [] };
    },
    release() {
      released = true;
    },
  } as unknown as PoolClient;

  const pool = {
    async connect() {
      released = false;
      return client;
    },
  } as unknown as Pool;

  return {
    pool,
    executedSql,
    appliedRows,
    isReleased: () => released,
  };
}

describe('Postgres SQL migration runner', () => {
  it('applies drizzle SQL migrations once and skips them idempotently on subsequent startups', async () => {
    const fake = createFakePgPool();

    const first = await runMigrations(fake.pool);
    expect(first.applied).toEqual([
      '0000_init.sql',
      '0001_global_github_pats.sql',
      '0002_projects.sql',
      '0003_message_activity.sql',
      '0004_provider_command_prefix.sql',
      '0005_cli_companions.sql',
      '0006_provider_max_autopilot_continues.sql',
      '0007_companion_models_and_health_commands.sql',
      '0008_provider_kind.sql',
      '0009_local_runners.sql',
      '0010_runner_tokens.sql',
      '0011_computer_use_and_runner_labels.sql',
      '0012_custom_skills.sql',
      '0013_session_labels_and_runner_priority.sql',
      '0014_memories.sql',
      '0015_provider_max_concurrent_turns.sql',
      '0016_context_usage.sql',
      '0017_provider_timeout_and_fallback.sql',
      '0018_context_breakdown.sql',
      '0019_custom_skill_trigger_mode.sql',
      '0020_strata_first_class.sql',
      '0021_benchmarks.sql',
      '0022_benchmark_visual_artifacts.sql',
      '0023_ship_pipeline_details.sql',
      '0024_cli_auth_vault.sql',
      '0025_runner_gpu_inference.sql',
      '0026_thinking_level_and_pr_review.sql',
      '0027_companion_windows_and_labels.sql',
      '0028_runner_settings.sql',
      '0029_npx_skill_packages.sql',
      '0030_api_keys.sql',
      '0031_security_audits.sql',
      '0032_mcp_servers.sql',
      '0033_security_finding_resolution.sql',
      '0034_mcp_keys.sql',
      '0035_mcp_oauth_clients.sql',
      '0036_delegated_mcp.sql',
      '0037_system_settings.sql',
      '0038_unfreeze_default_ship_retry_limits.sql',
      '0039_dashboard_analytics.sql',
      '0040_runner_targeting.sql',
      '0041_mcp_approval_gates.sql',
      '0042_ephemeral_test_dbs.sql',
    ]);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "cost_tier"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "last_activity_at"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "session_phase_events"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "mcp_oauth_clients"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "mcp_keys"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "resolved_at"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "resolved_reason"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "skill_packages"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "companion_files"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "install_command_windows"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "required_runner_labels"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "gpu_inference"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "system_settings"'))).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes(`SET "ship_policy" = "ship_policy" - 'maxCiFixAttempts'`)),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes(`SET "ship_policy" = "ship_policy" - 'maxReviewFixAttempts'`)),
    ).toBe(true);
    expect(fake.isReleased()).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('pg_advisory_lock'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS repos'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS github_pats'))).toBe(
      true,
    );
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS projects'))).toBe(
      true,
    );
    expect(
      fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS push_subscriptions')),
    ).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS activity'))).toBe(
      true,
    );
    expect(
      fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "command_prefix"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "cli_companions"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "max_autopilot_continues"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "models_command"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "health_check_command"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "kind"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "required_labels"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "use_worktrees"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "runner_tokens"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "computer_use"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "labels"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "custom_skills"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "required_labels" jsonb`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "runner_tokens" ADD COLUMN IF NOT EXISTS "priority" integer`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "runner_tokens" ADD COLUMN IF NOT EXISTS "dedicated" boolean`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "memories"')),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "memory_enabled" boolean`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "provider_accounts" ADD COLUMN IF NOT EXISTS "max_concurrent_turns"`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "provider_accounts" ADD COLUMN IF NOT EXISTS "context_window_tokens"`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "usage_ledger" ADD COLUMN IF NOT EXISTS "cache_read_tokens"`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "usage_ledger" ADD COLUMN IF NOT EXISTS "cache_write_tokens"`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "usage_ledger" ADD COLUMN IF NOT EXISTS "context_tokens"`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "usage_ledger" ADD COLUMN IF NOT EXISTS "context_window_tokens"`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "provider_accounts" ADD COLUMN IF NOT EXISTS "http_timeout_ms"`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "provider_accounts" ADD COLUMN IF NOT EXISTS "fallback_provider_id"`),
      ),
    ).toBe(true);

    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "benchmark_cells" ADD COLUMN IF NOT EXISTS "artifact_json"`),
      ),
    ).toBe(true);
    expect(
      fake.executedSql.some((q) =>
        q.includes(`ALTER TABLE "ship_runs" ADD COLUMN IF NOT EXISTS "pipeline_details"`),
      ),
    ).toBe(true);

    const second = await runMigrations(fake.pool);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([
      '0000_init.sql',
      '0001_global_github_pats.sql',
      '0002_projects.sql',
      '0003_message_activity.sql',
      '0004_provider_command_prefix.sql',
      '0005_cli_companions.sql',
      '0006_provider_max_autopilot_continues.sql',
      '0007_companion_models_and_health_commands.sql',
      '0008_provider_kind.sql',
      '0009_local_runners.sql',
      '0010_runner_tokens.sql',
      '0011_computer_use_and_runner_labels.sql',
      '0012_custom_skills.sql',
      '0013_session_labels_and_runner_priority.sql',
      '0014_memories.sql',
      '0015_provider_max_concurrent_turns.sql',
      '0016_context_usage.sql',
      '0017_provider_timeout_and_fallback.sql',
      '0018_context_breakdown.sql',
      '0019_custom_skill_trigger_mode.sql',
      '0020_strata_first_class.sql',
      '0021_benchmarks.sql',
      '0022_benchmark_visual_artifacts.sql',
      '0023_ship_pipeline_details.sql',
      '0024_cli_auth_vault.sql',
      '0025_runner_gpu_inference.sql',
      '0026_thinking_level_and_pr_review.sql',
      '0027_companion_windows_and_labels.sql',
      '0028_runner_settings.sql',
      '0029_npx_skill_packages.sql',
      '0030_api_keys.sql',
      '0031_security_audits.sql',
      '0032_mcp_servers.sql',
      '0033_security_finding_resolution.sql',
      '0034_mcp_keys.sql',
      '0035_mcp_oauth_clients.sql',
      '0036_delegated_mcp.sql',
      '0037_system_settings.sql',
      '0038_unfreeze_default_ship_retry_limits.sql',
      '0039_dashboard_analytics.sql',
      '0040_runner_targeting.sql',
      '0041_mcp_approval_gates.sql',
      '0042_ephemeral_test_dbs.sql',
    ]);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "cost_tier"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "last_activity_at"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "session_phase_events"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "mcp_oauth_clients"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "mcp_keys"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "resolved_at"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "resolved_reason"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "skill_packages"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "companion_files"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "install_command_windows"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "required_runner_labels"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('ADD COLUMN IF NOT EXISTS "gpu_inference"'))).toBe(true);
    expect(fake.executedSql.some((q) => q.includes('CREATE TABLE IF NOT EXISTS "system_settings"'))).toBe(true);
    expect(fake.isReleased()).toBe(true);
  });

  it('contains all 9 required tables in drizzle/0000_init.sql, global PAT DDL in 0001, projects DDL in 0002, and activity DDL in 0003', async () => {
    const sqlPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../drizzle/0000_init.sql');
    const ddl = await readFile(sqlPath, 'utf8');

    const expectedTables = [
      'repos',
      'provider_accounts',
      'routing_policies',
      'sessions',
      'messages',
      'session_artifacts',
      'usage_ledger',
      'ship_runs',
      'push_subscriptions',
    ];

    for (const table of expectedTables) {
      expect(ddl).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(ddl).toContain('uq_session_artifacts_session_id_name');

    const patMigrationPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../drizzle/0001_global_github_pats.sql',
    );
    const patDdl = await readFile(patMigrationPath, 'utf8');
    expect(patDdl).toContain('CREATE TABLE IF NOT EXISTS github_pats');
    expect(patDdl).toContain('uq_github_pats_single_default');
    expect(patDdl).toContain('github_pat_id');
    expect(patDdl).toContain('github_pat_mode');

    const projectsMigrationPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../drizzle/0002_projects.sql',
    );
    const projectsDdl = await readFile(projectsMigrationPath, 'utf8');
    for (const table of [
      'projects',
      'project_repos',
      'project_files',
      'project_artifacts',
      'project_env_vars',
    ]) {
      expect(projectsDdl).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(projectsDdl).toContain('ALTER COLUMN repo_id DROP NOT NULL');
    expect(projectsDdl).toContain('project_context_selection');
    expect(projectsDdl).toContain('projects_v2_legacy');

    const activityMigrationPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../drizzle/0003_message_activity.sql',
    );
    const activityDdl = await readFile(activityMigrationPath, 'utf8');
    expect(activityDdl).toContain('ALTER TABLE messages ADD COLUMN IF NOT EXISTS activity');
    expect(activityDdl).toContain('ALTER TABLE messages ADD COLUMN IF NOT EXISTS turn_duration_ms');

    const mcpMigrationPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../drizzle/0032_mcp_servers.sql',
    );
    const mcpDdl = await readFile(mcpMigrationPath, 'utf8');
    expect(mcpDdl).toContain('mcp_servers_v2_legacy');
    expect(mcpDdl).toContain("AND column_name = 'project_id'");
    expect(mcpDdl).toContain('ALTER INDEX pk_mcp_servers RENAME TO pk_mcp_servers_v2_legacy');
    expect(mcpDdl).toContain('ALTER INDEX mcp_servers_pkey RENAME TO mcp_servers_v2_legacy_pkey');
    expect(mcpDdl.indexOf('mcp_servers_v2_legacy')).toBeLessThan(
      mcpDdl.indexOf('CREATE TABLE IF NOT EXISTS "mcp_servers"'),
    );

    const systemSettingsMigrationPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../drizzle/0037_system_settings.sql',
    );
    const systemSettingsDdl = await readFile(systemSettingsMigrationPath, 'utf8');
    expect(systemSettingsDdl).toContain('CREATE TABLE IF NOT EXISTS "system_settings"');
    expect(systemSettingsDdl).toContain('"overrides" jsonb NOT NULL DEFAULT');
    expect(systemSettingsDdl).toContain('"updated_by" text');

    const unfreezeMigrationPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '../../drizzle/0038_unfreeze_default_ship_retry_limits.sql',
    );
    const unfreezeDdl = await readFile(unfreezeMigrationPath, 'utf8');
    expect(unfreezeDdl).toContain(`UPDATE "sessions"`);
    expect(unfreezeDdl).toContain(`SET "ship_policy" = "ship_policy" - 'maxCiFixAttempts'`);
    expect(unfreezeDdl).toContain(`SET "ship_policy" = "ship_policy" - 'maxReviewFixAttempts'`);
    expect(unfreezeDdl).toContain(`jsonb_typeof("ship_policy") = 'object'`);
    expect(unfreezeDdl).toContain(`"ship_policy"->'maxCiFixAttempts' = '3'::jsonb`);
    expect(unfreezeDdl).toContain(`"ship_policy"->'maxReviewFixAttempts' = '2'::jsonb`);
  });
});
