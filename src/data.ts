import type { Employee } from './agent/types';
import type { Queryable } from './db';

export interface Policy {
  id: string;
  name: string;
  sum_insured: number;
  room_rent_limit: number;
  maternity_limit: number;
  reimbursement_window_days: number;
}

export interface Coverage {
  policy_id: string;
  policy_name: string;
  currency: 'INR';
  sum_insured: number;
  used: number;
  remaining: number;
  room_rent_limit_per_day: number;
  maternity_limit: number;
  reimbursement_window_days: number;
}

export async function getEmployee(db: Queryable, id: string): Promise<Employee | undefined> {
  if (!id) return undefined;
  const { rows } = await db.query('SELECT id, name, email, policy_id FROM employees WHERE id = $1', [id]);
  return rows[0];
}

export async function getPolicy(db: Queryable, id: string): Promise<Policy> {
  const { rows } = await db.query('SELECT * FROM policies WHERE id = $1', [id]);
  if (!rows[0]) throw new Error(`policy ${id} not found`);
  return rows[0];
}

/** Sum insured, the part already used by approved claims, and what is left for the policy year. */
export async function getCoverage(db: Queryable, employee: Employee): Promise<Coverage> {
  const policy = await getPolicy(db, employee.policy_id);
  const { rows } = await db.query(
    "SELECT COALESCE(SUM(amount), 0)::int AS used FROM claims WHERE employee_id = $1 AND status = 'APPROVED'",
    [employee.id],
  );
  const used = rows[0].used as number;
  return {
    policy_id: policy.id,
    policy_name: policy.name,
    currency: 'INR',
    sum_insured: policy.sum_insured,
    used,
    remaining: Math.max(0, policy.sum_insured - used),
    room_rent_limit_per_day: policy.room_rent_limit,
    maternity_limit: policy.maternity_limit,
    reimbursement_window_days: policy.reimbursement_window_days,
  };
}
