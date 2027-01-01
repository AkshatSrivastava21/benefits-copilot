export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  /** Parsed JSON arguments. Unparseable model output arrives as { __invalid_json: raw }. */
  arguments: unknown;
}

export interface Message {
  role: Role;
  content: string;
  /** Set on assistant messages that request tool calls. */
  toolCalls?: ToolCall[];
  /** Set on tool messages: which call this result answers. */
  toolCallId?: string;
  toolName?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
}

export interface CompletionRequest {
  messages: Message[];
  tools?: ToolSpec[];
  temperature?: number;
  maxTokens?: number;
  /** Ask the model for a single JSON object. */
  json?: boolean;
}

export interface CompletionResponse {
  content: string;
  toolCalls: ToolCall[];
  usage?: { inputTokens: number; outputTokens: number };
}

export interface LLMClient {
  readonly name: string;
  complete(request: CompletionRequest): Promise<CompletionResponse>;
}

export class LLMError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'LLMError';
  }
}
