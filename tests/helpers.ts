import type { Employee } from '../src/agent/types';
import { getEmployee } from '../src/data';
import { createPool, resetDatabase, type Pool } from '../src/db';
import { HashingEmbedder } from '../src/rag/embeddings';
import { seedDatabase } from '../src/seed';

export const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || 'postgres://copilot:copilot@localhost:5432/copilot_test';
export const embedder = new HashingEmbedder(384);

let pool: Pool | undefined;

export function testPool(): Pool {
  pool ??= createPool(TEST_DATABASE_URL);
  return pool;
}

/** Recreates the schema and loads the sample policy, employees and claims. */
export async function freshDatabase(): Promise<Pool> {
  const p = testPool();
  await resetDatabase(p, embedder.dim);
  await seedDatabase(p, embedder);
  return p;
}

export async function closePool(): Promise<void> {
  await pool?.end();
  pool = undefined;
}

export async function employee(id: string): Promise<Employee> {
  const found = await getEmployee(testPool(), id);
  if (!found) throw new Error(`no employee ${id}`);
  return found;
}

/** An ISO date a few days ago, so date-based flags stay stable whenever the tests run. */
export function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}
