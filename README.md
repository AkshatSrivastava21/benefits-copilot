# Benefits Copilot

An AI copilot backend for employee health-insurance benefits.

Employees ask questions in plain language ("What is my room rent limit?", "Where is my claim CLM-24001?"). An **LLM agent with tool calling** answers by searching the policy document (**RAG over PostgreSQL + pgvector**), reading coverage limits and claim records, and it cites the policy passages it used. Claims sent as free text go through an **automated intake workflow**: the LLM extracts the claim, policy rules check it, and a durable job queue submits it to the insurer's API with retries, idempotency keys and signed decision webhooks. A second copilot drafts claim replies for the benefits team, for a human to review.

**Stack:** Node.js 22, TypeScript, Express 5, PostgreSQL 16 + pgvector, Zod, Vitest + Supertest, Docker Compose. Works with any OpenAI-compatible LLM API (OpenAI, Google Gemini, Groq, a local Ollama) or the Anthropic API.

## What it does

| Area | How |
| --- | --- |
| AI agent | A tool-calling loop (`src/agent/agent.ts`) with five tools: `search_policy_docs`, `get_coverage_limits`, `get_claim_status`, `list_my_claims`, `raise_support_ticket`. Arguments are validated with Zod, and the JSON Schema the model sees is generated from the same Zod schemas. Invalid calls are returned to the model so it can correct them. The loop is capped at `AGENT_MAX_STEPS`. |
| RAG | The policy Markdown is chunked by section (`src/rag/chunker.ts`), embedded and stored in a `vector` column with an HNSW index. Retrieval uses pgvector's cosine distance. Answers cite passages as `[S1]`, and the API returns the cited sections. |
| Automation workflow | `POST /claims/intake` turns a free-text claim into structured JSON with the LLM, validates it, checks the remaining sum insured and the required documents, and either holds the claim for missing documents or queues its submission to the insurer. |
| Job queue | A `jobs` table polled with `FOR UPDATE SKIP LOCKED`, so several workers can run safely. It retries with exponential backoff, fails fast on non-retryable errors, and writes a claim event when a job gives up. |
| Third-party integration | An insurer (TPA) REST client with timeouts and the claim id as `Idempotency-Key`, so retries never create duplicate claims. Decision webhooks are verified with HMAC-SHA256 over the raw body. |
| Ops copilot | `GET /copilot/claims/:id/draft` drafts a reply to the employee from the claim and the relevant policy passages, marked `requires_human_review`. |
| Guardrails | PII redaction (emails, PAN, 12-digit ID numbers, mobile numbers) before text reaches the model or the audit log. Every tool query is scoped to the signed-in employee, and another employee's claim looks like one that does not exist. Medical-advice questions are refused. A sources line is added when the model does not cite. |
| Evals | `npm run eval` runs `evals/cases.json` through the agent and scores tool choice, required and forbidden content, and citations. |

## Architecture

```mermaid
flowchart LR
  E[Employee app] -->|POST /agent/chat| API[Express API]
  API --> A[Agent loop]
  A <-->|tool calls| LLM[(LLM API)]
  A --> S[search_policy_docs] --> V[(PostgreSQL + pgvector)]
  A --> T[coverage, claim and ticket tools] --> DB[(PostgreSQL)]
  E -->|POST /claims/intake| API
  API --> X[LLM extraction + policy rules] --> DB
  DB --> Q[jobs table] --> W[Worker: SKIP LOCKED, backoff]
  W -->|Idempotency-Key| INS[Insurer API]
  INS -->|HMAC-signed webhook| API
  OPS[Benefits team] -->|GET /copilot/claims/:id/draft| API
```

## Run it locally

You need Node.js 22+ and PostgreSQL 16 with the pgvector extension.

```bash
npm install
cp .env.example .env
createdb copilot
psql -d copilot -c 'CREATE EXTENSION IF NOT EXISTS vector'   # needs a superuser once
npm run db:setup        # schema, sample policy, employees and claims; indexes the policy document

npm run mock:insurer    # terminal 1: mock insurer API on :4010
npm run dev             # terminal 2: API on :3000
npm run worker          # terminal 3: job worker
```

Or run everything in containers: `docker compose up --build` starts PostgreSQL with pgvector, the API, the worker and the mock insurer.

### Use a real LLM

With the default `LLM_PROVIDER=offline`, a keyword router stands in for the model so the project runs without an API key. **It is not a language model.** For real agent behaviour, set these in `.env` and pick a model that supports tool calling:

| Provider | `LLM_PROVIDER` | `LLM_BASE_URL` |
| --- | --- | --- |
| Google Gemini (free tier) | `openai` | `https://generativelanguage.googleapis.com/v1beta/openai` |
| Groq | `openai` | `https://api.groq.com/openai/v1` |
| OpenAI | `openai` | leave empty |
| Ollama (local) | `openai` | `http://localhost:11434/v1` |
| Anthropic | `anthropic` | leave empty |

Also set `LLM_MODEL` and `LLM_API_KEY` (Ollama needs no key). For semantic retrieval, set `EMBEDDINGS_PROVIDER=openai` with an embeddings endpoint and model, make `EMBEDDING_DIM` match it, and run `npm run db:setup` again.

## Try the API

```bash
H='-H content-type:application/json -H x-api-key:dev-api-key'

# Ask the agent
curl -s $H -H 'x-employee-id: EMP-1001' localhost:3000/agent/chat \
  -d '{"question":"What is the room rent limit per day?"}'

# Submit a claim as free text (change the date to a recent one)
curl -s $H -H 'x-employee-id: EMP-1001' -H 'idempotency-key: demo-1' localhost:3000/claims/intake \
  -d '{"text":"Reimbursement for Lakeview Hospital, admitted 2026-12-28, paid Rs 36,500. Attached: discharge summary, final bill, payment receipt, prescription, lab report, cancelled cheque."}'

# Read it back after the worker submits it to the insurer
curl -s -H 'x-api-key: dev-api-key' -H 'x-employee-id: EMP-1001' localhost:3000/claims/CLM-25001

# Send the insurer's signed decision
npx tsx scripts/mock-insurer.ts decide INS-000001 APPROVED

# Draft a reply for the benefits team
curl -s -H 'x-api-key: dev-ops-key' localhost:3000/copilot/claims/CLM-25001/draft
```

A recorded run of these steps is in [docs/demo.md](docs/demo.md).

## Tests and evals

```bash
npm test          # Vitest
npm run typecheck
npm run eval      # agent evals with the configured LLM_PROVIDER
```

The tests cover the chunker, embeddings, guardrails, claim rules and config; both LLM adapters against mocked HTTP (request mapping, retries on 503, no retry on 401); retrieval against a real pgvector database; the agent loop with a scripted LLM (tool results fed back, schema errors, authorization, max steps, redaction); the workflow against a mock insurer server (retries with backoff, idempotency, non-retryable failures, give-up after max attempts); and the HTTP API with Supertest (auth, validation, signed webhooks, the ops draft). They need a PostgreSQL database with pgvector at `TEST_DATABASE_URL` (default `postgres://copilot:copilot@localhost:5432/copilot_test`).

## Design notes

- **One schema, two uses.** Each tool's Zod schema validates the model's arguments and generates the JSON Schema sent to the model (`z.toJSONSchema`), so the two cannot drift apart.
- **Authorization in the data layer.** Tools only query the signed-in employee's rows, so a prompt cannot talk the agent into reading someone else's claim.
- **Idempotency at both ends.** The intake `Idempotency-Key` (scoped per employee, unique index, `ON CONFLICT DO NOTHING`) stops duplicate claims from client retries; the claim id as the insurer's `Idempotency-Key` stops duplicates from worker retries.
- **Webhooks.** HMAC-SHA256 over the raw body with a constant-time compare. A repeated delivery is a no-op, and a conflicting decision returns 409.
- **Local embeddings.** Feature hashing of words and word pairs keeps the project runnable offline. It is lexical, which works for a short policy document. Swap in an embeddings API for semantic search.

## Limitations

- The policy, employees and claims are fictional sample data.
- Authentication is represented by an API key plus an employee id header, as if set by an auth gateway.
- One policy per employee, no document upload, and the insurer API is a local mock.
- The offline router is not a model; evals are meaningful only with a real provider.

## Project layout

```
src/
  agent/        agent loop, tools, prompts, guardrails
  llm/          OpenAI-compatible and Anthropic clients, offline router, scripted test LLM
  rag/          chunker, embeddings, pgvector store
  workflows/    claim intake, job queue, insurer jobs, worker
  integrations/ insurer client, webhook signing, mock insurer
  copilot/      ops reply drafts
  app.ts        HTTP routes
db/schema.sql   tables, pgvector index, job queue
data/           sample policy document and seed data
evals/          eval cases and runner
tests/          Vitest suites
```

## License

MIT
