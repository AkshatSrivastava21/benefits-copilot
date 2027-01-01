import { loadConfig } from '../config';
import { createPool } from '../db';
import { InsurerClient } from '../integrations/insurer';
import { claimJobHandlers } from './claimJobs';
import { processNextJob } from './queue';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
const handlers = claimJobHandlers(pool, new InsurerClient(config.insurer));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let running = true;
const stop = () => {
  running = false;
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

console.log('Worker polling the jobs table');
while (running) {
  try {
    const result = await processNextJob(pool, handlers);
    if (result) console.log(`job ${result.id} ${result.kind}: ${result.status}${result.error ? ` (${result.error})` : ''}`);
    else await sleep(1000);
  } catch (error) {
    console.error('worker error', error);
    await sleep(2000);
  }
}
await pool.end();
