import express, { type NextFunction, type Request, type Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { runAgent } from './agent/agent';
import type { Employee } from './agent/types';
import type { Config } from './config';
import { draftClaimReply } from './copilot/draftReply';
import { getEmployee } from './data';
import type { Pool } from './db';
import { verifyWebhookSignature } from './integrations/insurer';
import type { LLMClient } from './llm/types';
import type { Embedder } from './rag/embeddings';
import { CLAIM_COLUMNS, intakeClaim } from './workflows/claimIntake';
import { applyInsurerDecision, InsurerDecisionSchema } from './workflows/claimJobs';

export interface AppDeps {
  pool: Pool;
  llm: LLMClient;
  embedder: Embedder;
  config: Pick<Config, 'apiKey' | 'opsApiKey' | 'agentMaxSteps' | 'insurer'>;
}

const ChatBody = z.object({ question: z.string().trim().min(2).max(1000) });
const IntakeBody = z.object({ text: z.string().trim().min(20).max(5000) });

function safeEqual(received: string | undefined, expected: string): boolean {
  if (!received) return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createApp(deps: AppDeps) {
  const app = express();
  app.disable('x-powered-by');

  // The insurer signs the raw bytes, so this route verifies the HMAC before parsing JSON.
  app.post('/webhooks/insurer', express.raw({ type: 'application/json', limit: '64kb' }), async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    if (!verifyWebhookSignature(deps.config.insurer.webhookSecret, raw, req.get('x-signature'))) {
      res.status(401).json({ error: 'invalid_signature' });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      res.status(400).json({ error: 'invalid_json' });
      return;
    }
    const outcome = await applyInsurerDecision(deps.pool, InsurerDecisionSchema.parse(body));
    if (outcome === 'not_found') res.status(404).json({ error: 'not_found' });
    else if (outcome === 'conflict') res.status(409).json({ error: 'claim_not_under_review' });
    else res.status(204).end();
  });

  app.use(express.json({ limit: '64kb' }));

  app.get('/health', async (_req, res) => {
    await deps.pool.query('SELECT 1');
    res.json({ ok: true, llm: deps.llm.name, embeddings: deps.embedder.name });
  });

  // Employee requests arrive through the company's auth gateway, represented here by an API key
  // plus the employee id header. Every handler below is scoped to that employee.
  const employeeAuth = async (req: Request, res: Response, next: NextFunction) => {
    if (!safeEqual(req.get('x-api-key'), deps.config.apiKey)) {
      res.status(401).json({ error: 'invalid_api_key' });
      return;
    }
    const employee = await getEmployee(deps.pool, req.get('x-employee-id') ?? '');
    if (!employee) {
      res.status(401).json({ error: 'unknown_employee' });
      return;
    }
    res.locals.employee = employee;
    next();
  };

  const opsAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!safeEqual(req.get('x-api-key'), deps.config.opsApiKey)) {
      res.status(401).json({ error: 'invalid_api_key' });
      return;
    }
    next();
  };

  app.post('/agent/chat', employeeAuth, async (req, res) => {
    const { question } = ChatBody.parse(req.body);
    const result = await runAgent(
      { pool: deps.pool, llm: deps.llm, embedder: deps.embedder, maxSteps: deps.config.agentMaxSteps },
      res.locals.employee as Employee,
      question,
    );
    res.json(result);
  });

  app.post('/claims/intake', employeeAuth, async (req, res) => {
    const key = req.get('idempotency-key')?.trim();
    if (!key || key.length > 100) {
      res.status(400).json({ error: 'idempotency_key_required' });
      return;
    }
    const { text } = IntakeBody.parse(req.body);
    const outcome = await intakeClaim({ pool: deps.pool, llm: deps.llm }, res.locals.employee as Employee, text, key);
    if (outcome.kind === 'rejected') {
      res.status(422).json({ error: 'extraction_failed', issues: outcome.issues });
      return;
    }
    res.status(outcome.kind === 'replayed' ? 200 : 201).json(outcome.claim);
  });

  app.get('/claims/:id', employeeAuth, async (req, res) => {
    const employee = res.locals.employee as Employee;
    const { rows } = await deps.pool.query(`SELECT ${CLAIM_COLUMNS} FROM claims WHERE id = $1 AND employee_id = $2`, [
      String(req.params.id).toUpperCase(),
      employee.id,
    ]);
    if (!rows[0]) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const events = await deps.pool.query('SELECT event, detail, created_at FROM claim_events WHERE claim_id = $1 ORDER BY id', [rows[0].id]);
    res.json({ ...rows[0], events: events.rows });
  });

  app.get('/copilot/claims/:id/draft', opsAuth, async (req, res) => {
    const draft = await draftClaimReply({ pool: deps.pool, llm: deps.llm, embedder: deps.embedder }, String(req.params.id).toUpperCase());
    if (!draft) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.json(draft);
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof z.ZodError) {
      res.status(422).json({
        error: 'validation_error',
        issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
      return;
    }
    if ((error as { type?: string })?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'invalid_json' });
      return;
    }
    console.error(error);
    res.status(500).json({ error: 'internal_error' });
  });

  return app;
}
