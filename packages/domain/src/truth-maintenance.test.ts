import { describe, expect, it } from 'vitest';
import {
  claimIsAcceptable,
  collectDependents,
  isCurrentlyBelieved,
  orderContradictionPair,
  type ClaimNode,
} from './truth-maintenance.js';

const graph = (edges: Record<string, string[]>): Map<string, ClaimNode> =>
  new Map(Object.entries(edges).map(([id, dependsOn]) => [id, { id, dependsOn }]));

describe('collectDependents', () => {
  it('finds direct dependents', () => {
    const result = collectDependents('a', graph({ a: [], b: ['a'], c: ['a'] }));
    expect(result.flagged.sort()).toEqual(['b', 'c']);
    expect(result.depth.get('b')).toBe(1);
  });

  it('follows transitive dependencies and records depth', () => {
    const result = collectDependents('a', graph({ a: [], b: ['a'], c: ['b'], d: ['c'] }));
    expect(result.flagged).toEqual(['b', 'c', 'd']);
    expect(result.depth.get('d')).toBe(3);
  });

  it('ignores claims that do not depend on the retracted one', () => {
    const result = collectDependents('a', graph({ a: [], b: ['a'], unrelated: [] }));
    expect(result.flagged).toEqual(['b']);
  });

  it('never flags the retracted claim itself', () => {
    const result = collectDependents('a', graph({ a: [], b: ['a'] }));
    expect(result.flagged).not.toContain('a');
  });

  it('terminates on a cycle rather than spinning', () => {
    // The schema forbids self-dependency but not a longer loop, so the traversal must be
    // safe on its own rather than trusting the data.
    const result = collectDependents('a', graph({ a: ['c'], b: ['a'], c: ['b'] }));
    expect(result.flagged.sort()).toEqual(['b', 'c']);
  });

  it('stops at maxDepth and reports that it truncated', () => {
    const result = collectDependents('a', graph({ a: [], b: ['a'], c: ['b'], d: ['c'] }), {
      maxDepth: 2,
    });
    expect(result.flagged).toEqual(['b', 'c']);
    expect(result.truncated).toBe(true);
  });

  it('does not claim truncation when the graph simply ended', () => {
    const result = collectDependents('a', graph({ a: [], b: ['a'] }), { maxDepth: 5 });
    expect(result.truncated).toBe(false);
  });

  it('flags a diamond dependency once', () => {
    const result = collectDependents('a', graph({ a: [], b: ['a'], c: ['a'], d: ['b', 'c'] }));
    expect(result.flagged.filter((id) => id === 'd')).toHaveLength(1);
    expect(result.depth.get('d')).toBe(2);
  });

  it('returns nothing when no claim depends on the retracted one', () => {
    expect(collectDependents('lonely', graph({ lonely: [] })).flagged).toEqual([]);
  });
});

describe('claimIsAcceptable (spec §11.3)', () => {
  it('accepts a claim with supporting evidence', () => {
    expect(
      claimIsAcceptable({ supportCount: 1, sourceType: 'model', userAsserted: false }),
    ).toEqual({ acceptable: true });
  });

  it('refuses a model claim with no evidence', () => {
    const result = claimIsAcceptable({
      supportCount: 0,
      sourceType: 'model',
      userAsserted: false,
    });
    expect(result.acceptable).toBe(false);
  });

  it('accepts an explicit user assertion without evidence', () => {
    expect(claimIsAcceptable({ supportCount: 0, sourceType: 'user', userAsserted: true })).toEqual({
      acceptable: true,
    });
  });

  it('does not let a model claim user-assertion status', () => {
    // Otherwise "user_asserted: true" becomes a field a model can set to bypass §11.3.
    const result = claimIsAcceptable({
      supportCount: 0,
      sourceType: 'model',
      userAsserted: true,
    });
    expect(result.acceptable).toBe(false);
  });
});

describe('orderContradictionPair', () => {
  it('is symmetric', () => {
    expect(orderContradictionPair('b', 'a')).toEqual(orderContradictionPair('a', 'b'));
  });

  it('rejects a claim contradicting itself', () => {
    expect(() => orderContradictionPair('a', 'a')).toThrow(/cannot contradict itself/i);
  });
});

describe('isCurrentlyBelieved', () => {
  const base = {
    reviewState: 'accepted',
    retractedAt: null,
    supersededBy: null,
    validFrom: null,
    validTo: null,
  };

  it('believes an accepted, unretracted claim', () => {
    expect(isCurrentlyBelieved(base)).toBe(true);
  });

  it('does not believe a retracted claim', () => {
    expect(isCurrentlyBelieved({ ...base, retractedAt: new Date() })).toBe(false);
  });

  it('does not believe a superseded claim', () => {
    expect(isCurrentlyBelieved({ ...base, supersededBy: 'other' })).toBe(false);
  });

  it('does not believe a claim that is merely proposed', () => {
    expect(isCurrentlyBelieved({ ...base, reviewState: 'proposed' })).toBe(false);
  });

  it('still believes a claim flagged for review', () => {
    // The point of flagging rather than retracting: it is still the best current answer,
    // it just needs a look.
    expect(isCurrentlyBelieved(base)).toBe(true);
  });

  it('respects the validity window', () => {
    const asOf = new Date('2026-06-01');
    expect(isCurrentlyBelieved({ ...base, validTo: new Date('2026-01-01') }, asOf)).toBe(false);
    expect(isCurrentlyBelieved({ ...base, validFrom: new Date('2026-12-01') }, asOf)).toBe(false);
    expect(isCurrentlyBelieved({ ...base, validFrom: new Date('2026-01-01') }, asOf)).toBe(true);
  });
});

describe('collectDependents — grounded claims', () => {
  it('neither flags nor walks through a claim with evidence of its own', () => {
    const result = collectDependents('a', graph({ a: [], b: ['a'], c: ['b'], d: ['a'] }), {
      grounded: new Set(['b']),
    });
    // b has its own evidence, so it survives and c, which leans only on b, is untouched.
    expect(result.flagged).toEqual(['d']);
  });

  it('reports the claims it spared, so an exemption is never mistaken for a miss', () => {
    const result = collectDependents('a', graph({ a: [], b: ['a'], c: ['b'] }), {
      grounded: new Set(['b']),
    });
    expect(result.flagged).toEqual([]);
    expect(result.spared).toEqual(['b']);
  });

  it('still flags a claim that reaches the retraction by another path', () => {
    const result = collectDependents('a', graph({ a: [], b: ['a'], c: ['a', 'b'] }), {
      grounded: new Set(['b']),
    });
    expect(result.flagged).toEqual(['c']);
  });
});
