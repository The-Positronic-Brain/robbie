/**
 * A fixed-window counter for the unauthenticated device-auth surface (spec §19.2).
 *
 * In-process and in-memory, which is exactly right for the deployment profiles this targets
 * (§21.1 and §21.2 run one brain-api) and exactly wrong for §21.3's replicated VPS. It is
 * isolated here for the same reason `Broadcaster` is: when that profile arrives, this is the
 * one file that grows a shared backend, and no route changes.
 *
 * What it protects is narrow and worth naming. Enrollment codes and challenge nonces both have
 * enough entropy that guessing is not the threat; the threat is a caller that discovers device
 * ids by timing, or simply floods the endpoint that writes a row per call. A window per key,
 * evicted lazily, answers both without a background timer.
 */

interface Window {
  count: number;
  resetAt: number;
}

export class RateLimiter {
  readonly #windows = new Map<string, Window>();
  readonly #limit: number;
  readonly #windowMs: number;

  constructor(options: { limit: number; windowSeconds: number }) {
    this.#limit = options.limit;
    this.#windowMs = options.windowSeconds * 1000;
  }

  /** @returns seconds to wait when the caller is over budget, or null when it may proceed. */
  check(key: string, now: number = Date.now()): number | null {
    // Bounded without a sweeper: every call clears what it walks past, and a map that grows
    // only through calls is emptied by the same calls.
    if (this.#windows.size > 10_000) {
      for (const [k, window] of this.#windows) {
        if (window.resetAt <= now) this.#windows.delete(k);
      }
    }

    const existing = this.#windows.get(key);
    if (!existing || existing.resetAt <= now) {
      this.#windows.set(key, { count: 1, resetAt: now + this.#windowMs });
      return null;
    }

    existing.count += 1;
    if (existing.count > this.#limit) {
      return Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    }
    return null;
  }

  /** How many times a key has been counted in its current window. */
  count(key: string, now: number = Date.now()): number {
    const window = this.#windows.get(key);
    return window && window.resetAt > now ? window.count : 0;
  }

  /** Takes one back, for an attempt that was never made. */
  refund(key: string): void {
    const window = this.#windows.get(key);
    if (window && window.count > 0) window.count -= 1;
  }

  /** Forgets a key, for a caller that has just proved who it is. */
  reset(key: string): void {
    this.#windows.delete(key);
  }
}
