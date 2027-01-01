import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ROOT_DIR, type Pool } from './db';
import type { Embedder } from './rag/embeddings';
import { ingestPolicyDocument } from './rag/store';

interface SeedFile {
  policies: Array<{
    id: string;
    name: string;
    sum_insured: number;
    room_rent_limit: number;
    maternity_limit: number;
    reimbursement_window_days: number;
    document: string;
  }>;
  employees: Array<{ id: string; name: string; email: string; policy_id: string }>;
  claims: Array<{
    id: string;
    employee_id: string;
    claim_type: string;
    hospital: string;
    admission_date: string;
    amount: number;
    status: string;
    insurer_ref: string;
  }>;
}

/** Loads the sample policy, employees and claims, and indexes the policy document for RAG. */
export async function seedDatabase(pool: Pool, embedder: Embedder) {
  const seed = JSON.parse(await readFile(path.join(ROOT_DIR, 'data', 'seed.json'), 'utf8')) as SeedFile;

  for (const p of seed.policies) {
    await pool.query(
      `INSERT INTO policies (id, name, sum_insured, room_rent_limit, maternity_limit, reimbursement_window_days)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
      [p.id, p.name, p.sum_insured, p.room_rent_limit, p.maternity_limit, p.reimbursement_window_days],
    );
  }
  for (const e of seed.employees) {
    await pool.query('INSERT INTO employees (id, name, email, policy_id) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING', [
      e.id,
      e.name,
      e.email,
      e.policy_id,
    ]);
  }
  for (const c of seed.claims) {
    const { rowCount } = await pool.query(
      `INSERT INTO claims (id, employee_id, claim_type, hospital, admission_date, amount, status, insurer_ref)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
      [c.id, c.employee_id, c.claim_type, c.hospital, c.admission_date, c.amount, c.status, c.insurer_ref],
    );
    if (rowCount) await pool.query("INSERT INTO claim_events (claim_id, event) VALUES ($1, 'SEEDED')", [c.id]);
  }

  let passages = 0;
  for (const p of seed.policies) {
    const markdown = await readFile(path.join(ROOT_DIR, p.document), 'utf8');
    passages += await ingestPolicyDocument(pool, p.id, markdown, embedder);
  }
  return { policies: seed.policies.length, employees: seed.employees.length, claims: seed.claims.length, passages };
}
