import { createHmac, timingSafeEqual } from 'node:crypto';
import { NonRetryableError } from '../errors';

export interface InsurerClaimPayload {
  external_id: string;
  member_id: string;
  claim_type: string;
  hospital: string;
  admission_date: string;
  amount: number;
}

/**
 * Client for the insurer's (TPA's) claims API. Sends the claim id as the Idempotency-Key, so a
 * retried submission never creates a second claim on the insurer's side. Timeouts, 429 and 5xx
 * are thrown as plain errors (the job queue retries them); other 4xx are NonRetryableError.
 */
export class InsurerClient {
  constructor(
    private readonly options: { baseUrl: string; apiKey: string; timeoutMs?: number; fetchImpl?: typeof fetch },
  ) {}

  async submitClaim(payload: InsurerClaimPayload): Promise<{ insurer_ref: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 5000);
    let response: Response;
    try {
      response = await (this.options.fetchImpl ?? fetch)(`${this.options.baseUrl.replace(/\/+$/, '')}/v1/claims`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.options.apiKey,
          'idempotency-key': payload.external_id,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
    } catch (err) {
      throw new Error(`insurer unreachable: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
    const text = await response.text();
    if (response.status === 429 || response.status >= 500) throw new Error(`insurer returned ${response.status}: ${text.slice(0, 200)}`);
    if (!response.ok) throw new NonRetryableError(`insurer rejected the claim (${response.status}): ${text.slice(0, 200)}`);
    const data = JSON.parse(text) as { insurer_ref?: string };
    if (!data.insurer_ref) throw new NonRetryableError('insurer response has no insurer_ref');
    return { insurer_ref: data.insurer_ref };
  }
}

export function signWebhookBody(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

/** Constant-time check of the X-Signature header against an HMAC-SHA256 of the raw body. */
export function verifyWebhookSignature(secret: string, body: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = Buffer.from(signWebhookBody(secret, body));
  const received = Buffer.from(signature);
  return received.length === expected.length && timingSafeEqual(received, expected);
}
