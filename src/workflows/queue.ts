import type { Pool, Queryable } from '../db';
import { NonRetryableError } from '../errors';

export interface Job {
  id: number;
  kind: string;
  payload: Record<string, unknown>;
  attempts: number;
  max_attempts: number;
}

export interface JobHandler {
  run(job: Job): Promise<void>;
  /** Called once when a job fails for good (non-retryable error or attempts used up). */
  onFailed?(job: Job, error: Error): Promise<void>;
}

export type JobHandlers = Record<string, JobHandler>;

export interface ProcessResult {
  id: number;
  kind: string;
  status: 'DONE' | 'RETRY' | 'FAILED';
  error?: string;
}

export async function enqueue(db: Queryable, kind: string, payload: Record<string, unknown>, maxAttempts = 5): Promise<number> {
  const { rows } = await db.query(
    'INSERT INTO jobs (kind, payload, max_attempts) VALUES ($1, $2, $3) RETURNING id',
    [kind, JSON.stringify(payload), maxAttempts],
  );
  return rows[0].id;
}

/** Exponential backoff: base, 2x base, 4x base ... capped. */
export function backoffMs(attempt: number, baseMs = 1000, capMs = 5 * 60_000): number {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

/**
 * Claims the next due job with FOR UPDATE SKIP LOCKED, so any number of workers can poll the same
 * table without running a job twice, then runs its handler. Failures are retried with backoff
 * until max_attempts; NonRetryableError fails the job immediately.
 */
export async function processNextJob(
  pool: Pool,
  handlers: JobHandlers,
  options: { baseBackoffMs?: number } = {},
): Promise<ProcessResult | null> {
  const { rows } = await pool.query(
    `UPDATE jobs SET status = 'RUNNING', attempts = attempts + 1, updated_at = now()
      WHERE id = (
        SELECT id FROM jobs
         WHERE status = 'QUEUED' AND run_at <= now()
         ORDER BY run_at, id
         FOR UPDATE SKIP LOCKED
         LIMIT 1)
      RETURNING id, kind, payload, attempts, max_attempts`,
  );
  const job = rows[0] as Job | undefined;
  if (!job) return null;

  const handler = handlers[job.kind];
  try {
    if (!handler) throw new NonRetryableError(`no handler for job kind "${job.kind}"`);
    await handler.run(job);
    await pool.query("UPDATE jobs SET status = 'DONE', last_error = NULL, updated_at = now() WHERE id = $1", [job.id]);
    return { id: job.id, kind: job.kind, status: 'DONE' };
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    const message = error.message.slice(0, 500);
    if (error instanceof NonRetryableError || job.attempts >= job.max_attempts) {
      await pool.query("UPDATE jobs SET status = 'FAILED', last_error = $2, updated_at = now() WHERE id = $1", [job.id, message]);
      await handler?.onFailed?.(job, error);
      return { id: job.id, kind: job.kind, status: 'FAILED', error: message };
    }
    await pool.query(
      `UPDATE jobs SET status = 'QUEUED', last_error = $2,
              run_at = now() + ($3::int * interval '1 millisecond'), updated_at = now()
        WHERE id = $1`,
      [job.id, message, backoffMs(job.attempts, options.baseBackoffMs)],
    );
    return { id: job.id, kind: job.kind, status: 'RETRY', error: message };
  }
}
