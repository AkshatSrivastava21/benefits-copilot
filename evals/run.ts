import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runAgent } from '../src/agent/agent';
import { loadConfig } from '../src/config';
import { getEmployee } from '../src/data';
import { createPool, ROOT_DIR } from '../src/db';
import { runEvals, type EvalCase } from '../src/evals';
import { createLLM } from '../src/llm';
import { createEmbedder } from '../src/rag/embeddings';

// Runs every case in evals/cases.json through the agent with the configured LLM_PROVIDER and
// scores tool choice, answer content and citations. Exits non-zero below EVAL_MIN_PASS_RATE.
const config = loadConfig();
const pool = createPool(config.databaseUrl);
const llm = createLLM(config.llm);
const embedder = createEmbedder(config.embeddings);
const cases = JSON.parse(await readFile(path.join(ROOT_DIR, 'evals', 'cases.json'), 'utf8')) as EvalCase[];

const report = await runEvals(cases, async (testCase) => {
  const employee = await getEmployee(pool, testCase.employee_id);
  if (!employee) throw new Error(`unknown employee ${testCase.employee_id}`);
  return runAgent({ pool, llm, embedder, maxSteps: config.agentMaxSteps }, employee, testCase.question);
});

console.log(`\nEvals with ${llm.name} (${config.llm.model || 'no model'}): ${Math.round(report.passRate * 100)}% passed\n`);
for (const r of report.results) {
  const detail = r.failures.length ? `  <- ${r.failures.join('; ')}` : '';
  console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.id.padEnd(26)} tools=[${r.tools.join(', ')}]${detail}`);
}
await pool.end();

const minimum = Number(process.env.EVAL_MIN_PASS_RATE || 0.8);
if (report.passRate < minimum) process.exitCode = 1;
