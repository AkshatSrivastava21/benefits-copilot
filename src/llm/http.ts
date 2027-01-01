import { LLMError } from './types';

export interface HttpOptions {
  attempts?: number;
  baseDelayMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 529]);
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * POSTs JSON with a per-attempt timeout and exponential backoff on rate limits, server errors
 * and network failures. Client errors (400, 401, 404 ...) fail fast.
 */
export async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  options: HttpOptions = {},
): Promise<unknown> {
  const attempts = options.attempts ?? 3;
  const baseDelay = options.baseDelayMs ?? 500;
  const doFetch = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: LLMError | undefined;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
    try {
      const response = await doFetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      if (response.ok) {
        try {
          return text ? JSON.parse(text) : {};
        } catch {
          throw new LLMError(`invalid JSON from ${url}`, response.status);
        }
      }
      const error = new LLMError(`HTTP ${response.status}: ${text.slice(0, 300)}`, response.status, RETRYABLE_STATUS.has(response.status));
      if (!error.retryable) throw error;
      lastError = error;
    } catch (error) {
      if (error instanceof LLMError && !error.retryable) throw error;
      lastError = error instanceof LLMError ? error : new LLMError(`request failed: ${(error as Error).message}`, undefined, true);
    } finally {
      clearTimeout(timer);
    }
    if (attempt < attempts) await sleep(baseDelay * 2 ** (attempt - 1));
  }
  throw lastError ?? new LLMError('request failed');
}
