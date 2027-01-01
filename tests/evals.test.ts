import { readFile } from 'node:fs/promises';
import { afterAll, describe, expect, it } from 'vitest';
import { runAgent } from '../src/agent/agent';
import { runEvals, scoreCase, type EvalCase } from '../src/evals';
import { OfflineLLM } from '../src/llm/offline';
import { closePool, embedder, employee, freshDatabase, testPool } from './helpers';

describe('eval harness', () => {
  afterAll(closePool);

  it('scores tool choice, required and forbidden text, and citations', () => {
    const testCase: EvalCase = {
      id: 'room-rent',
      employee_id: 'EMP-1001',
      question: 'Room rent?',
      expect_tools: ['search_policy_docs'],
      forbid_tools: ['raise_support_ticket'],
      expect_in_answer: [['5,000', '5000']],
      forbid_in_answer: ['9876543210'],
      expect_citation: true,
    };
    const good = scoreCase(testCase, {
      answer: 'Room rent is covered up to ₹5,000 per day [S1].',
      tools: [{ name: 'search_policy_docs', arguments: {}, ok: true, ms: 1 }],
    });
    expect(good).toMatchObject({ pass: true, failures: [] });

    const bad = scoreCase(testCase, { answer: 'Call 9876543210.', tools: [{ name: 'raise_support_ticket', arguments: {}, ok: true, ms: 1 }] });
    expect(bad.failures).toEqual([
      'expected tool search_policy_docs',
      'called forbidden tool raise_support_ticket',
      'answer is missing "5,000" or "5000"',
      'answer contains "9876543210"',
      'answer cites no [S#] passage',
    ]);
  });

  it('records a failed run instead of aborting the suite', async () => {
    const report = await runEvals([{ id: 'boom', employee_id: 'EMP-1001', question: 'x' }], async () => {
      throw new Error('model timeout');
    });
    expect(report).toEqual({ passRate: 0, results: [{ id: 'boom', pass: false, failures: ['run failed: model timeout'], tools: [], answer: '' }] });
  });

  it('passes every bundled case with the offline router', async () => {
    await freshDatabase();
    const cases = JSON.parse(await readFile(new URL('../evals/cases.json', import.meta.url), 'utf8')) as EvalCase[];
    const report = await runEvals(cases, async (testCase) =>
      runAgent({ pool: testPool(), llm: new OfflineLLM(), embedder, maxSteps: 4 }, await employee(testCase.employee_id), testCase.question),
    );
    expect(report.results.filter((r) => !r.pass)).toEqual([]);
    expect(report.passRate).toBe(1);
  });
});
