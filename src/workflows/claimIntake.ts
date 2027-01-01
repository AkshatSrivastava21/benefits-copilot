import { z } from 'zod';
import { redactPII } from '../agent/guardrails';
import { CLAIM_EXTRACTION_PROMPT } from '../agent/prompts';
import type { Employee } from '../agent/types';
import { getCoverage } from '../data';
import { withTransaction, type Pool, type Queryable } from '../db';
import type { LLMClient } from '../llm/types';
import { enqueue } from './queue';

const isRealDate = (value: string) => {
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

export const ClaimDraftSchema = z.object({
  claim_type: z.enum(['CASHLESS', 'REIMBURSEMENT']),
  hospital: z.string().trim().min(3).max(120),
  admission_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD').refine(isRealDate, 'not a real date'),
  amount: z.number().int().positive().max(10_000_000),
  documents: z.array(z.string()).default([]),
});
export type ClaimDraft = z.infer<typeof ClaimDraftSchema>;

/** The documents the policy requires for a reimbursement claim, with the phrasings that count as each. */
export const REQUIRED_REIMBURSEMENT_DOCUMENTS: Record<string, RegExp> = {
  'discharge summary': /discharge/i,
  'final hospital bill': /\bbill\b/i,
  'payment receipts': /receipt/i,
  prescriptions: /prescription/i,
  'investigation reports': /(investigation|lab|test|scan|x-?ray|diagnostic)s?\s+(report|result)/i,
  'cancelled cheque or bank details': /cheque|\bbank\b/i,
};

export const CLAIM_COLUMNS =
  'id, employee_id, claim_type, hospital, admission_date, amount, status, missing_documents, flags, insurer_ref, created_at, updated_at';

export interface ClaimRow {
  id: string;
  employee_id: string;
  claim_type: string;
  hospital: string;
  admission_date: string;
  amount: number;
  status: string;
  missing_documents: string[];
  flags: string[];
  insurer_ref: string | null;
  created_at: Date;
  updated_at: Date;
}

export type IntakeOutcome =
  | { kind: 'created' | 'replayed'; claim: ClaimRow }
  | { kind: 'rejected'; issues: string[] };

export function missingDocuments(draft: ClaimDraft): string[] {
  if (draft.claim_type === 'CASHLESS') return []; // the network hospital's pre-authorisation carries the paperwork
  return Object.entries(REQUIRED_REIMBURSEMENT_DOCUMENTS)
    .filter(([, pattern]) => !draft.documents.some((doc) => pattern.test(doc)))
    .map(([name]) => name);
}

/** Flags that route a claim to closer human review; they never reject a claim on their own. */
export function claimFlags(draft: ClaimDraft, remaining: number, windowDays: number, today = new Date()): string[] {
  const flags: string[] = [];
  if (draft.amount > remaining) flags.push('EXCEEDS_REMAINING_SUM_INSURED');
  const startOfToday = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const daysSinceAdmission = Math.floor((startOfToday - Date.parse(`${draft.admission_date}T00:00:00Z`)) / 86_400_000);
  if (draft.claim_type === 'REIMBURSEMENT') {
    // The window runs from discharge, which the message may not state; allow up to 30 days in hospital.
    if (daysSinceAdmission > windowDays + 30) flags.push('POSSIBLY_LATE');
    if (daysSinceAdmission < 0) flags.push('ADMISSION_DATE_IN_FUTURE');
  }
  return flags;
}

export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const cleaned = text.replace(/```(?:json)?/gi, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return undefined;
  try {
    const value: unknown = JSON.parse(cleaned.slice(start, end + 1));
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Asks the model for the claim fields as JSON, then normalises and validates them with Zod. */
export async function extractClaimDraft(
  llm: LLMClient,
  text: string,
): Promise<{ ok: true; draft: ClaimDraft } | { ok: false; issues: string[] }> {
  const response = await llm.complete({
    messages: [
      { role: 'system', content: CLAIM_EXTRACTION_PROMPT },
      { role: 'user', content: redactPII(text).text },
    ],
    json: true,
    temperature: 0,
  });
  const raw = parseJsonObject(response.content);
  if (!raw) return { ok: false, issues: ['the model did not return a JSON object'] };
  if (typeof raw.amount === 'string') raw.amount = Number(raw.amount.replace(/[^\d.]/g, ''));
  if (typeof raw.claim_type === 'string') raw.claim_type = raw.claim_type.toUpperCase();
  if (raw.documents === null) delete raw.documents;
  const parsed = ClaimDraftSchema.safeParse(raw);
  if (parsed.success) return { ok: true, draft: parsed.data };
  return { ok: false, issues: parsed.error.issues.map((i) => `${i.path.join('.') || 'claim'}: ${i.message}`) };
}

async function findByKey(db: Queryable, scopedKey: string): Promise<ClaimRow | undefined> {
  const { rows } = await db.query(`SELECT ${CLAIM_COLUMNS} FROM claims WHERE idempotency_key = $1`, [scopedKey]);
  return rows[0];
}

/**
 * Claim-intake workflow: extract the claim from free text, check it against the policy, store it
 * with an intake event, and queue the insurer submission when no documents are missing. The
 * Idempotency-Key makes a retried request return the original claim instead of a duplicate.
 */
export async function intakeClaim(
  deps: { pool: Pool; llm: LLMClient },
  employee: Employee,
  text: string,
  idempotencyKey: string,
): Promise<IntakeOutcome> {
  const scopedKey = `${employee.id}:${idempotencyKey}`;
  const existing = await findByKey(deps.pool, scopedKey);
  if (existing) return { kind: 'replayed', claim: existing };

  const extracted = await extractClaimDraft(deps.llm, text);
  if (!extracted.ok) return { kind: 'rejected', issues: extracted.issues };
  const draft = extracted.draft;
  const coverage = await getCoverage(deps.pool, employee);
  const flags = claimFlags(draft, coverage.remaining, coverage.reimbursement_window_days);
  const missing = missingDocuments(draft);
  const status = missing.length ? 'DOCUMENTS_PENDING' : 'SUBMITTED';

  return withTransaction(deps.pool, async (client) => {
    const { rows } = await client.query(
      `INSERT INTO claims (id, employee_id, claim_type, hospital, admission_date, amount, status,
                           missing_documents, flags, source_text, idempotency_key)
       VALUES ('CLM-' || nextval('claim_seq'), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING ${CLAIM_COLUMNS}`,
      [employee.id, draft.claim_type, draft.hospital, draft.admission_date, draft.amount, status, missing, flags, redactPII(text).text, scopedKey],
    );
    if (!rows[0]) {
      // A concurrent request with the same key won the insert.
      const winner = await findByKey(client, scopedKey);
      if (!winner) throw new Error('idempotency conflict without a stored claim');
      return { kind: 'replayed' as const, claim: winner };
    }
    const claim = rows[0] as ClaimRow;
    await client.query("INSERT INTO claim_events (claim_id, event, detail) VALUES ($1, 'INTAKE_RECEIVED', $2)", [
      claim.id,
      JSON.stringify({ status, missing_documents: missing, flags }),
    ]);
    if (status === 'SUBMITTED') await enqueue(client, 'submit_to_insurer', { claimId: claim.id });
    return { kind: 'created' as const, claim };
  });
}
