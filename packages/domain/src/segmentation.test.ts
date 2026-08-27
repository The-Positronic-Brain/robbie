import { describe, expect, it } from 'vitest';
import { segmentText } from './segmentation.js';

describe('segmentText', () => {
  it('splits on blank lines', () => {
    const segments = segmentText('First paragraph.\n\nSecond paragraph.');
    expect(segments).toHaveLength(2);
    expect(segments[0]!.content).toBe('First paragraph.');
    expect(segments[1]!.content).toBe('Second paragraph.');
  });

  it('reports offsets that index back into the original text', () => {
    // Citations quote the source by offset, so an off-by-one here becomes a misquote.
    const text = 'Alpha paragraph.\n\nBeta paragraph.';
    for (const segment of segmentText(text)) {
      expect(text.slice(segment.startOffset, segment.endOffset)).toBe(segment.content);
    }
  });

  it('carries the heading path without emitting headings as segments', () => {
    const segments = segmentText('# Mission\n\nDo the thing.\n\n## Deadline\n\nIn March.');
    expect(segments.map((s) => s.content)).toEqual(['Do the thing.', 'In March.']);
    expect(segments[0]!.headingPath).toEqual(['Mission']);
    expect(segments[1]!.headingPath).toEqual(['Mission', 'Deadline']);
  });

  it('pops the heading path when returning to a shallower level', () => {
    const segments = segmentText('# A\n\n## B\n\nunder b.\n\n# C\n\nunder c.');
    expect(segments[0]!.headingPath).toEqual(['A', 'B']);
    expect(segments[1]!.headingPath).toEqual(['C']);
  });

  it('splits an over-long paragraph on sentence boundaries', () => {
    const sentence = 'This is a sentence of reasonable length. ';
    const segments = segmentText(sentence.repeat(20), { maxSegmentChars: 200 });
    expect(segments.length).toBeGreaterThan(1);
    for (const segment of segments) {
      // Never mid-word: every piece ends at a sentence boundary or the end of input.
      expect(segment.content).not.toMatch(/\bsenten$/);
    }
  });

  it('returns nothing for whitespace-only input', () => {
    expect(segmentText('   \n\n  \t ')).toEqual([]);
  });

  it('numbers segments consecutively from zero', () => {
    const segments = segmentText('One.\n\nTwo.\n\nThree.');
    expect(segments.map((s) => s.ordinal)).toEqual([0, 1, 2]);
  });
});
