import { describe, expect, it } from 'vitest';
import {
  contextCacheKey,
  diffSections,
  estimateJsonTokens,
  estimateTokens,
  manifestHash,
  planBudget,
  type BudgetSection,
} from './context-budget.js';

describe('estimateTokens', () => {
  it('is zero for empty text', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('grows with length', () => {
    expect(estimateTokens('a longer piece of text here')).toBeGreaterThan(estimateTokens('short'));
  });

  it('over-estimates rather than under-estimates', () => {
    // Deliberate: under-estimating means the consumer's model silently truncates from the
    // tail, which is the worst place to lose content.
    const text = 'The quick brown fox jumps over the lazy dog.';
    const roughRealTokenCount = 10;
    expect(estimateTokens(text)).toBeGreaterThanOrEqual(roughRealTokenCount);
  });

  it('does not under-count dense identifiers', () => {
    const uuid = '01930000-0000-7000-8000-00000000000a';
    expect(estimateTokens(uuid)).toBeGreaterThan(5);
  });

  it('estimates JSON through canonical serialisation', () => {
    expect(estimateJsonTokens({ b: 1, a: 2 })).toBe(estimateJsonTokens({ a: 2, b: 1 }));
  });
});

describe('planBudget', () => {
  const section = (name: string, priority: number, tokens: number, required = false) =>
    ({ name, priority, tokens, required }) as BudgetSection;

  it('includes everything when it fits', () => {
    const plan = planBudget([section('a', 0, 10), section('b', 1, 10)], 100);
    expect(plan.included).toEqual(['a', 'b']);
    expect(plan.truncated).toBe(false);
  });

  it('drops the lowest priority first', () => {
    const plan = planBudget([section('objective', 0, 50), section('artifacts', 9, 100)], 100);
    expect(plan.included).toContain('objective');
    expect(plan.dropped).toEqual(['artifacts']);
  });

  it('never drops a required section, even over budget', () => {
    // A pack without its objective is useless; one slightly over budget is merely tight, and
    // the overflow is visible to the caller.
    const plan = planBudget([section('objective', 0, 500, true)], 100);
    expect(plan.included).toEqual(['objective']);
    expect(plan.totalTokens).toBe(500);
  });

  it('prefers one important section over several cheap ones', () => {
    // The failure this prevents: an agent that received `artifacts` and `procedures` but not
    // `contradictions` has been actively misled, not merely under-informed.
    const plan = planBudget(
      [section('contradictions', 1, 90), section('artifacts', 8, 30), section('procedures', 9, 30)],
      100,
    );
    expect(plan.included).toContain('contradictions');
    expect(plan.dropped.sort()).toEqual(['artifacts', 'procedures']);
  });

  it('keeps empty sections without counting them as dropped', () => {
    // "No open contradictions" is information; reporting it as truncated would be a lie.
    const plan = planBudget([section('a', 0, 100), section('contradictions', 1, 0)], 100);
    expect(plan.included).toContain('contradictions');
    expect(plan.dropped).toEqual([]);
  });

  it('is deterministic when priorities tie', () => {
    const first = planBudget([section('b', 1, 60), section('a', 1, 60)], 100);
    const second = planBudget([section('a', 1, 60), section('b', 1, 60)], 100);
    expect(first.included).toEqual(second.included);
  });
});

describe('manifestHash', () => {
  it('ignores entry order', () => {
    const a = [{ objectType: 'claim', objectId: '1', contentHash: 'x' }];
    const b = [{ objectType: 'claim', objectId: '1', contentHash: 'x' }];
    expect(manifestHash([...a, { objectType: 'd', objectId: '2' }])).toBe(
      manifestHash([{ objectType: 'd', objectId: '2' }, ...b]),
    );
  });

  it('changes when an object content hash changes', () => {
    expect(manifestHash([{ objectType: 'c', objectId: '1', contentHash: 'a' }])).not.toBe(
      manifestHash([{ objectType: 'c', objectId: '1', contentHash: 'b' }]),
    );
  });

  it('changes when an object is added', () => {
    const base = [{ objectType: 'c', objectId: '1' }];
    expect(manifestHash(base)).not.toBe(
      manifestHash([...base, { objectType: 'c', objectId: '2' }]),
    );
  });
});

describe('contextCacheKey', () => {
  const base = {
    missionRevision: 4,
    consumerType: 'codex',
    task: 'implement the next step',
    spaceIds: ['s1', 's2'],
    policyRevision: 'p1',
    maxTokens: 12_000,
    format: 'json',
    allowedSensitivity: ['public', 'internal'],
  };

  it('is stable for identical input', () => {
    expect(contextCacheKey(base)).toBe(contextCacheKey({ ...base }));
  });

  it('ignores the order of scopes and sensitivities', () => {
    expect(contextCacheKey(base)).toBe(
      contextCacheKey({
        ...base,
        spaceIds: ['s2', 's1'],
        allowedSensitivity: ['internal', 'public'],
      }),
    );
  });

  it('changes when the mission revision moves', () => {
    // §13.5 — this is how a correction or retraction invalidates dependent packs without
    // anything having to hunt them down.
    expect(contextCacheKey(base)).not.toBe(contextCacheKey({ ...base, missionRevision: 5 }));
  });

  it('changes when policy changes', () => {
    expect(contextCacheKey(base)).not.toBe(contextCacheKey({ ...base, policyRevision: 'p2' }));
  });

  it('changes for a different consumer', () => {
    // Two models must not share a pack: §26 requires a context pack for two different models
    // and they may have different budgets and capabilities.
    expect(contextCacheKey(base)).not.toBe(contextCacheKey({ ...base, consumerType: 'claude' }));
  });

  it('changes when the token budget changes', () => {
    expect(contextCacheKey(base)).not.toBe(contextCacheKey({ ...base, maxTokens: 4000 }));
  });

  it('treats trivially different phrasings of a task as the same', () => {
    expect(contextCacheKey(base)).toBe(
      contextCacheKey({ ...base, task: '  Implement The Next Step  ' }),
    );
  });
});

describe('diffSections', () => {
  it('reports only sections that changed', () => {
    expect(diffSections({ a: 1, b: 2 }, { a: 1, b: 3 })).toEqual(['b']);
  });

  it('ignores key-order noise inside a section', () => {
    expect(diffSections({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } })).toEqual([]);
  });

  it('reports added and removed sections', () => {
    expect(diffSections({ a: 1 }, { a: 1, b: 2 })).toEqual(['b']);
    expect(diffSections({ a: 1, b: 2 }, { a: 1 })).toEqual(['b']);
  });

  it('returns nothing for identical input', () => {
    expect(diffSections({ a: [1, 2] }, { a: [1, 2] })).toEqual([]);
  });
});
