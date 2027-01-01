import { loadConfig } from '../src/config';
import { createPool, resetDatabase } from '../src/db';
import { createEmbedder } from '../src/rag/embeddings';
import { seedDatabase } from '../src/seed';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
await resetDatabase(pool, config.embeddings.dim);
const counts = await seedDatabase(pool, createEmbedder(config.embeddings));
console.log(
  `Database ready: ${counts.policies} policy, ${counts.employees} employees, ${counts.claims} claims, ${counts.passages} policy passages indexed`,
);
await pool.end();
