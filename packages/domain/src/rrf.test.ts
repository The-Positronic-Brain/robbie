import { describe, expect, it } from 'vitest';
import {
  citationPrecision,
  leakageRate,
  ndcgAtK,
  percentile,
  recallAtK,
  reciprocalRankFusion,
} from './rrf.js';

const arm = (name: string, ids: string[]) => ({ name, items: ids.map((id) => ({ id })) });

describe('reciprocalRankFusion', () => {
  it('ranks a document found by both arms above one found by either alone', () => {
    // The whole point of fusing: agreement between independent arms is evidence.
    const fused = reciprocalRankFusion([
      arm('lexical', ['both', 'lexical-only']),
      arm('vector', ['vector-only', 'both']),
    ]);
    expect(fused[0]!.id).toBe('both');
  });

  it('ignores arm-native scores entirely', () => {
    // A vector arm reporting 0.99 and a lexical arm reporting 12.7 must not let the second
    // dominate merely because its numbers are larger.
    const withScores = reciprocalRankFusion([
      {
        name: 'a',
        items: [
          { id: 'x', score: 0.001 },
          { id: 'y', score: 0.0009 },
        ],
      },
      {
        name: 'b',
        items: [
          { id: 'y', score: 9999 },
          { id: 'x', score: 1 },
        ],
      },
    ]);
    const withoutScores = reciprocalRankFusion([arm('a', ['x', 'y']), arm('b', ['y', 'x'])]);
    expect(withScores.map((f) => f.id)).toEqual(withoutScores.map((f) => f.id));
  });

  it('respects weights when one arm is trusted more', () => {
    const fused = reciprocalRankFusion([
      { ...arm('weak', ['weak-top']), weight: 0.1 },
      { ...arm('strong', ['strong-top']), weight: 10 },
    ]);
    expect(fused[0]!.id).toBe('strong-top');
  });

  it('explains each result by arm and rank', () => {
    const fused = reciprocalRankFusion([arm('lexical', ['d']), arm('vector', ['d'])]);
    expect(fused[0]!.contributions).toHaveLength(2);
    expect(fused[0]!.contributions.map((c) => c.arm).sort()).toEqual(['lexical', 'vector']);
    expect(fused[0]!.contributions.every((c) => c.rank === 1)).toBe(true);
  });

  it('is deterministic when scores tie', () => {
    // Irreproducible benchmark results are worse than bad ones.
    const first = reciprocalRankFusion([arm('a', ['b', 'a'])]);
    const second = reciprocalRankFusion([arm('a', ['b', 'a'])]);
    expect(first.map((f) => f.id)).toEqual(second.map((f) => f.id));
  });

  it('damps the top of each list, so one confident arm cannot bury a consensus result', () => {
    // 'consensus' is rank 2 in both arms; 'outlier' is rank 1 in one and absent from the
    // other. With k=60 the two near-misses beat the single confident hit.
    const fused = reciprocalRankFusion([
      arm('a', ['outlier', 'consensus']),
      arm('b', ['other', 'consensus']),
    ]);
    expect(fused[0]!.id).toBe('consensus');
  });

  it('handles an empty arm without disturbing the other', () => {
    const fused = reciprocalRankFusion([arm('a', ['x', 'y']), arm('b', [])]);
    expect(fused.map((f) => f.id)).toEqual(['x', 'y']);
  });

  it('returns nothing when every arm is empty', () => {
    expect(reciprocalRankFusion([arm('a', []), arm('b', [])])).toEqual([]);
  });

  it('applies the limit after fusing, not by truncating an arm', () => {
    // 'y' is second in arm a but first in arm b. A limit applied before fusion would keep
    // 'x' (arm a's top hit); applied after, 'y' wins on combined evidence.
    const fused = reciprocalRankFusion([arm('a', ['x', 'y']), arm('b', ['y'])], { limit: 1 });
    expect(fused).toHaveLength(1);
    expect(fused[0]!.id).toBe('y');
  });

  it('does not treat rank2+rank2 as automatically better than rank1+rank3', () => {
    // Worth pinning down because it is counter-intuitive: 1/61 + 1/63 is very slightly
    // larger than 1/62 + 1/62, so a document that one arm loves and the other tolerates
    // edges out one both arms merely like. The curve is convex; this is a property of RRF,
    // not a bug, and a future change to `k` will move this boundary.
    const fused = reciprocalRankFusion([
      arm('a', ['first', 'middle', 'last']),
      arm('b', ['last', 'middle', 'first']),
    ]);
    expect(
      fused
        .map((f) => f.id)
        .slice(0, 2)
        .sort(),
    ).toEqual(['first', 'last']);
    expect(fused[2]!.id).toBe('middle');
  });

  it('rejects a non-positive k', () => {
    expect(() => reciprocalRankFusion([arm('a', ['x'])], { k: 0 })).toThrow(/k must be positive/i);
  });
});

describe('recallAtK', () => {
  it('is 1 when every expected item is in the window', () => {
    expect(recallAtK(['a', 'b', 'c'], ['a', 'b'], 3)).toBe(1);
  });

  it('counts only what falls inside k', () => {
    expect(recallAtK(['x', 'y', 'a'], ['a'], 2)).toBe(0);
    expect(recallAtK(['x', 'y', 'a'], ['a'], 3)).toBe(1);
  });

  it('is 1 when nothing was expected', () => {
    expect(recallAtK(['a'], [], 5)).toBe(1);
  });
});

describe('ndcgAtK', () => {
  it('is 1 for the ideal ordering', () => {
    expect(ndcgAtK(['a', 'b', 'c'], ['a', 'b', 'c'], 3)).toBeCloseTo(1);
  });

  it('penalises a correct answer that ranks low', () => {
    const good = ndcgAtK(['a', 'x', 'y'], ['a'], 3);
    const bad = ndcgAtK(['x', 'y', 'a'], ['a'], 3);
    expect(good).toBeGreaterThan(bad);
  });

  it('is 0 when nothing relevant is retrieved', () => {
    expect(ndcgAtK(['x', 'y'], ['a'], 2)).toBe(0);
  });
});

describe('leakageRate', () => {
  it('is 0 when nothing forbidden came back', () => {
    expect(leakageRate(['a', 'b'], ['secret'])).toBe(0);
  });

  it('detects a single leaked result', () => {
    expect(leakageRate(['a', 'secret'], ['secret'])).toBe(0.5);
  });

  it('is 0 for an empty result set', () => {
    expect(leakageRate([], ['secret'])).toBe(0);
  });
});

describe('citationPrecision', () => {
  it('is 1 when every result carries a citation', () => {
    expect(citationPrecision([{ citations: [1] }, { citations: [1, 2] }])).toBe(1);
  });

  it('penalises a result with no citation', () => {
    expect(citationPrecision([{ citations: [1] }, { citations: [] }])).toBe(0.5);
  });
});

describe('percentile', () => {
  it('returns the p95 of a known distribution', () => {
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
  });

  it('handles an empty sample', () => {
    expect(percentile([], 95)).toBe(0);
  });
});
