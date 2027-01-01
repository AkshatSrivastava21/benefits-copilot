import { ensureCitations, redactPII } from '../agent/guardrails';
import { DRAFT_REPLY_PROMPT } from '../agent/prompts';
import type { Pool } from '../db';
import type { LLMClient } from '../llm/types';
import type { Embedder } from '../rag/embeddings';
import { searchPolicy } from '../rag/store';

export interface DraftReply {
  claim_id: string;
  draft: string;
  citations: Array<{ ref: string; section: string }>;
  /** Drafts are never sent automatically; a benefits-team member edits and sends them. */
  requires_human_review: true;
}

/** Ops copilot: drafts a reply to the employee about a claim, grounded in the relevant policy passages. */
export async function draftClaimReply(
  deps: { pool: Pool; llm: LLMClient; embedder: Embedder },
  claimId: string,
): Promise<DraftReply | null> {
  const { rows } = await deps.pool.query(
    `SELECT c.id, c.claim_type, c.hospital, c.amount, c.status, c.missing_documents, c.flags,
            e.name AS employee_name, e.policy_id
       FROM claims c JOIN employees e ON e.id = c.employee_id
      WHERE c.id = $1`,
    [claimId],
  );
  const claim = rows[0];
  if (!claim) return null;

  const query = claim.missing_documents.length
    ? 'documents required for a reimbursement claim'
    : `${String(claim.claim_type).toLowerCase()} claim process`;
  const passages = await searchPolicy(deps.pool, claim.policy_id, query, deps.embedder, 2);
  const payload = {
    employee_first_name: String(claim.employee_name).split(' ')[0],
    claim: {
      id: claim.id,
      claim_type: claim.claim_type,
      hospital: claim.hospital,
      amount: claim.amount,
      status: claim.status,
      missing_documents: claim.missing_documents,
      flags: claim.flags,
    },
    policy_passages: passages.map((p) => ({ ref: p.ref, section: p.section, text: p.content })),
  };
  const response = await deps.llm.complete({
    messages: [
      { role: 'system', content: DRAFT_REPLY_PROMPT },
      { role: 'user', content: JSON.stringify(payload) },
    ],
    temperature: 0.2,
    maxTokens: 500,
  });
  return {
    claim_id: claim.id,
    draft: ensureCitations(redactPII(response.content.trim()).text, passages),
    citations: passages.map((p) => ({ ref: p.ref, section: p.section })),
    requires_human_review: true,
  };
}
