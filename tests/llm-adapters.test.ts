import { describe, expect, it, vi } from 'vitest';
import { AnthropicLLM, toAnthropicPayload } from '../src/llm/anthropic';
import { OpenAICompatibleLLM } from '../src/llm/openai';
import type { Message, ToolSpec } from '../src/llm/types';

const tool: ToolSpec = {
  name: 'get_claim_status',
  description: 'Get a claim',
  parameters: { type: 'object', properties: { claim_id: { type: 'string' } }, required: ['claim_id'] },
};

const conversation: Message[] = [
  { role: 'system', content: 'You are helpful.' },
  { role: 'user', content: 'Status of CLM-24001?' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'get_claim_status', arguments: { claim_id: 'CLM-24001' } }] },
  { role: 'tool', toolCallId: 'c1', toolName: 'get_claim_status', content: '{"status":"UNDER_REVIEW"}' },
];

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type FetchCall = [string, RequestInit];

describe('OpenAI-compatible adapter', () => {
  it('sends tools and tool results in Chat Completions format and parses tool calls', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: 'c2', type: 'function', function: { name: 'get_claim_status', arguments: '{"claim_id":"CLM-24002"}' } }],
            },
          },
        ],
        usage: { prompt_tokens: 50, completion_tokens: 9 },
      }),
    );
    const llm = new OpenAICompatibleLLM({
      baseUrl: 'https://llm.test/v1/',
      apiKey: 'secret',
      model: 'test-model',
      http: { fetchImpl: fetchImpl as unknown as typeof fetch },
    });

    const result = await llm.complete({ messages: conversation, tools: [tool] });

    const [url, init] = (fetchImpl.mock.calls as unknown as FetchCall[])[0];
    expect(url).toBe('https://llm.test/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer secret');
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe('test-model');
    expect(body.tools[0]).toEqual({ type: 'function', function: { name: 'get_claim_status', description: 'Get a claim', parameters: tool.parameters } });
    expect(body.messages[2].tool_calls[0].function.arguments).toBe('{"claim_id":"CLM-24001"}');
    expect(body.messages[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '{"status":"UNDER_REVIEW"}' });
    expect(result.toolCalls).toEqual([{ id: 'c2', name: 'get_claim_status', arguments: { claim_id: 'CLM-24002' } }]);
    expect(result.usage).toEqual({ inputTokens: 50, outputTokens: 9 });
  });

  it('retries a 503 with backoff, then succeeds', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(503, { error: 'busy' }))
      .mockResolvedValueOnce(jsonResponse(200, { choices: [{ message: { content: 'ok' } }] }));
    const sleep = vi.fn(async () => {});
    const llm = new OpenAICompatibleLLM({ baseUrl: 'https://llm.test/v1', apiKey: '', model: 'm', http: { fetchImpl, sleep, baseDelayMs: 10 } });

    const result = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });

    expect(result.content).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(10);
  });

  it('fails fast on a 401 without retrying', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(401, { error: 'bad key' }));
    const llm = new OpenAICompatibleLLM({ baseUrl: 'https://llm.test/v1', apiKey: 'x', model: 'm', http: { fetchImpl: fetchImpl as unknown as typeof fetch } });
    await expect(llm.complete({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/HTTP 401/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('marks unparseable tool arguments instead of throwing', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { choices: [{ message: { tool_calls: [{ id: 'c3', type: 'function', function: { name: 'x', arguments: '{oops' } }] } }] }),
    );
    const llm = new OpenAICompatibleLLM({ baseUrl: 'https://llm.test/v1', apiKey: '', model: 'm', http: { fetchImpl: fetchImpl as unknown as typeof fetch } });
    const result = await llm.complete({ messages: [{ role: 'user', content: 'hi' }] });
    expect(result.toolCalls[0].arguments).toEqual({ __invalid_json: '{oops' });
  });
});

describe('Anthropic adapter', () => {
  it('moves system text to the top level and groups tool results into one user turn', () => {
    const payload = toAnthropicPayload([...conversation, { role: 'tool', toolCallId: 'c9', content: '{}' }]);
    expect(payload.system).toBe('You are helpful.');
    expect(payload.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(payload.messages[1].content).toEqual([{ type: 'tool_use', id: 'c1', name: 'get_claim_status', input: { claim_id: 'CLM-24001' } }]);
    expect(payload.messages[2].content).toEqual([
      { type: 'tool_result', tool_use_id: 'c1', content: '{"status":"UNDER_REVIEW"}' },
      { type: 'tool_result', tool_use_id: 'c9', content: '{}' },
    ]);
  });

  it('sends the Messages API request and parses text and tool_use blocks', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, {
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool_use', id: 'tu1', name: 'get_claim_status', input: { claim_id: 'CLM-24001' } },
        ],
        usage: { input_tokens: 12, output_tokens: 7 },
      }),
    );
    const llm = new AnthropicLLM({ baseUrl: 'https://anthropic.test', apiKey: 'key', model: 'test-model', http: { fetchImpl: fetchImpl as unknown as typeof fetch } });

    const result = await llm.complete({ messages: conversation.slice(0, 2), tools: [tool] });

    const [url, init] = (fetchImpl.mock.calls as unknown as FetchCall[])[0];
    expect(url).toBe('https://anthropic.test/v1/messages');
    expect(init.headers).toMatchObject({ 'x-api-key': 'key', 'anthropic-version': '2023-06-01' });
    const body = JSON.parse(String(init.body));
    expect(body.system).toBe('You are helpful.');
    expect(body.tools[0]).toEqual({ name: 'get_claim_status', description: 'Get a claim', input_schema: tool.parameters });
    expect(result).toEqual({
      content: 'Checking.',
      toolCalls: [{ id: 'tu1', name: 'get_claim_status', arguments: { claim_id: 'CLM-24001' } }],
      usage: { inputTokens: 12, outputTokens: 7 },
    });
  });
});
