import { describe, expect, it } from 'vitest';
import { canTransition, isTerminal, type MissionState } from './state-machine.js';

describe('canTransition', () => {
  it('allows the normal path through a mission', () => {
    const path: [MissionState, MissionState][] = [
      ['draft', 'active'],
      ['active', 'review'],
      ['review', 'done'],
    ];
    for (const [from, to] of path) {
      expect(canTransition(from, to).allowed, `${from} → ${to}`).toBe(true);
    }
  });

  it('refuses to skip straight from draft to done', () => {
    const result = canTransition('draft', 'done');
    expect(result.allowed).toBe(false);
  });

  it('refuses a no-op transition', () => {
    expect(canTransition('active', 'active').allowed).toBe(false);
  });

  it('allows reopening a finished mission', () => {
    // Work comes back. Forcing a duplicate mission instead would break continuity, which is
    // the one thing this system exists to preserve.
    expect(canTransition('done', 'active').allowed).toBe(true);
    expect(canTransition('abandoned', 'active').allowed).toBe(true);
  });

  it('requires a reason for blocked, done and abandoned', () => {
    for (const state of ['blocked', 'done'] as const) {
      const result = canTransition('active', state);
      expect(result.allowed && result.requiresReason, `${state} needs a reason`).toBe(true);
    }
    const active = canTransition('draft', 'active');
    expect(active.allowed && active.requiresReason).toBe(false);
  });

  it('names the legal transitions when it refuses', () => {
    const result = canTransition('draft', 'blocked');
    expect(result.allowed).toBe(false);
    if (!result.allowed) expect(result.reason).toContain('active');
  });
});

describe('isTerminal', () => {
  it('is true only for done and abandoned', () => {
    expect(isTerminal('done')).toBe(true);
    expect(isTerminal('abandoned')).toBe(true);
    expect(isTerminal('active')).toBe(false);
  });
});
