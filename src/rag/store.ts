import { withTransaction, type Pool, type Queryable } from '../db';
import { chunkMarkdown } from './chunker';
import type { Embedder } from './embeddings';

export interface Passage {
  /** Citation label shown to the user, e.g. S1. */
  ref: string;
  id: number;
  section: string;
  content: string;
  score: number;
}

export function toVectorLiteral(vector: number[]): string {
  return `[${vector.map((x) => (Number.isFinite(x) ? x.toFixed(6) : '0')).join(',')}]`;
}

/** Re-indexes one policy document: chunk, embed and replace its passages in one transaction. */
export async function ingestPolicyDocument(pool: Pool, policyId: string, markdown: string, embedder: Embedder): Promise<number> {
  const chunks = chunkMarkdown(markdown);
  const vectors = await embedder.embed(chunks.map((c) => `${c.section}. ${c.content}`));
  return withTransaction(pool, async (client) => {
    await client.query('DELETE FROM policy_chunks WHERE policy_id = $1', [policyId]);
    for (let i = 0; i < chunks.length; i++) {
      await client.query(
        'INSERT INTO policy_chunks (policy_id, section, content, embedding) VALUES ($1, $2, $3, $4::vector)',
        [policyId, chunks[i].section, chunks[i].content, toVectorLiteral(vectors[i])],
      );
    }
    return chunks.length;
  });
}

/** Cosine-similarity search over one policy's passages using pgvector's <=> operator. */
export async function searchPolicy(
  db: Queryable,
  policyId: string,
  query: string,
  embedder: Embedder,
  limit = 3,
  minScore = 0.05,
): Promise<Passage[]> {
  const [queryVector] = await embedder.embed([query]);
  const { rows } = await db.query(
    `SELECT id, section, content, 1 - (embedding <=> $2::vector) AS score
       FROM policy_chunks
      WHERE policy_id = $1
      ORDER BY embedding <=> $2::vector
      LIMIT $3`,
    [policyId, toVectorLiteral(queryVector), limit],
  );
  return rows
    .filter((r) => Number(r.score) >= minScore)
    .map((r, i) => ({
      ref: `S${i + 1}`,
      id: Number(r.id),
      section: r.section,
      content: r.content,
      score: Number(Number(r.score).toFixed(4)),
    }));
}
