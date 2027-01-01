import { createApp } from './app';
import { loadConfig } from './config';
import { createPool } from './db';
import { createLLM } from './llm';
import { createEmbedder } from './rag/embeddings';

const config = loadConfig();
const pool = createPool(config.databaseUrl);
const app = createApp({ pool, llm: createLLM(config.llm), embedder: createEmbedder(config.embeddings), config });

app.listen(config.port, () => {
  console.log(
    `Benefits Copilot API on :${config.port} (llm: ${config.llm.provider}, embeddings: ${config.embeddings.provider})`,
  );
});
