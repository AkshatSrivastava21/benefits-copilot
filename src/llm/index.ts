import type { LLMConfig } from '../config';
import { AnthropicLLM } from './anthropic';
import { OfflineLLM } from './offline';
import { OpenAICompatibleLLM } from './openai';
import type { LLMClient } from './types';

export function createLLM(config: LLMConfig): LLMClient {
  switch (config.provider) {
    case 'openai':
      return new OpenAICompatibleLLM(config);
    case 'anthropic':
      return new AnthropicLLM(config);
    case 'offline':
      return new OfflineLLM();
  }
}
