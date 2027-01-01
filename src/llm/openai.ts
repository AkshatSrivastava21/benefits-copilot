import { postJson, type HttpOptions } from './http';
import { LLMError, type CompletionRequest, type CompletionResponse, type LLMClient, type Message, type ToolCall } from './types';

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export function toOpenAIMessages(messages: Message[]): Array<Record<string, unknown>> {
  return messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
        })),
      };
    }
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    return { role: m.role, content: m.content };
  });
}

export function parseToolArguments(raw: string | undefined): unknown {
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { __invalid_json: raw };
  }
}

/**
 * Client for any OpenAI-compatible Chat Completions API with function calling:
 * OpenAI, Google Gemini's OpenAI endpoint, Groq, or a local Ollama server.
 */
export class OpenAICompatibleLLM implements LLMClient {
  readonly name = 'openai-compatible';

  constructor(
    private readonly options: { baseUrl: string; apiKey: string; model: string; timeoutMs?: number; http?: HttpOptions },
  ) {}

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    const body: Record<string, unknown> = {
      model: this.options.model,
      messages: toOpenAIMessages(request.messages),
      temperature: request.temperature ?? 0,
    };
    if (request.maxTokens) body.max_tokens = request.maxTokens;
    if (request.tools?.length) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    if (request.json) body.response_format = { type: 'json_object' };

    const headers: Record<string, string> = {};
    if (this.options.apiKey) headers.authorization = `Bearer ${this.options.apiKey}`;
    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/chat/completions`;
    const data = (await postJson(url, body, headers, { timeoutMs: this.options.timeoutMs, ...this.options.http })) as {
      choices?: Array<{ message?: { content?: string | null; tool_calls?: OpenAIToolCall[] } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const message = data.choices?.[0]?.message;
    if (!message) throw new LLMError('malformed response: missing choices[0].message');
    const toolCalls: ToolCall[] = (message.tool_calls ?? []).map((c) => ({
      id: c.id,
      name: c.function.name,
      arguments: parseToolArguments(c.function.arguments),
    }));
    return {
      content: message.content ?? '',
      toolCalls,
      usage: data.usage
        ? { inputTokens: data.usage.prompt_tokens ?? 0, outputTokens: data.usage.completion_tokens ?? 0 }
        : undefined,
    };
  }
}
