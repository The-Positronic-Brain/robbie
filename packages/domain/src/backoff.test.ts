import { describe, expect, it } from 'vitest';
import { backoffDelayMs, isDeadLettered } from './backoff.js';

describe('backoffDelayMs', () => {
  it('grows with the attempt number', () => {
    const early = backoffDelayMs(1, { jitter: 0 });
    const later = backoffDelayMs(4, { jitter: 0 });
    expect(later).toBeGreaterThan(early);
  });

  it('never exceeds the ceiling', () => {
    expect(backoffDelayMs(50, { maxMs: 10_000, jitter: 0 })).toBe(10_000);
  });

  it('is never negative even with maximum jitter', () => {
    for (let i = 0; i < 200; i++) {
      expect(backoffDelayMs(1, { jitter: 1 })).toBeGreaterThanOrEqual(0);
    }
  });

  it('spreads retries so simultaneous failures do not retry in lockstep', () => {
    const delays = new Set(Array.from({ length: 50 }, () => backoffDelayMs(3)));
    expect(delays.size).toBeGreaterThan(1);
  });
});

describe('isDeadLettered', () => {
  it('is true once attempts reach the maximum', () => {
    expect(isDeadLettered(5, 5)).toBe(true);
    expect(isDeadLettered(4, 5)).toBe(false);
  });
});
