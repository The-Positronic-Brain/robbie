import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildCases } from '../../evals/extraction/export.js';
import { scoreExtraction, wordingF1, type SessionCase } from '../../evals/extraction/score.js';

/**
 * The scorer is checked against extractors whose answer is known, because a metric that has
 * never been shown to give 100% and 0% is not yet a metric. No model is involved.
 */

const cases: SessionCase[] = [
  {
    key: 's1',
    segments: [
      { segment_id: 'D1:1', text: 'Caroline: I went to the support group on Tuesday.' },
      { segment_id: 'D1:2', text: 'Melanie: That sounds wonderful, I painted a lake sunrise.' },
      { segment_id: 'D1:3', text: 'Caroline: Just small talk here.' },
    ],
    reference: [
      { fact: 'Caroline attended a support group on Tuesday.', segment_id: 'D1:1' },
      { fact: 'Melanie painted a lake sunrise.', segment_id: 'D1:2' },
    ],
  },
];

describe('scoreExtraction', () => {
  it('an extractor that reproduces the reference scores full recall and grounding', () => {
    const score = scoreExtraction(cases, [
      {
        key: 's1',
        claims: [
          {
            statement: 'Caroline attended a support group on Tuesday.',
            segment_id: 'D1:1',
            quote: 'went to the support group on Tuesday',
          },
          {
            statement: 'Melanie painted a lake sunrise.',
            segment_id: 'D1:2',
            quote: 'I painted a lake sunrise',
          },
        ],
      },
    ]);
    expect(score.groundedRate).toBe(1);
    expect(score.recallByCitation).toBe(1);
    expect(score.recallByWording).toBe(1);
    expect(score.precisionProxy).toBe(1);
  });

  it('an extractor that fabricates quotations scores zero however fluent it is', () => {
    const score = scoreExtraction(cases, [
      {
        key: 's1',
        claims: [
          {
            statement: 'Caroline attended a support group on Tuesday.',
            segment_id: 'D1:1',
            quote: 'she definitely attended the group last Tuesday',
          },
        ],
      },
    ]);
    expect(score.groundedRate).toBe(0);
    expect(score.recallByCitation).toBe(0);
  });

  it('a claim on an un-annotated turn is grounded but lowers the precision proxy', () => {
    const score = scoreExtraction(cases, [
      {
        key: 's1',
        claims: [
          {
            statement: 'Caroline made small talk.',
            segment_id: 'D1:3',
            quote: 'Just small talk here',
          },
        ],
      },
    ]);
    expect(score.groundedRate).toBe(1);
    expect(score.precisionProxy).toBe(0);
  });

  it('cites the right turn with the wrong claim: citation recall counts it, wording recall does not', () => {
    const score = scoreExtraction(cases, [
      {
        key: 's1',
        claims: [
          {
            statement: 'Caroline likes tea.',
            segment_id: 'D1:1',
            quote: 'support group on Tuesday',
          },
        ],
      },
    ]);
    expect(score.recallByCitation).toBe(0.5);
    expect(score.recallByWording).toBe(0);
  });

  it('counts a citation of a segment the session never had', () => {
    const score = scoreExtraction(cases, [
      { key: 's1', claims: [{ statement: 'x y z', segment_id: 'D9:9', quote: 'whatever it is' }] },
    ]);
    expect(score.unknownSegmentRate).toBe(1);
  });

  it('drops restatements before counting', () => {
    const claim = {
      statement: 'Melanie painted a lake sunrise.',
      segment_id: 'D1:2',
      quote: 'I painted a lake sunrise',
    };
    const score = scoreExtraction(cases, [
      { key: 's1', claims: [claim, { ...claim, statement: 'melanie painted a lake sunrise' }] },
    ]);
    expect(score.claimsPerSession).toBe(1);
  });

  it('wordingF1 is symmetric and bounded', () => {
    expect(wordingF1('Caroline painted', 'Caroline painted')).toBe(1);
    expect(wordingF1('alpha beta', 'gamma delta')).toBe(0);
    expect(wordingF1('alpha beta gamma', 'alpha beta')).toBeCloseTo(
      wordingF1('alpha beta', 'alpha beta gamma'),
    );
  });
});

describe('buildCases', () => {
  it('keeps only observations that point at a real turn of their own session', () => {
    const built = buildCases([
      {
        sample_id: 'x',
        conversation: {
          session_1: [
            { speaker: 'A', dia_id: 'D1:1', text: 'hello' },
            { speaker: 'B', dia_id: 'D1:2', text: 'hi' },
          ],
        },
        observation: {
          session_1_observation: {
            A: [
              ['A greeted', 'D1:1'],
              ['bad pointer', 'D7:7'],
            ],
          },
        },
      },
    ]);
    expect(built).toHaveLength(1);
    expect(built[0]!.reference).toEqual([{ fact: 'A greeted', segment_id: 'D1:1' }]);
    expect(built[0]!.segments[0]!.text).toBe('A: hello');
  });

  const locomo = process.env.ROBBIE_LOCOMO;
  it.skipIf(!locomo || !existsSync(locomo))('builds cases from the real dataset', () => {
    const built = buildCases(JSON.parse(readFileSync(locomo!, 'utf8')));
    expect(built.length).toBeGreaterThan(100);
  });
});
