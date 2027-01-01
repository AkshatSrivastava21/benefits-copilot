import { getPolicy } from '../data';
import type { Pool } from '../db';
import type { LLMClient, Message, ToolCall } from '../llm/types';
import type { Embedder } from '../rag/embeddings';
import { ensureCitations, isMedicalAdviceRequest, MEDICAL_REFUSAL, redactPII } from './guardrails';
import { agentSystemPrompt } from './prompts';
import { TOOLS_BY_NAME, toolSpecs, type ToolContext } from './tools';
import type { Employee } from './types';

export interface AgentDeps {
  pool: Pool;
  llm: LLMClient;
  embedder: Embedder;
  maxSteps: number;
}

export interface ToolTrace {
  name: string;
  arguments: unknown;
  ok: boolean;
  error?: string;
  ms: number;
}

export type StoppedReason = 'answered' | 'max_steps' | 'guardrail';

export interface AgentResult {
  answer: string;
  citations: Array<{ ref: string; section: string }>;
  tools: ToolTrace[];
  steps: number;
  stopped_reason: StoppedReason;
  redactions: number;
}

export const MAX_STEPS_ANSWER =
  'I could not finish answering that. Please rephrase it, or ask me to raise a support ticket for the benefits team.';
const EMPTY_ANSWER = "I don't have an answer for that. You can ask me to raise a support ticket for the benefits team.";
const TOOL_SPECS = toolSpecs();

/**
 * Runs the tool-calling loop: the model either answers or asks for tools; each tool call is
 * validated against its schema, executed with the employee's scope and fed back, up to maxSteps.
 * Every run is written to agent_runs with the redacted question and the tool trace.
 */
export async function runAgent(deps: AgentDeps, employee: Employee, question: string): Promise<AgentResult> {
  const started = Date.now();
  const { text: safeQuestion, redactions } = redactPII(question);
  const result: AgentResult = isMedicalAdviceRequest(safeQuestion)
    ? { answer: MEDICAL_REFUSAL, citations: [], tools: [], steps: 0, stopped_reason: 'guardrail', redactions }
    : await toolLoop(deps, employee, safeQuestion, redactions);

  await deps.pool.query(
    `INSERT INTO agent_runs (employee_id, question, answer, tool_calls, steps, stopped_reason, latency_ms)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [employee.id, safeQuestion, result.answer, JSON.stringify(result.tools), result.steps, result.stopped_reason, Date.now() - started],
  );
  return result;
}

async function toolLoop(deps: AgentDeps, employee: Employee, question: string, redactions: number): Promise<AgentResult> {
  const policy = await getPolicy(deps.pool, employee.policy_id);
  const ctx: ToolContext = { pool: deps.pool, employee, embedder: deps.embedder, passages: [] };
  const trace: ToolTrace[] = [];
  const messages: Message[] = [
    { role: 'system', content: agentSystemPrompt(employee, policy.name) },
    { role: 'user', content: question },
  ];
  // Citations are the retrieved passages the answer refers to ([S1] ...), or all of them if it refers to none.
  const citations = (answer = '') => {
    const all = ctx.passages.map((p) => ({ ref: p.ref, section: p.section }));
    const used = new Set([...answer.matchAll(/\[(S\d+)\]/g)].map((m) => m[1]));
    const cited = all.filter((c) => used.has(c.ref));
    return cited.length ? cited : all;
  };

  for (let step = 1; step <= deps.maxSteps; step++) {
    const response = await deps.llm.complete({ messages, tools: TOOL_SPECS, temperature: 0 });
    if (response.toolCalls.length === 0) {
      const answer = ensureCitations(redactPII(response.content.trim()).text || EMPTY_ANSWER, ctx.passages);
      return { answer, citations: citations(answer), tools: trace, steps: step, stopped_reason: 'answered', redactions };
    }
    messages.push({ role: 'assistant', content: response.content, toolCalls: response.toolCalls });
    for (const call of response.toolCalls) {
      const output = await executeTool(call, ctx, trace);
      messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content: JSON.stringify(output) });
    }
  }
  return { answer: MAX_STEPS_ANSWER, citations: citations(), tools: trace, steps: deps.maxSteps, stopped_reason: 'max_steps', redactions };
}

async function executeTool(call: ToolCall, ctx: ToolContext, trace: ToolTrace[]): Promise<Record<string, unknown>> {
  const started = Date.now();
  const tool = TOOLS_BY_NAME.get(call.name);
  if (!tool) {
    trace.push({ name: call.name, arguments: call.arguments, ok: false, error: 'unknown_tool', ms: 0 });
    return { error: 'unknown_tool', message: `There is no tool named ${call.name}.` };
  }
  const parsed = tool.schema.safeParse(call.arguments ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (i: { path: PropertyKey[]; message: string }) => `${i.path.map(String).join('.') || 'arguments'}: ${i.message}`,
    );
    trace.push({ name: call.name, arguments: call.arguments, ok: false, error: 'invalid_arguments', ms: Date.now() - started });
    return { error: 'invalid_arguments', issues };
  }
  try {
    const output = await tool.run(parsed.data, ctx);
    const error = typeof output.error === 'string' ? output.error : undefined;
    trace.push({ name: call.name, arguments: parsed.data, ok: !error, ...(error ? { error } : {}), ms: Date.now() - started });
    return output;
  } catch (err) {
    console.error(`tool ${call.name} failed`, err);
    trace.push({ name: call.name, arguments: parsed.data, ok: false, error: 'tool_failed', ms: Date.now() - started });
    return { error: 'tool_failed', message: 'The lookup failed. Try again or raise a support ticket.' };
  }
}
