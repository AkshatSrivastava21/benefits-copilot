import type { AgentResult } from './agent/agent';

export interface EvalCase {
  id: string;
  employee_id: string;
  question: string;
  /** Tools the agent must call. */
  expect_tools?: string[];
  /** Tools the agent must not call. */
  forbid_tools?: string[];
  expect_no_tools?: boolean;
  /** Each entry must appear in the answer; an array entry lists acceptable alternatives. */
  expect_in_answer?: Array<string | string[]>;
  forbid_in_answer?: string[];
  expect_citation?: boolean;
}

export interface CaseResult {
  id: string;
  pass: boolean;
  failures: string[];
  tools: string[];
  answer: string;
}

export interface EvalReport {
  passRate: number;
  results: CaseResult[];
}

const normalise = (text: string) => text.toLowerCase().replaceAll('_', ' ');

/** Rule-based scoring of one agent run: tool choice, required and forbidden content, citations. */
export function scoreCase(testCase: EvalCase, result: Pick<AgentResult, 'answer' | 'tools'>): CaseResult {
  const called = result.tools.map((t) => t.name);
  const answer = normalise(result.answer);
  const failures: string[] = [];

  for (const tool of testCase.expect_tools ?? []) if (!called.includes(tool)) failures.push(`expected tool ${tool}`);
  for (const tool of testCase.forbid_tools ?? []) if (called.includes(tool)) failures.push(`called forbidden tool ${tool}`);
  if (testCase.expect_no_tools && called.length) failures.push(`expected no tools, got ${called.join(', ')}`);
  for (const expected of testCase.expect_in_answer ?? []) {
    const options = Array.isArray(expected) ? expected : [expected];
    if (!options.some((option) => answer.includes(normalise(option)))) failures.push(`answer is missing "${options.join('" or "')}"`);
  }
  for (const text of testCase.forbid_in_answer ?? []) if (answer.includes(normalise(text))) failures.push(`answer contains "${text}"`);
  if (testCase.expect_citation && !/\[s\d+\]/.test(answer)) failures.push('answer cites no [S#] passage');

  return { id: testCase.id, pass: failures.length === 0, failures, tools: called, answer: result.answer };
}

export async function runEvals(cases: EvalCase[], runCase: (testCase: EvalCase) => Promise<AgentResult>): Promise<EvalReport> {
  const results: CaseResult[] = [];
  for (const testCase of cases) {
    try {
      results.push(scoreCase(testCase, await runCase(testCase)));
    } catch (error) {
      results.push({ id: testCase.id, pass: false, failures: [`run failed: ${(error as Error).message}`], tools: [], answer: '' });
    }
  }
  const passed = results.filter((r) => r.pass).length;
  return { passRate: results.length ? passed / results.length : 0, results };
}
