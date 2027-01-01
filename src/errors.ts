/** A failure that retrying cannot fix (bad request, missing record); the job queue fails these at once. */
export class NonRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableError';
  }
}
