import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingestPolicyDocument, searchPolicy } from '../src/rag/store';
import { closePool, embedder, freshDatabase, testPool } from './helpers';

const POLICY = 'ACME-GH-2027';

describe('RAG over the policy document (PostgreSQL + pgvector)', () => {
  beforeAll(async () => {
    await freshDatabase();
  });
  afterAll(closePool);

  it.each([
    ['What is the room rent limit per day?', 'Room rent'],
    ['Is maternity covered, and up to how much?', 'Maternity benefit'],
    ['Which documents do I need to submit for a reimbursement claim?', 'Reimbursement claims'],
    ['Are pre-existing diseases covered?', 'Pre-existing diseases'],
    ['Is dental treatment excluded?', 'Exclusions'],
    ['How do I get cashless treatment at a network hospital?', 'Cashless claims'],
  ])('"%s" ranks the %s section first', async (question, section) => {
    const hits = await searchPolicy(testPool(), POLICY, question, embedder, 3);
    expect(hits[0]).toMatchObject({ ref: 'S1', section });
    expect(hits[0].score).toBeGreaterThan(hits[hits.length - 1].score - 1e-9);
  });

  it('re-ingesting a document replaces its passages instead of duplicating them', async () => {
    const count = async () => (await testPool().query('SELECT count(*)::int AS n FROM policy_chunks')).rows[0].n as number;
    const before = await count();
    const markdown = await readFile(new URL('../data/policies/acme-group-health.md', import.meta.url), 'utf8');
    const indexed = await ingestPolicyDocument(testPool(), POLICY, markdown, embedder);
    expect(indexed).toBe(before);
    expect(await count()).toBe(before);
  });

  it('only searches the requested policy', async () => {
    expect(await searchPolicy(testPool(), 'NO-SUCH-POLICY', 'room rent', embedder)).toEqual([]);
  });
});
