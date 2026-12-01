import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import type { PoolConfig } from 'pg';
import { schema } from './schema.js';

export type Database = NodePgDatabase<typeof schema>;

export interface DbConnection {
  pool: Pool;
  db: Database;
}

export function createDbPool(databaseUrl: string, extraConfig: PoolConfig = {}): Pool {
  return new Pool({
    connectionString: databaseUrl,
    max: 15,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...extraConfig,
  });
}

export function createDbFromPool(pool: Pool): Database {
  return drizzle(pool, { schema });
}

export function createDb(databaseUrl: string, extraConfig: PoolConfig = {}): DbConnection {
  const pool = createDbPool(databaseUrl, extraConfig);
  const db = createDbFromPool(pool);
  return { pool, db };
}

export async function checkDbHealth(pool: Pool): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export { schema };
export * from './schema.js';
