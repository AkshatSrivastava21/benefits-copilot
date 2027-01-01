import { z } from 'zod';
import { getCoverage } from '../data';
import type { Pool } from '../db';
import type { ToolSpec } from '../llm/types';
import type { Embedder } from '../rag/embeddings';
import { searchPolicy, type Passage } from '../rag/store';
import type { Employee } from './types';

export interface ToolContext {
  pool: Pool;
  /** The signed-in employee. Every tool is scoped to this employee's records. */
  employee: Employee;
  embedder: Embedder;
  /** Passages retrieved during this run; their refs become the answer's citations. */
  passages: Passage[];
}

export interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  run(args: z.output<S>, ctx: ToolContext): Promise<Record<string, unknown>>;
}

function defineTool<S extends z.ZodType>(tool: Tool<S>): Tool<S> {
  return tool;
}

export const searchPolicyDocs = defineTool({
  name: 'search_policy_docs',
  description:
    "Search the employee's group health policy document for rules: coverage, exclusions, waiting periods, room rent, maternity, required documents and claim procedures. Returns passages to cite as [S1], [S2].",
  schema: z.object({ query: z.string().min(3).max(300) }),
  async run({ query }, ctx) {
    const found = await searchPolicy(ctx.pool, ctx.employee.policy_id, query, ctx.embedder, 3);
    const passages = found.map((p) => {
      const seen = ctx.passages.find((x) => x.id === p.id);
      if (seen) return seen;
      const cited = { ...p, ref: `S${ctx.passages.length + 1}` };
      ctx.passages.push(cited);
      return cited;
    });
    return { passages: passages.map((p) => ({ ref: p.ref, section: p.section, text: p.content })) };
  },
});

export const getCoverageLimits = defineTool({
  name: 'get_coverage_limits',
  description:
    "Get the employee's sum insured, how much approved claims have used, how much is remaining, the room rent limit per day and the maternity limit (INR).",
  schema: z.object({}),
  async run(_args, ctx) {
    return { ...(await getCoverage(ctx.pool, ctx.employee)) };
  },
});

export const getClaimStatus = defineTool({
  name: 'get_claim_status',
  description: "Get the status, amount, hospital, missing documents and recent events of one of the employee's own claims.",
  schema: z.object({ claim_id: z.string().min(3).max(30).describe('Claim id such as CLM-24001') }),
  async run({ claim_id }, ctx) {
    const id = claim_id.trim().toUpperCase();
    if (!/^CLM-\d{3,10}$/.test(id)) return { error: 'invalid_claim_id', message: 'Claim ids look like CLM-24001.' };
    const { rows } = await ctx.pool.query(
      `SELECT id, claim_type, hospital, admission_date, amount, status, missing_documents, insurer_ref, updated_at
         FROM claims WHERE id = $1 AND employee_id = $2`,
      [id, ctx.employee.id],
    );
    // A claim that belongs to someone else looks exactly like one that does not exist.
    if (!rows[0]) return { error: 'not_found', message: 'No claim with that id on this account.' };
    const events = await ctx.pool.query(
      'SELECT event, created_at FROM claim_events WHERE claim_id = $1 ORDER BY id DESC LIMIT 5',
      [id],
    );
    return { ...rows[0], recent_events: events.rows };
  },
});

export const listMyClaims = defineTool({
  name: 'list_my_claims',
  description: "List the employee's ten most recent claims with their status and amount.",
  schema: z.object({}),
  async run(_args, ctx) {
    const { rows } = await ctx.pool.query(
      'SELECT id, claim_type, hospital, amount, status FROM claims WHERE employee_id = $1 ORDER BY created_at DESC LIMIT 10',
      [ctx.employee.id],
    );
    return { claims: rows };
  },
});

export const raiseSupportTicket = defineTool({
  name: 'raise_support_ticket',
  description: 'Open a ticket for the human benefits team. Use only when the employee asks for a person or the other tools cannot resolve the issue.',
  schema: z.object({
    summary: z.string().min(10).max(500),
    priority: z.enum(['LOW', 'NORMAL', 'HIGH']).default('NORMAL'),
  }),
  async run({ summary, priority }, ctx) {
    const { rows } = await ctx.pool.query(
      'INSERT INTO tickets (employee_id, summary, priority) VALUES ($1, $2, $3) RETURNING id',
      [ctx.employee.id, summary, priority],
    );
    return { ticket_id: rows[0].id, status: 'OPEN' };
  },
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const TOOLS: Tool<any>[] = [searchPolicyDocs, getCoverageLimits, getClaimStatus, listMyClaims, raiseSupportTicket];
export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** JSON Schema tool definitions generated from the Zod schemas, so validation and the model's contract never drift apart. */
export function toolSpecs(tools = TOOLS): ToolSpec[] {
  return tools.map((tool) => {
    const parameters = { ...(z.toJSONSchema(tool.schema, { io: 'input' }) as Record<string, unknown>) };
    delete parameters.$schema;
    return { name: tool.name, description: tool.description, parameters };
  });
}
