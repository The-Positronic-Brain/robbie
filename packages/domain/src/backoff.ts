/**
 * Retry scheduling for the job queue (spec §15.4: attempts, exponential backoff,
 * dead-letter state).
 */

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  jitter?: number;
}

/**
 * Exponential backoff with proportional jitter.
 *
 * The jitter matters more than the exponent: without it, a batch of jobs that fail together
 * — which is the normal case, since they usually fail for the same reason — retries in
 * lockstep forever, hammering whatever just recovered. Spreading each delay across a window
 * breaks the convoy.
 */
export function backoffDelayMs(attempt: number, options: BackoffOptions = {}): number {
  const { baseMs = 1_000, maxMs = 5 * 60_000, jitter = 0.25 } = options;
  const exponential = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  const spread = exponential * jitter;
  const delta = (Math.random() * 2 - 1) * spread;
  return Math.max(0, Math.round(exponential + delta));
}

/** Spec §15.4 — a job that exhausts its attempts moves to dead-letter, it is not retried forever. */
export function isDeadLettered(attempts: number, maxAttempts: number): boolean {
  return attempts >= maxAttempts;
}
