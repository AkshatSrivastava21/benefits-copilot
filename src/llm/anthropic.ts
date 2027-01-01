import { postJson, type HttpOptions } from './http';
import type { CompletionRequest, CompletionResponse, LLMClient, Message, ToolCall } from './types';

type Block =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string };

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: Block[];
}

const JSON_ONLY = 'Respond with a single JSON object and nothing else.';

/**
 * Maps the provider-neutral message list to the Messages API shape: system text moves to the
 * top-level `system` field, tool calls become tool_use blocks, and consecutive tool results are
 * grouped into one user message of tool_result blocks.
 */
export function toAnthropicPayload(messages: Message[]): { system: string; messages: AnthropicMessage[] } {
  const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
  const out: AnthropicMessage[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const block: Block = { type: 'tool_result', tool_use_id: m.toolCallId ?? '', content: m.content };
      const last = out[out.length - 1];
      if (last && last.role === 'user' && last.content.every((b) => b.type === 'tool_result')) last.content.push(block);
      else out.push({ role: 'user', content: [block] });
      continue;
    }
    if (m.role === 'assistant') {
      const content: Block[] = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const call of m.toolCalls ?? []) content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments ?? {} });
      out.push({ role: 'assistant', content });
      continue;
    }
    out.push({ role: 'user', content: [{ type: 'text', text: m.content }] });
  }
  return { system, messages: out };
}

export class AnthropicLLM implements LLMClient {
  readonly name = 'anthropic';

  constructor(
    private readonly options: { baseUrl: string; apiKey: string; model: string; timeoutMs?: number; http?: HttpOptions },
  ) {}

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    const { system, messages } = toAnthropicPayload(request.messages);
    const body: Record<string, unknown> = {
      model: this.options.model,
      max_tokens: request.maxTokens ?? 1024,
      temperature: request.temperature ?? 0,
      messages,
    };
    const systemText = request.json ? [system, JSON_ONLY].filter(Boolean).join('\n\n') : system;
    if (systemText) body.system = systemText;
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
    }

    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/v1/messages`;
    const headers = { 'x-api-key': this.options.apiKey, 'anthropic-version': '2023-06-01' };
    const data = (await postJson(url, body, headers, { timeoutMs: this.options.timeoutMs, ...this.options.http })) as {
      content?: Array<{ type: string; text?: string; id?: string; name?: string; input?: unknown }>;
      usage?: { input_tokens?: number; output_tokens?: number };
    };

    const blocks = data.content ?? [];
    const toolCalls: ToolCall[] = blocks
      .filter((b) => b.type === 'tool_use')
      .map((b) => ({ id: b.id ?? '', name: b.name ?? '', arguments: b.input ?? {} }));
    return {
      content: blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join(''),
      toolCalls,
      usage: data.usage ? { inputTokens: data.usage.input_tokens ?? 0, outputTokens: data.usage.output_tokens ?? 0 } : undefined,
    };
  }
}
