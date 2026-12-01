import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

export interface RunMigrationsOptions {
  /** Override path to the directory containing `*.sql` migration files. */
  migrationsDir?: string;
  /** Optional logger callback for applied migrations. */
  log?: (message: string) => void;
}

export interface RunMigrationsResult {
  applied: string[];
  skipped: string[];
}

const MIGRATION_LOCK_KEY = 'agentmesh_v3_migrations';

function resolveDefaultMigrationsDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  // Works from both src/db/migrate.ts and dist/db/migrate.js -> ../../drizzle
  return resolve(currentDir, '../../drizzle');
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Applies SQL migrations from `drizzle/*.sql` in lexicographical order.
 * Safe for concurrent K8s pod startup: acquires a Postgres advisory lock and
 * records applied filenames + checksums in `_agentmesh_migrations`.
 */
export async function runMigrations(
  pool: Pool,
  options: RunMigrationsOptions = {},
): Promise<RunMigrationsResult> {
  const migrationsDir = options.migrationsDir ?? resolveDefaultMigrationsDir();
  const log = options.log ?? (() => {});

  const entries = await readdir(migrationsDir);
  const sqlFiles = entries.filter((name) => name.endsWith('.sql')).sort();

  const client = await pool.connect();
  const applied: string[] = [];
  const skipped: string[] = [];

  try {
    await client.query(`SELECT pg_advisory_lock(hashtext($1))`, [MIGRATION_LOCK_KEY]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS _agentmesh_migrations (
        filename TEXT PRIMARY KEY,
        checksum TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);

    const existingResult = await client.query<{ filename: string; checksum: string }>(
      `SELECT filename, checksum FROM _agentmesh_migrations`,
    );
    const existingMap = new Map(existingResult.rows.map((r) => [r.filename, r.checksum]));

    for (const filename of sqlFiles) {
      const fullPath = join(migrationsDir, filename);
      const sqlContent = await readFile(fullPath, 'utf8');
      const checksum = sha256Hex(sqlContent);

      const previousChecksum = existingMap.get(filename);
      if (previousChecksum) {
        if (previousChecksum !== checksum) {
          log(
            `[db:migrate] Warning: migration ${filename} checksum changed since it was applied (skipping re-run).`,
          );
        }
        skipped.push(filename);
        continue;
      }

      await client.query('BEGIN');
      try {
        await client.query(sqlContent);
        await client.query(
          `INSERT INTO _agentmesh_migrations (filename, checksum) VALUES ($1, $2)`,
          [filename, checksum],
        );
        await client.query('COMMIT');
        applied.push(filename);
        log(`[db:migrate] Applied migration: ${filename}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(
          `Migration ${filename} failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    }

    return { applied, skipped };
  } finally {
    try {
      await client.query(`SELECT pg_advisory_unlock(hashtext($1))`, [MIGRATION_LOCK_KEY]);
    } catch {
      // Ignore unlock errors on broken connection; session close releases advisory locks
    }
    client.release();
  }
}

// Allow direct CLI execution via `npm run db:migrate -w @agentmesh/server`
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { createDbPool } = await import('./index.js');
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL environment variable is required to run migrations.');
    process.exit(1);
  }
  const pool = createDbPool(databaseUrl);
  try {
    const result = await runMigrations(pool, { log: (msg) => console.log(msg) });
    console.log(
      `[db:migrate] Done. Applied: ${result.applied.length}, Skipped: ${result.skipped.length}`,
    );
  } finally {
    await pool.end();
  }
}
