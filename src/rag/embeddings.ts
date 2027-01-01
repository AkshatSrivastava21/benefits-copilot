import type { EmbeddingsConfig } from '../config';
import { postJson } from '../llm/http';

export interface Embedder {
  readonly name: string;
  readonly dim: number;
  embed(texts: string[]): Promise<number[][]>;
}

const STOPWORDS = new Set(
  'a an and are as at be by can do does for from how i if in is it me my of on or our per the their this to under up we what when where which who will with you your'.split(' '),
);

function stem(token: string): string {
  if (token.length > 6 && token.endsWith('age')) return token.slice(0, -3); // coverage -> cover
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 5 && token.endsWith('ing')) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith('ed')) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return token;
}

export function tokenize(text: string): string[] {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return words.filter((w) => w.length > 1 && !STOPWORDS.has(w)).map(stem);
}

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Local embeddings by feature hashing: unigrams and bigrams hashed into `dim` buckets with a
 * signed, sublinear term weight, then L2-normalised. Lexical rather than semantic, but free,
 * deterministic and fast; switch EMBEDDINGS_PROVIDER to openai for semantic vectors.
 */
export class HashingEmbedder implements Embedder {
  readonly name = 'local-hashing';

  constructor(readonly dim = 384) {}

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.embedOne(t));
  }

  embedOne(text: string): number[] {
    const vector = new Array<number>(this.dim).fill(0);
    const tokens = tokenize(text);
    const features = [...tokens, ...tokens.slice(1).map((t, i) => `${tokens[i]}_${t}`)];
    const counts = new Map<string, number>();
    for (const f of features) counts.set(f, (counts.get(f) ?? 0) + 1);
    for (const [feature, count] of counts) {
      const sign = fnv1a(`${feature}#`) & 1 ? -1 : 1;
      vector[fnv1a(feature) % this.dim] += sign * (1 + Math.log(count));
    }
    let norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
    if (norm === 0) {
      vector[0] = 1; // pgvector cannot take the cosine distance of a zero vector
      norm = 1;
    }
    return vector.map((x) => x / norm);
  }
}

/** Any OpenAI-compatible /embeddings endpoint; must return exactly `dim` values per text. */
export class OpenAICompatibleEmbedder implements Embedder {
  readonly name = 'openai-compatible';
  readonly dim: number;

  constructor(private readonly config: Pick<EmbeddingsConfig, 'baseUrl' | 'apiKey' | 'model' | 'dim'>) {
    this.dim = config.dim;
  }

  async embed(texts: string[]): Promise<number[][]> {
    const headers: Record<string, string> = {};
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`;
    const data = (await postJson(
      `${this.config.baseUrl.replace(/\/+$/, '')}/embeddings`,
      { model: this.config.model, input: texts, dimensions: this.dim },
      headers,
    )) as { data?: Array<{ index: number; embedding: number[] }> };
    const rows = [...(data.data ?? [])].sort((a, b) => a.index - b.index).map((d) => d.embedding);
    if (rows.length !== texts.length) throw new Error(`expected ${texts.length} embeddings, got ${rows.length}`);
    const wrong = rows.find((r) => r.length !== this.dim);
    if (wrong) throw new Error(`embedding has ${wrong.length} values but EMBEDDING_DIM is ${this.dim}`);
    return rows;
  }
}

export function createEmbedder(config: EmbeddingsConfig): Embedder {
  return config.provider === 'openai' ? new OpenAICompatibleEmbedder(config) : new HashingEmbedder(config.dim);
}
