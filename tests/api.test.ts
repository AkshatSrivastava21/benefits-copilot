import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app';
import { signWebhookBody } from '../src/integrations/insurer';
import { OfflineLLM } from '../src/llm/offline';
import { closePool, daysAgo, embedder, freshDatabase, testPool } from './helpers';

const makeApp = () =>
  createApp({
    pool: testPool(),
    llm: new OfflineLLM(),
    embedder,
    config: {
      apiKey: 'test-key',
      opsApiKey: 'ops-key',
      agentMaxSteps: 4,
      insurer: { baseUrl: 'http://127.0.0.1:9', apiKey: 'unused', webhookSecret: 'whsec' },
    },
  });

const asEmployee = (test: request.Test, id = 'EMP-1001') => test.set('x-api-key', 'test-key').set('x-employee-id', id);

const completeText = () =>
  `Reimbursement for Lakeview Hospital, admitted ${daysAgo(3)}, paid Rs 36,500. ` +
  'Attached: discharge summary, final bill, payment receipt, prescription, lab report, cancelled cheque.';

describe('HTTP API', () => {
  beforeEach(async () => {
    await freshDatabase();
  });
  afterAll(closePool);

  it('reports health with the active providers', async () => {
    const res = await request(makeApp()).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, llm: 'offline-router', embeddings: 'local-hashing' });
  });

  it('rejects requests without a valid API key or a known employee', async () => {
    const app = makeApp();
    const noKey = await request(app).post('/agent/chat').send({ question: 'hello there' });
    expect(noKey.status).toBe(401);
    expect(noKey.body.error).toBe('invalid_api_key');
    const stranger = await asEmployee(request(app).post('/agent/chat'), 'EMP-9999').send({ question: 'hello there' });
    expect(stranger.status).toBe(401);
    expect(stranger.body.error).toBe('unknown_employee');
  });

  it('validates request bodies and malformed JSON', async () => {
    const app = makeApp();
    const empty = await asEmployee(request(app).post('/agent/chat')).send({ question: '' });
    expect(empty.status).toBe(422);
    expect(empty.body.error).toBe('validation_error');
    const broken = await asEmployee(request(app).post('/agent/chat')).set('content-type', 'application/json').send('{bad');
    expect(broken.status).toBe(400);
    expect(broken.body.error).toBe('invalid_json');
  });

  it('answers a policy question with a citation', async () => {
    const res = await asEmployee(request(makeApp()).post('/agent/chat')).send({ question: 'What is the room rent limit per day?' });
    expect(res.status).toBe(200);
    expect(res.body.answer).toContain('₹5,000 per day');
    expect(res.body.answer).toContain('[S1]');
    expect(res.body.citations).toEqual([{ ref: "S1", section: "Room rent" }]);
    expect(res.body.tools[0].name).toBe('search_policy_docs');
  });

  it('takes a claim through intake, replays it idempotently and scopes reads to the owner', async () => {
    const app = makeApp();
    const created = await asEmployee(request(app).post('/claims/intake')).set('idempotency-key', 'k-1').send({ text: completeText() });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'SUBMITTED', amount: 36500, hospital: 'Lakeview Hospital' });

    const replay = await asEmployee(request(app).post('/claims/intake')).set('idempotency-key', 'k-1').send({ text: completeText() });
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(created.body.id);

    const own = await asEmployee(request(app).get(`/claims/${created.body.id}`));
    expect(own.status).toBe(200);
    expect(own.body.events.map((e: { event: string }) => e.event)).toEqual(['INTAKE_RECEIVED']);
    expect(own.body).not.toHaveProperty('source_text');

    const other = await asEmployee(request(app).get(`/claims/${created.body.id}`), 'EMP-1002');
    expect(other.status).toBe(404);
  });

  it('requires an Idempotency-Key and explains extraction failures', async () => {
    const app = makeApp();
    const noKey = await asEmployee(request(app).post('/claims/intake')).send({ text: completeText() });
    expect(noKey.status).toBe(400);
    const vague = await asEmployee(request(app).post('/claims/intake')).set('idempotency-key', 'k-2').send({ text: 'I went to the doctor recently and paid a lot.' });
    expect(vague.status).toBe(422);
    expect(vague.body.error).toBe('extraction_failed');
    expect(vague.body.issues.length).toBeGreaterThan(0);
  });

  it('applies signed insurer decisions and rejects forged ones', async () => {
    const app = makeApp();
    const send = (payload: object, signature?: string) => {
      const body = JSON.stringify(payload);
      return request(app)
        .post('/webhooks/insurer')
        .set('content-type', 'application/json')
        .set('x-signature', signature ?? signWebhookBody('whsec', body))
        .send(body);
    };

    expect((await send({ insurer_ref: 'INS-900101', status: 'APPROVED' }, 'sha256=forged')).status).toBe(401);
    expect((await send({ insurer_ref: 'INS-900101', status: 'APPROVED' })).status).toBe(204);
    const claim = await testPool().query("SELECT status FROM claims WHERE id = 'CLM-24001'");
    expect(claim.rows[0].status).toBe('APPROVED');
    expect((await send({ insurer_ref: 'INS-900101', status: 'APPROVED' })).status).toBe(204);
    expect((await send({ insurer_ref: 'INS-900101', status: 'REJECTED' })).status).toBe(409);
    expect((await send({ insurer_ref: 'INS-000000', status: 'APPROVED' })).status).toBe(404);
    expect((await send({ insurer_ref: 'INS-900101', status: 'MAYBE' })).status).toBe(422);
  });

  it('drafts a cited reply for the ops team, behind the ops key', async () => {
    const app = makeApp();
    const text = `Please reimburse Rs 12,000 for Green Park Hospital, admission ${daysAgo(2)}. I have the discharge summary and the final bill.`;
    const intake = await asEmployee(request(app).post('/claims/intake')).set('idempotency-key', 'k-3').send({ text });
    expect(intake.body.status).toBe('DOCUMENTS_PENDING');

    const forbidden = await request(app).get(`/copilot/claims/${intake.body.id}/draft`).set('x-api-key', 'test-key');
    expect(forbidden.status).toBe(401);

    const res = await request(app).get(`/copilot/claims/${intake.body.id}/draft`).set('x-api-key', 'ops-key');
    expect(res.status).toBe(200);
    expect(res.body.requires_human_review).toBe(true);
    expect(res.body.draft).toContain('payment receipts');
    expect(res.body.draft).toContain('[S1]');
    expect(res.body.citations[0].section).toBe('Reimbursement claims');
  });
});
