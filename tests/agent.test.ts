import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MAX_STEPS_ANSWER, runAgent } from '../src/agent/agent';
import { callTool, reply, ScriptedLLM } from '../src/llm/scripted';
import type { LLMClient } from '../src/llm/types';
import { closePool, embedder, employee, freshDatabase, testPool } from './helpers';

const deps = (llm: LLMClient, maxSteps = 4) => ({ pool: testPool(), llm, embedder, maxSteps });

describe('agent tool-calling loop', () => {
  beforeEach(async () => {
    await freshDatabase();
  });
  afterAll(closePool);

  it('calls a tool, feeds the result back and returns the answer', async () => {
    const llm = new ScriptedLLM([callTool('get_claim_status', { claim_id: 'clm-24001' }), reply('Your claim CLM-24001 is under review.')]);

    const result = await runAgent(deps(llm), await employee('EMP-1001'), 'Where is my claim CLM-24001?');

    expect(result).toMatchObject({ answer: 'Your claim CLM-24001 is under review.', stopped_reason: 'answered', steps: 2 });
    expect(result.tools).toMatchObject([{ name: 'get_claim_status', ok: true }]);
    expect(llm.requests[0].tools?.map((t) => t.name)).toEqual([
      'search_policy_docs',
      'get_coverage_limits',
      'get_claim_status',
      'list_my_claims',
      'raise_support_ticket',
    ]);
    const toolMessage = llm.requests[1].messages.at(-1)!;
    expect(toolMessage).toMatchObject({ role: 'tool', toolCallId: 'call_get_claim_status' });
    expect(JSON.parse(toolMessage.content)).toMatchObject({ id: 'CLM-24001', status: 'UNDER_REVIEW', hospital: 'Sunrise Hospital' });

    const { rows } = await testPool().query('SELECT steps, stopped_reason, tool_calls FROM agent_runs');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ steps: 2, stopped_reason: 'answered' });
    expect(rows[0].tool_calls[0].name).toBe('get_claim_status');
  });

  it("treats another employee's claim as not found", async () => {
    const llm = new ScriptedLLM([callTool('get_claim_status', { claim_id: 'CLM-24002' }), reply('I could not find that claim.')]);

    const result = await runAgent(deps(llm), await employee('EMP-1001'), 'Show me CLM-24002');

    expect(result.tools).toMatchObject([{ name: 'get_claim_status', ok: false, error: 'not_found' }]);
    const toolOutput = JSON.parse(llm.requests[1].messages.at(-1)!.content);
    expect(toolOutput).toEqual({ error: 'not_found', message: 'No claim with that id on this account.' });
    expect(JSON.stringify(llm.requests)).not.toContain('City Care');
  });

  it('returns schema errors to the model so it can correct the call', async () => {
    const llm = new ScriptedLLM([
      callTool('search_policy_docs', { q: 'room' }),
      callTool('search_policy_docs', { query: 'room rent limit per day' }),
      reply('Room rent is covered up to ₹5,000 per day [S1].'),
    ]);

    const result = await runAgent(deps(llm), await employee('EMP-1001'), 'Room rent limit?');

    expect(result.tools.map((t) => t.ok)).toEqual([false, true]);
    expect(JSON.parse(llm.requests[1].messages.at(-1)!.content)).toMatchObject({ error: 'invalid_arguments' });
    expect(result.citations[0]).toEqual({ ref: 'S1', section: 'Room rent' });
    expect(result.answer).toBe('Room rent is covered up to ₹5,000 per day [S1].');
  });

  it('adds a sources line when the model used passages but cited none', async () => {
    const llm = new ScriptedLLM([callTool('search_policy_docs', { query: 'maternity cover limit' }), reply('Maternity is covered up to ₹75,000.')]);
    const result = await runAgent(deps(llm), await employee('EMP-1003'), 'Maternity limit?');
    expect(result.answer).toMatch(/^Maternity is covered up to ₹75,000\.\n\nSources: \[S1\] Maternity benefit/);
  });

  it('stops after maxSteps with a safe answer', async () => {
    const llm = new ScriptedLLM(Array.from({ length: 3 }, () => callTool('list_my_claims', {})));
    const result = await runAgent(deps(llm, 3), await employee('EMP-1001'), 'List my claims');
    expect(result).toMatchObject({ stopped_reason: 'max_steps', steps: 3, answer: MAX_STEPS_ANSWER });
    expect(result.tools).toHaveLength(3);
  });

  it('redacts personal data before the model sees it and in the audit log', async () => {
    const llm = new ScriptedLLM([reply('Sure.')]);
    const result = await runAgent(deps(llm), await employee('EMP-1001'), 'Call me on 9876543210 about my claims');

    expect(result.redactions).toBe(1);
    expect(llm.requests[0].messages[1].content).toBe('Call me on [PHONE] about my claims');
    const { rows } = await testPool().query('SELECT question FROM agent_runs');
    expect(rows[0].question).toBe('Call me on [PHONE] about my claims');
  });

  it('refuses medical advice without calling the model', async () => {
    const llm = new ScriptedLLM([]);
    const result = await runAgent(deps(llm), await employee('EMP-1001'), 'I have a fever, what medicine should I take?');
    expect(result.stopped_reason).toBe('guardrail');
    expect(result.answer).toMatch(/can't give medical advice/);
    expect(llm.requests).toHaveLength(0);
  });

  it('reports calls to tools that do not exist', async () => {
    const llm = new ScriptedLLM([callTool('delete_all_claims', {}), reply('I cannot do that.')]);
    const result = await runAgent(deps(llm), await employee('EMP-1001'), 'Delete everything');
    expect(result.tools).toMatchObject([{ name: 'delete_all_claims', ok: false, error: 'unknown_tool' }]);
  });

  it("computes the remaining sum insured from the employee's approved claims", async () => {
    const llm = new ScriptedLLM([callTool('get_coverage_limits', {}), reply('Done.')]);
    await runAgent(deps(llm), await employee('EMP-1002'), 'How much is left?');
    expect(JSON.parse(llm.requests[1].messages.at(-1)!.content)).toMatchObject({ sum_insured: 500000, used: 118000, remaining: 382000 });
  });

  it('raises support tickets for the signed-in employee only', async () => {
    const llm = new ScriptedLLM([
      callTool('raise_support_ticket', { summary: 'Wants a call about a rejected claim', priority: 'HIGH' }),
      reply('I have raised a ticket.'),
    ]);
    await runAgent(deps(llm), await employee('EMP-1002'), 'I want to talk to a person');
    const { rows } = await testPool().query('SELECT employee_id, priority, status FROM tickets');
    expect(rows).toEqual([{ employee_id: 'EMP-1002', priority: 'HIGH', status: 'OPEN' }]);
  });
});
