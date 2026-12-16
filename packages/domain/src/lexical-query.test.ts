import { describe, expect, it } from 'vitest';
import { buildLexicalQuery } from './lexical-query.js';

describe('buildLexicalQuery', () => {
  it('turns a question into OR-ed content words', () => {
    expect(buildLexicalQuery('When did Caroline go to the LGBTQ support group?')).toEqual({
      mode: 'or',
      text: 'caroline | go | lgbtq | support | group',
    });
  });

  it('drops Spanish stopwords too', () => {
    expect(buildLexicalQuery('¿Cuándo es la fecha límite del presupuesto?')).toEqual({
      mode: 'or',
      text: 'cuándo | fecha | límite | presupuesto',
    });
  });

  it('keeps the author’s own syntax when the query has any', () => {
    expect(buildLexicalQuery('"retrieval design" -vector').mode).toBe('websearch');
    expect(buildLexicalQuery('budget OR deadline').mode).toBe('websearch');
  });

  it('never emits a character that could break to_tsquery', () => {
    const q = buildLexicalQuery("it's a: b & (c) ! 'x' \\ budget");
    expect(q.mode).toBe('or');
    expect((q as { text: string }).text).toMatch(/^[\p{L}\p{N} |]+$/u);
  });

  it('does not search for nothing when the question is only stopwords', () => {
    expect(buildLexicalQuery('what is it').mode).toBe('websearch');
  });

  it('deduplicates repeated words', () => {
    expect(buildLexicalQuery('budget budget budget')).toEqual({ mode: 'or', text: 'budget' });
  });
});
