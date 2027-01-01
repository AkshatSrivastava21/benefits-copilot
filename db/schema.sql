-- Benefits Copilot schema. {{EMBEDDING_DIM}} is replaced with EMBEDDING_DIM when applied.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS policies (
  id                          TEXT PRIMARY KEY,
  name                        TEXT NOT NULL,
  sum_insured                 INTEGER NOT NULL CHECK (sum_insured > 0),
  room_rent_limit             INTEGER NOT NULL CHECK (room_rent_limit > 0),
  maternity_limit             INTEGER NOT NULL DEFAULT 0 CHECK (maternity_limit >= 0),
  reimbursement_window_days   INTEGER NOT NULL DEFAULT 30 CHECK (reimbursement_window_days > 0)
);

CREATE TABLE IF NOT EXISTS employees (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  email       TEXT NOT NULL UNIQUE,
  policy_id   TEXT NOT NULL REFERENCES policies(id)
);

CREATE SEQUENCE IF NOT EXISTS claim_seq START 25001;

CREATE TABLE IF NOT EXISTS claims (
  id                  TEXT PRIMARY KEY,
  employee_id         TEXT NOT NULL REFERENCES employees(id),
  claim_type          TEXT NOT NULL CHECK (claim_type IN ('CASHLESS', 'REIMBURSEMENT')),
  hospital            TEXT NOT NULL,
  admission_date      DATE NOT NULL,
  amount              INTEGER NOT NULL CHECK (amount > 0),
  status              TEXT NOT NULL CHECK (status IN ('DOCUMENTS_PENDING', 'SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED')),
  missing_documents   TEXT[] NOT NULL DEFAULT '{}',
  flags               TEXT[] NOT NULL DEFAULT '{}',
  insurer_ref         TEXT UNIQUE,
  source_text         TEXT,
  idempotency_key     TEXT UNIQUE,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claims_employee_idx ON claims (employee_id, created_at DESC);

CREATE TABLE IF NOT EXISTS claim_events (
  id          BIGSERIAL PRIMARY KEY,
  claim_id    TEXT NOT NULL REFERENCES claims(id),
  event       TEXT NOT NULL,
  detail      JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS claim_events_claim_idx ON claim_events (claim_id, id);

-- Policy documents split into passages, with one embedding per passage (pgvector).
CREATE TABLE IF NOT EXISTS policy_chunks (
  id          BIGSERIAL PRIMARY KEY,
  policy_id   TEXT NOT NULL REFERENCES policies(id),
  section     TEXT NOT NULL,
  content     TEXT NOT NULL,
  embedding   vector({{EMBEDDING_DIM}}) NOT NULL
);
CREATE INDEX IF NOT EXISTS policy_chunks_embedding_idx
  ON policy_chunks USING hnsw (embedding vector_cosine_ops);

-- Durable job queue for workflow steps; workers claim rows with FOR UPDATE SKIP LOCKED.
CREATE TABLE IF NOT EXISTS jobs (
  id            BIGSERIAL PRIMARY KEY,
  kind          TEXT NOT NULL,
  payload       JSONB NOT NULL,
  status        TEXT NOT NULL DEFAULT 'QUEUED' CHECK (status IN ('QUEUED', 'RUNNING', 'DONE', 'FAILED')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  max_attempts  INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  run_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error    TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS jobs_ready_idx ON jobs (status, run_at);

CREATE TABLE IF NOT EXISTS tickets (
  id            BIGSERIAL PRIMARY KEY,
  employee_id   TEXT NOT NULL REFERENCES employees(id),
  summary       TEXT NOT NULL,
  priority      TEXT NOT NULL CHECK (priority IN ('LOW', 'NORMAL', 'HIGH')),
  status        TEXT NOT NULL DEFAULT 'OPEN',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Audit log of every agent run: the redacted question, the answer and each tool call.
CREATE TABLE IF NOT EXISTS agent_runs (
  id              BIGSERIAL PRIMARY KEY,
  employee_id     TEXT NOT NULL,
  question        TEXT NOT NULL,
  answer          TEXT NOT NULL,
  tool_calls      JSONB NOT NULL DEFAULT '[]',
  steps           INTEGER NOT NULL,
  stopped_reason  TEXT NOT NULL,
  latency_ms      INTEGER NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
