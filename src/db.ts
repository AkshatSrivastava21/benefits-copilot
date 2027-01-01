import pg from 'pg';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep DATE columns as 'YYYY-MM-DD' strings (no timezone shifts) and BIGINT ids as numbers.
pg.types.setTypeParser(1082, (value: string) => value);
pg.types.setTypeParser(20, (value: string) => Number.parseInt(value, 10));

export type Pool = pg.Pool;
export type PoolClient = pg.PoolClient;
/** Anything that can run a query: the pool or a client inside a transaction. */
export type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, max: 10 });
}

export async function withTransaction<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const TABLES_IN_DROP_ORDER = ['agent_runs', 'tickets', 'jobs', 'claim_events', 'claims', 'policy_chunks', 'employees', 'policies'];

/** Drops the app's tables (not the vector extension) and recreates them from db/schema.sql. */
export async function resetDatabase(pool: pg.Pool, embeddingDim: number): Promise<void> {
  for (const table of TABLES_IN_DROP_ORDER) await pool.query(`DROP TABLE IF EXISTS ${table} CASCADE`);
  await pool.query('DROP SEQUENCE IF EXISTS claim_seq');
  await applySchema(pool, embeddingDim);
}

export async function applySchema(pool: pg.Pool, embeddingDim: number): Promise<void> {
  const template = await readFile(path.join(ROOT_DIR, 'db', 'schema.sql'), 'utf8');
  await pool.query(template.replaceAll('{{EMBEDDING_DIM}}', String(embeddingDim)));
}
