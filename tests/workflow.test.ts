import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InsurerClient } from '../src/integrations/insurer';
import { createMockInsurer, type MockInsurerOptions } from '../src/integrations/mockInsurer';
import { OfflineLLM } from '../src/llm/offline';
import { reply, ScriptedLLM } from '../src/llm/scripted';
import { intakeClaim } from '../src/workflows/claimIntake';
import { claimJobHandlers } from '../src/workflows/claimJobs';
import { processNextJob } from '../src/workflows/queue';
import { closePool, daysAgo, employee, freshDatabase, testPool } from './helpers';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const completeText = () =>
  `Requesting reimbursement for my stay at Lakeview Hospital, admitted on ${daysAgo(4)}. Total paid Rs 36,500. ` +
  'Attached: discharge summary, final bill, payment receipt, prescription, lab report and a cancelled cheque.';
const partialText = () => `Please reimburse Rs 12,000 for Green Park Hospital, admission ${daysAgo(2)}. I have the discharge summary and the final bill.`;

let server: http.Server | undefined;
let mock: ReturnType<typeof createMockInsurer>;

async function startInsurer(options: Partial<MockInsurerOptions> = {}): Promise<InsurerClient> {
  mock = createMockInsurer({ apiKey: 'test-insurer-key', ...options });
  server = http.createServer(mock.app);
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return new InsurerClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'test-insurer-key', timeoutMs: 2000 });
}

async function events(claimId: string): Promise<string[]> {
  const { rows } = await testPool().query('SELECT event FROM claim_events WHERE claim_id = $1 ORDER BY id', [claimId]);
  return rows.map((r) => r.event);
}

describe('claim intake workflow', () => {
  beforeEach(async () => {
    await freshDatabase();
  });
  afterEach(async () => {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  });
  afterAll(closePool);

  it('stores a complete reimbursement claim, queues it and submits it to the insurer', async () => {
    const pool = testPool();
    const insurer = await startInsurer();

    const outcome = await intakeClaim({ pool, llm: new OfflineLLM() }, await employee('EMP-1001'), completeText(), 'key-1');

    expect(outcome.kind).toBe('created');
    if (outcome.kind === 'rejected') return;
    const claim = outcome.claim;
    expect(claim).toMatchObject({
      claim_type: 'REIMBURSEMENT',
      hospital: 'Lakeview Hospital',
      amount: 36500,
      status: 'SUBMITTED',
      missing_documents: [],
      flags: [],
    });
    expect(claim.id).toMatch(/^CLM-25\d{3}$/);
    expect((await pool.query('SELECT kind, status FROM jobs')).rows).toEqual([{ kind: 'submit_to_insurer', status: 'QUEUED' }]);

    const result = await processNextJob(pool, claimJobHandlers(pool, insurer));

    expect(result).toMatchObject({ kind: 'submit_to_insurer', status: 'DONE' });
    const after = await pool.query('SELECT status, insurer_ref FROM claims WHERE id = $1', [claim.id]);
    expect(after.rows[0]).toEqual({ status: 'UNDER_REVIEW', insurer_ref: 'INS-000001' });
    expect(mock.stats().received[0].idempotencyKey).toBe(claim.id);
    expect(await events(claim.id)).toEqual(['INTAKE_RECEIVED', 'SUBMITTED_TO_INSURER']);
    expect(await processNextJob(pool, claimJobHandlers(pool, insurer))).toBeNull();
  });

  it('holds a claim with missing documents and lists what is needed', async () => {
    const pool = testPool();
    const outcome = await intakeClaim({ pool, llm: new OfflineLLM() }, await employee('EMP-1001'), partialText(), 'key-2');

    expect(outcome).toMatchObject({
      kind: 'created',
      claim: {
        status: 'DOCUMENTS_PENDING',
        missing_documents: ['payment receipts', 'prescriptions', 'investigation reports', 'cancelled cheque or bank details'],
      },
    });
    expect((await pool.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n).toBe(0);
  });

  it('returns the original claim when a request is repeated with the same Idempotency-Key', async () => {
    const pool = testPool();
    const asha = await employee('EMP-1001');
    const first = await intakeClaim({ pool, llm: new OfflineLLM() }, asha, completeText(), 'same-key');
    const second = await intakeClaim({ pool, llm: new OfflineLLM() }, asha, completeText(), 'same-key');

    expect(first.kind).toBe('created');
    expect(second.kind).toBe('replayed');
    if (first.kind === 'rejected' || second.kind === 'rejected') return;
    expect(second.claim.id).toBe(first.claim.id);
    expect((await pool.query("SELECT count(*)::int AS n FROM claims WHERE id LIKE 'CLM-25%'")).rows[0].n).toBe(1);
    expect((await pool.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n).toBe(1);
  });

  it('retries insurer outages with backoff and submits the claim exactly once', async () => {
    const pool = testPool();
    const insurer = await startInsurer({ failFirst: 2 });
    await intakeClaim({ pool, llm: new OfflineLLM() }, await employee('EMP-1001'), completeText(), 'key-3');
    const handlers = claimJobHandlers(pool, insurer);

    const statuses: string[] = [];
    for (let i = 0; i < 3; i++) {
      statuses.push((await processNextJob(pool, handlers, { baseBackoffMs: 1 }))?.status ?? 'none');
      await sleep(20);
    }

    expect(statuses).toEqual(['RETRY', 'RETRY', 'DONE']);
    expect((await pool.query('SELECT attempts, status FROM jobs')).rows[0]).toEqual({ attempts: 3, status: 'DONE' });
    expect(mock.stats()).toMatchObject({ calls: 3, uniqueClaims: 1 });
    expect(new Set(mock.stats().received.map((r) => r.idempotencyKey)).size).toBe(1);
  });

  it('fails fast when the insurer rejects the claim and records why', async () => {
    const pool = testPool();
    const insurer = await startInsurer({ rejectAll: true });
    const outcome = await intakeClaim({ pool, llm: new OfflineLLM() }, await employee('EMP-1001'), completeText(), 'key-4');
    if (outcome.kind === 'rejected') throw new Error('intake failed');

    const result = await processNextJob(pool, claimJobHandlers(pool, insurer), { baseBackoffMs: 1 });

    expect(result).toMatchObject({ status: 'FAILED' });
    expect((await pool.query('SELECT attempts, status FROM jobs')).rows[0]).toEqual({ attempts: 1, status: 'FAILED' });
    expect(await events(outcome.claim.id)).toEqual(['INTAKE_RECEIVED', 'INSURER_SUBMISSION_FAILED']);
  });

  it('gives up after the maximum number of attempts', async () => {
    const pool = testPool();
    const insurer = await startInsurer({ failFirst: 100 });
    await intakeClaim({ pool, llm: new OfflineLLM() }, await employee('EMP-1001'), completeText(), 'key-5');
    const handlers = claimJobHandlers(pool, insurer);

    let last = '';
    for (let i = 0; i < 5; i++) {
      last = (await processNextJob(pool, handlers, { baseBackoffMs: 1 }))?.status ?? 'none';
      await sleep(25);
    }
    expect(last).toBe('FAILED');
    expect((await pool.query('SELECT attempts, status FROM jobs')).rows[0]).toEqual({ attempts: 5, status: 'FAILED' });
  });

  it('rejects model output that is not a valid claim, with field-level issues', async () => {
    const llm = new ScriptedLLM([
      reply('{"claim_type":"REIMBURSEMENT","hospital":null,"admission_date":"2026-02-30","amount":"12,000","documents":null}'),
    ]);
    const outcome = await intakeClaim({ pool: testPool(), llm }, await employee('EMP-1001'), 'Please process my claim for the hospital stay last month.', 'key-6');

    expect(outcome.kind).toBe('rejected');
    if (outcome.kind !== 'rejected') return;
    expect(outcome.issues.some((i) => i.startsWith('hospital:'))).toBe(true);
    expect(outcome.issues).toContain('admission_date: not a real date');
    expect(outcome.issues.some((i) => i.startsWith('amount'))).toBe(false);
  });

  it('accepts fenced JSON from a model and flags amounts above the remaining sum insured', async () => {
    const llm = new ScriptedLLM([
      reply(
        '```json\n' +
          JSON.stringify({ claim_type: 'cashless', hospital: 'City Care Hospital', admission_date: daysAgo(1), amount: 400000, documents: [] }) +
          '\n```',
      ),
    ]);
    const outcome = await intakeClaim({ pool: testPool(), llm }, await employee('EMP-1002'), 'Cashless admission at City Care Hospital, estimate 4 lakh.', 'key-7');

    expect(outcome).toMatchObject({
      kind: 'created',
      claim: { claim_type: 'CASHLESS', status: 'SUBMITTED', flags: ['EXCEEDS_REMAINING_SUM_INSURED'] },
    });
    expect(llm.requests[0].json).toBe(true);
  });
});
