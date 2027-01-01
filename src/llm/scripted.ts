import type { CompletionRequest, CompletionResponse, LLMClient } from './types';

export type ScriptStep = CompletionResponse | ((request: CompletionRequest) => CompletionResponse);

/** Deterministic LLM for tests: returns scripted responses in order and records every request. */
export class ScriptedLLM implements LLMClient {
  readonly name = 'scripted';
  readonly requests: CompletionRequest[] = [];

  constructor(private readonly steps: ScriptStep[]) {}

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    this.requests.push(structuredClone(request));
    const step = this.steps.shift();
    if (!step) throw new Error('ScriptedLLM: no scripted response left');
    return typeof step === 'function' ? step(request) : step;
  }
}

export const reply = (content: string): CompletionResponse => ({ content, toolCalls: [] });

export const callTool = (name: string, args: unknown, id = `call_${name}`): CompletionResponse => ({
  content: '',
  toolCalls: [{ id, name, arguments: args }],
});
