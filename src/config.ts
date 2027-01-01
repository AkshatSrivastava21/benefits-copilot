export type LLMProvider = 'offline' | 'openai' | 'anthropic';
export type EmbeddingsProvider = 'local' | 'openai';

export interface LLMConfig {
  provider: LLMProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export interface EmbeddingsConfig {
  provider: EmbeddingsProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  dim: number;
}

export interface InsurerConfig {
  baseUrl: string;
  apiKey: string;
  webhookSecret: string;
}

export interface Config {
  port: number;
  databaseUrl: string;
  apiKey: string;
  opsApiKey: string;
  agentMaxSteps: number;
  llm: LLMConfig;
  embeddings: EmbeddingsConfig;
  insurer: InsurerConfig;
}

/** Treats unset and empty variables the same, so `KEY=` in .env falls back to the default. */
function read(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function int(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = read(env, name);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer (got "${raw}")`);
  return n;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const provider = (read(env, 'LLM_PROVIDER') ?? 'offline') as LLMProvider;
  if (!['offline', 'openai', 'anthropic'].includes(provider)) {
    throw new Error(`LLM_PROVIDER must be offline, openai or anthropic (got "${provider}")`);
  }
  const model = read(env, 'LLM_MODEL') ?? '';
  if (provider !== 'offline' && !model) throw new Error(`LLM_MODEL is required when LLM_PROVIDER=${provider}`);

  const embeddingsProvider = (read(env, 'EMBEDDINGS_PROVIDER') ?? 'local') as EmbeddingsProvider;
  if (!['local', 'openai'].includes(embeddingsProvider)) {
    throw new Error(`EMBEDDINGS_PROVIDER must be local or openai (got "${embeddingsProvider}")`);
  }
  const embeddingsModel = read(env, 'EMBEDDINGS_MODEL') ?? '';
  if (embeddingsProvider === 'openai' && !embeddingsModel) {
    throw new Error('EMBEDDINGS_MODEL is required when EMBEDDINGS_PROVIDER=openai');
  }

  return {
    port: int(env, 'PORT', 3000),
    databaseUrl: read(env, 'DATABASE_URL') ?? 'postgres://copilot:copilot@localhost:5432/copilot',
    apiKey: read(env, 'API_KEY') ?? 'dev-api-key',
    opsApiKey: read(env, 'OPS_API_KEY') ?? 'dev-ops-key',
    agentMaxSteps: int(env, 'AGENT_MAX_STEPS', 5),
    llm: {
      provider,
      baseUrl: read(env, 'LLM_BASE_URL') ?? (provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'),
      apiKey: read(env, 'LLM_API_KEY') ?? '',
      model,
      timeoutMs: int(env, 'LLM_TIMEOUT_MS', 30_000),
    },
    embeddings: {
      provider: embeddingsProvider,
      baseUrl: read(env, 'EMBEDDINGS_BASE_URL') ?? 'https://api.openai.com/v1',
      apiKey: read(env, 'EMBEDDINGS_API_KEY') ?? '',
      model: embeddingsModel,
      dim: int(env, 'EMBEDDING_DIM', 384),
    },
    insurer: {
      baseUrl: read(env, 'INSURER_BASE_URL') ?? 'http://localhost:4010',
      apiKey: read(env, 'INSURER_API_KEY') ?? 'dev-insurer-key',
      webhookSecret: read(env, 'INSURER_WEBHOOK_SECRET') ?? 'dev-webhook-secret',
    },
  };
}
