import { describe, expect, it } from 'vitest';
import { RateLimiter } from './rate-limit.js';

/**
 * The fixed window on the unauthenticated device-auth surface (spec §19.2).
 *
 * Worth its own tests because the failure it guards against is subtle in both directions: too
 * loose and the endpoint is a free way to make the server write rows, too tight and it locks
 * out a household behind one address that is doing nothing wrong.
 */
describe('rate limiter', () => {
  it('allows exactly the stated budget, then refuses', () => {
    const limiter = new RateLimiter({ limit: 3, windowSeconds: 60 });
    expect(limiter.check('a', 0)).toBeNull();
    expect(limiter.check('a', 1)).toBeNull();
    expect(limiter.check('a', 2)).toBeNull();
    expect(limiter.check('a', 3)).not.toBeNull();
  });

  it('tells the caller how long to wait, in whole seconds', () => {
    const limiter = new RateLimiter({ limit: 1, windowSeconds: 60 });
    limiter.check('a', 0);
    // Never zero: "retry after 0 seconds" invites an immediate retry that is also refused.
    expect(limiter.check('a', 59_500)).toBe(1);
    expect(limiter.check('a', 10_000)).toBe(50);
  });

  it('keys are independent — one caller cannot exhaust another’s budget', () => {
    const limiter = new RateLimiter({ limit: 1, windowSeconds: 60 });
    expect(limiter.check('a', 0)).toBeNull();
    expect(limiter.check('b', 0)).toBeNull();
    expect(limiter.check('a', 0)).not.toBeNull();
  });

  it('opens a fresh window once the old one has passed', () => {
    const limiter = new RateLimiter({ limit: 1, windowSeconds: 60 });
    expect(limiter.check('a', 0)).toBeNull();
    expect(limiter.check('a', 30_000)).not.toBeNull();
    expect(limiter.check('a', 60_000)).toBeNull();
  });
});
