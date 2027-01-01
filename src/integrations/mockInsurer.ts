import express from 'express';

export interface MockInsurerOptions {
  apiKey: string;
  /** Answer the first N submissions with 503, to exercise retries. */
  failFirst?: number;
  /** Reject every submission with 400, to exercise non-retryable failures. */
  rejectAll?: boolean;
}

export interface ReceivedRequest {
  idempotencyKey: string | undefined;
  body: Record<string, unknown>;
}

/** A stand-in for an insurer's claims API, used by the tests and the local demo. */
export function createMockInsurer(options: MockInsurerOptions) {
  const app = express();
  app.use(express.json());
  const refsByKey = new Map<string, string>();
  const received: ReceivedRequest[] = [];
  let calls = 0;

  app.post('/v1/claims', (req, res) => {
    calls++;
    received.push({ idempotencyKey: req.get('idempotency-key'), body: req.body });
    if (req.get('x-api-key') !== options.apiKey) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    if (options.rejectAll) {
      res.status(400).json({ error: 'member_not_found' });
      return;
    }
    if (calls <= (options.failFirst ?? 0)) {
      res.status(503).json({ error: 'temporarily_unavailable' });
      return;
    }
    const key = req.get('idempotency-key');
    if (!key) {
      res.status(400).json({ error: 'idempotency_key_required' });
      return;
    }
    let ref = refsByKey.get(key);
    if (!ref) {
      ref = `INS-${String(refsByKey.size + 1).padStart(6, '0')}`;
      refsByKey.set(key, ref);
    }
    res.status(201).json({ insurer_ref: ref, received_at: new Date().toISOString() });
  });

  return { app, stats: () => ({ calls, received, uniqueClaims: refsByKey.size }) };
}
