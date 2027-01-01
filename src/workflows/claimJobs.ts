import { z } from 'zod';
import { withTransaction, type Pool } from '../db';
import { NonRetryableError } from '../errors';
import type { InsurerClient } from '../integrations/insurer';
import type { JobHandlers } from './queue';

export function claimJobHandlers(pool: Pool, insurer: Pick<InsurerClient, 'submitClaim'>): JobHandlers {
  return {
    submit_to_insurer: {
      async run(job) {
        const claimId = String(job.payload.claimId ?? '');
        const { rows } = await pool.query(
          'SELECT id, employee_id, claim_type, hospital, admission_date, amount, insurer_ref FROM claims WHERE id = $1',
          [claimId],
        );
        const claim = rows[0];
        if (!claim) throw new NonRetryableError(`claim ${claimId} not found`);
        if (claim.insurer_ref) return; // an earlier attempt already got through
        const { insurer_ref } = await insurer.submitClaim({
          external_id: claim.id,
          member_id: claim.employee_id,
          claim_type: claim.claim_type,
          hospital: claim.hospital,
          admission_date: claim.admission_date,
          amount: claim.amount,
        });
        await withTransaction(pool, async (client) => {
          await client.query("UPDATE claims SET insurer_ref = $2, status = 'UNDER_REVIEW', updated_at = now() WHERE id = $1", [claim.id, insurer_ref]);
          await client.query("INSERT INTO claim_events (claim_id, event, detail) VALUES ($1, 'SUBMITTED_TO_INSURER', $2)", [
            claim.id,
            JSON.stringify({ insurer_ref, attempt: job.attempts }),
          ]);
        });
      },
      async onFailed(job, error) {
        await pool.query("INSERT INTO claim_events (claim_id, event, detail) VALUES ($1, 'INSURER_SUBMISSION_FAILED', $2)", [
          String(job.payload.claimId),
          JSON.stringify({ error: error.message, attempts: job.attempts }),
        ]);
      },
    },
  };
}

export const InsurerDecisionSchema = z.object({
  insurer_ref: z.string().min(3).max(40),
  status: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().max(500).optional(),
});
export type InsurerDecision = z.infer<typeof InsurerDecisionSchema>;

export type DecisionOutcome = 'applied' | 'duplicate' | 'not_found' | 'conflict';

/** Applies a signed decision webhook. A repeated delivery of the same decision is a no-op. */
export async function applyInsurerDecision(pool: Pool, decision: InsurerDecision): Promise<DecisionOutcome> {
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query('SELECT id, status FROM claims WHERE insurer_ref = $1 FOR UPDATE', [decision.insurer_ref]);
    const claim = rows[0];
    if (!claim) return 'not_found';
    if (claim.status === decision.status) return 'duplicate';
    if (claim.status !== 'UNDER_REVIEW') return 'conflict';
    await client.query('UPDATE claims SET status = $2, updated_at = now() WHERE id = $1', [claim.id, decision.status]);
    await client.query("INSERT INTO claim_events (claim_id, event, detail) VALUES ($1, 'INSURER_DECISION', $2)", [claim.id, JSON.stringify(decision)]);
    return 'applied';
  });
}
