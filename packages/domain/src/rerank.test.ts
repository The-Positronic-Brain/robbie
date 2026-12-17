import { describe, expect, it } from 'vitest';
import { blendWithCrossEncoder, rerankByCoverage } from './rerank.js';

const c = (id: string, score: number, text: string) => ({ id, score, text });

describe('rerankByCoverage', () => {
  it('prefers the passage holding the distinctive terms over the one with only a common one', () => {
    const out = rerankByCoverage(
      'caroline adoption agency interview',
      [
        c('common', 1.0, 'caroline said hello. caroline went home. caroline was tired.'),
        c('answer', 0.8, 'Caroline had her adoption agency interview on Tuesday.'),
        c('other', 0.7, 'The weather was nice.'),
      ],
      { weight: 1 },
    );
    expect(out[0]!.id).toBe('answer');
  });

  it('with weight 0 keeps the incoming order', () => {
    const out = rerankByCoverage('x y', [c('a', 2, 'y'), c('b', 1, 'x y')], { weight: 0 });
    expect(out.map((o) => o.id)).toEqual(['a', 'b']);
  });

  it('matches simple inflections by a shared stem', () => {
    const [top] = rerankByCoverage(
      'engineer meetings',
      [c('no', 1, 'unrelated'), c('yes', 0.5, 'engineering meeting notes')],
      { weight: 2 },
    );
    expect(top!.id).toBe('yes');
  });

  it('is stable on an empty query and an empty candidate list', () => {
    expect(rerankByCoverage('', [], { weight: 1 })).toEqual([]);
    const out = rerankByCoverage('', [c('a', 1, 'x'), c('b', 0.5, 'y')], { weight: 1 });
    expect(out.map((o) => o.id)).toEqual(['a', 'b']);
  });
});

describe('blendWithCrossEncoder', () => {
  const order = ['a', 'b', 'c', 'd'];

  it('leaves the order alone at weight 0', () => {
    expect(blendWithCrossEncoder(order, [0.1, 0.9, 0.5, 0.2], 0)).toEqual(order);
  });

  it('lets a dominant cross-encoder decide', () => {
    expect(blendWithCrossEncoder(order, [0.1, 0.9, 0.5, 0.2], 1000)).toEqual(['b', 'c', 'd', 'a']);
  });

  it('treats the two rankings as equals at weight 1', () => {
    // a: ranks 0 and 3; b: ranks 1 and 0 — b wins on the combination.
    expect(blendWithCrossEncoder(order, [0.1, 0.9, 0.5, 0.2], 1).slice(0, 2)).toEqual(['b', 'a']);
  });

  it('breaks ties by the incoming order and rejects a length mismatch', () => {
    expect(blendWithCrossEncoder(order, [1, 1, 1, 1], 5)).toEqual(order);
    expect(() => blendWithCrossEncoder(order, [1], 1)).toThrow();
  });
});
