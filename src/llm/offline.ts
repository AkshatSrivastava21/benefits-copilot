import { callTool, reply } from './scripted';
import type { CompletionRequest, CompletionResponse, LLMClient, Message } from './types';

/**
 * OfflineLLM lets the API, the workflow and the eval harness run end to end without an API key.
 * It is NOT a language model: it routes a question to one tool with keyword rules and answers
 * from that tool's output with templates. Set LLM_PROVIDER=openai or anthropic for real model
 * behaviour; the agent, tools and guardrails are the same either way.
 */
export class OfflineLLM implements LLMClient {
  readonly name = 'offline-router';

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    const userText = lastOf(request.messages, 'user')?.content ?? '';
    if (request.json) return reply(JSON.stringify(extractClaimFields(userText)));
    if (!request.tools?.length) return reply(draftFromPayload(userText));
    const last = request.messages[request.messages.length - 1];
    if (last?.role === 'tool') return reply(answerFromTool(last));
    return routeQuestion(userText);
  }
}

const inr = (n: number) => `₹${Number(n).toLocaleString('en-IN')}`;
const human = (s: string) => String(s).replaceAll('_', ' ').toLowerCase();

function lastOf(messages: Message[], role: Message['role']): Message | undefined {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === role) return messages[i];
  return undefined;
}

function routeQuestion(question: string): CompletionResponse {
  const q = question.toLowerCase();
  const claimId = question.match(/\bclm-\d{3,10}\b/i)?.[0].toUpperCase();
  if (claimId) return callTool('get_claim_status', { claim_id: claimId });
  if (/\b(talk to|speak to|human|a person|escalate|call me|support ticket)\b/.test(q)) {
    return callTool('raise_support_ticket', { summary: question.slice(0, 300), priority: 'NORMAL' });
  }
  if (/\b(my claims|claim history|list (of )?claims)\b/.test(q)) return callTool('list_my_claims', {});
  if (/\b(left|remaining|balance|used)\b/.test(q) && /\b(sum insured|cover|coverage|limit|insurance)\b/.test(q)) {
    return callTool('get_coverage_limits', {});
  }
  return callTool('search_policy_docs', { query: question.slice(0, 300) });
}

function firstSentences(text: string, count: number): string {
  return text.split(/(?<=[.!?])\s+/).slice(0, count).join(' ');
}

function answerFromTool(message: Message): string {
  let data: Record<string, any>;
  try {
    data = JSON.parse(message.content);
  } catch {
    return 'I could not read the result of that lookup.';
  }
  if (data.error === 'not_found') return 'I could not find that claim on your account.';
  if (data.error) return `I could not complete that request (${data.error}). You can raise a support ticket.`;

  switch (message.toolName) {
    case 'search_policy_docs': {
      const passage = data.passages?.[0];
      if (!passage) return 'I could not find this in your policy document. You can raise a support ticket.';
      return `${firstSentences(passage.text, 2)} [${passage.ref}]`;
    }
    case 'get_claim_status': {
      const missing = data.missing_documents?.length ? ` Documents still needed: ${data.missing_documents.join(', ')}.` : '';
      return `Claim ${data.id} at ${data.hospital} for ${inr(data.amount)} is ${human(data.status)}.${missing}`;
    }
    case 'list_my_claims':
      return data.claims?.length
        ? data.claims.map((c: any) => `${c.id}: ${human(c.status)} (${inr(c.amount)}, ${c.hospital})`).join('; ')
        : 'You have no claims on file.';
    case 'get_coverage_limits':
      return `Your sum insured is ${inr(data.sum_insured)}: ${inr(data.used)} is used and ${inr(data.remaining)} is remaining. Room rent is covered up to ${inr(data.room_rent_limit_per_day)} per day.`;
    case 'raise_support_ticket':
      return `I have raised support ticket #${data.ticket_id}. The benefits team will contact you.`;
    default:
      return 'Done.';
  }
}

const DOCUMENT_PHRASES = [
  'discharge summary',
  'final bill',
  'hospital bill',
  'payment receipt',
  'receipts',
  'prescription',
  'investigation report',
  'lab report',
  'cancelled cheque',
  'bank details',
];

/** Regex extraction used only in offline mode; a real model does this step otherwise. */
export function extractClaimFields(text: string): Record<string, unknown> {
  const amount = text.match(/(?:₹|\brs\.?|\binr)\s*([\d,]+)/i);
  const iso = text.match(/\b\d{4}-\d{2}-\d{2}\b/);
  const dmy = text.match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b/);
  const hospital = text.match(/\b([A-Z][\w'&.-]*(?:\s+[A-Z][\w'&.-]*)*\s+Hospital)\b/);
  const lower = text.toLowerCase();
  return {
    claim_type: /cashless/i.test(text) ? 'CASHLESS' : /reimburs/i.test(text) ? 'REIMBURSEMENT' : null,
    hospital: hospital?.[1] ?? null,
    admission_date: iso ? iso[0] : dmy ? `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}` : null,
    amount: amount ? Number(amount[1].replace(/,/g, '')) : null,
    documents: DOCUMENT_PHRASES.filter((phrase) => lower.includes(phrase)),
  };
}

function draftFromPayload(payload: string): string {
  try {
    const p = JSON.parse(payload);
    const c = p.claim;
    const lines = [
      `Hi ${p.employee_first_name},`,
      '',
      `Thank you for your ${human(c.claim_type)} claim ${c.id} for ${inr(c.amount)} at ${c.hospital}. Its current status is ${human(c.status)}.`,
    ];
    if (c.missing_documents?.length) lines.push(`To process it, please upload: ${c.missing_documents.join(', ')}.`);
    const ref = p.policy_passages?.[0]?.ref;
    if (ref) lines.push(`This follows the policy's claim requirements [${ref}].`);
    lines.push('', 'Regards,', 'Benefits team');
    return lines.join('\n');
  } catch {
    return 'Draft unavailable.';
  }
}
