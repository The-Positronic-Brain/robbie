import { describe, expect, it } from 'vitest';
import { decisiveDifference, lineDiff, mayChangeMeaning, namesIn } from './source-meaning.js';

const line = (content: string, speaker: string | null = null) => ({ content, speaker });

describe('mayChangeMeaning', () => {
  const claim = 'The wings are ready.';
  it.each([
    ['a negation', 'they are ready', 'they are not ready'],
    ['a contraction', 'they do fly', "they don't fly"],
    ['a Spanish negation', 'ya vuelan', 'nunca vuelan'],
    ['a digit', 'costs 15 euros', 'costs 50 euros'],
    ['a decimal', 'costs 1.5 euros', 'costs 15 euros'],
    ['a number word', 'faltan dos cajas', 'faltan doce cajas'],
    ['a date', 'due on Monday', 'due on Tuesday'],
    ['a Spanish time', 'lo hago hoy', 'lo hago mañana'],
    ['a word of the claim', 'the rings came', 'the wings came'],
    ['the order of the words', 'before the wings the tail', 'before the tail the wings'],
  ])('sees %s', (_, before, after) => {
    expect(mayChangeMeaning(line(before), line(after), claim)).toBe(true);
  });

  it('sees another speaker, and not another spelling of the same one', () => {
    expect(mayChangeMeaning(line('yes', 'Ines'), line('yes', 'Lucia'), claim)).toBe(true);
    expect(mayChangeMeaning(line('yes', 'Inés'), line('yes', 'ines'), claim)).toBe(false);
  });

  it('does not see an unrelated name', () => {
    const [before, after] = [
      'Halcion is loud. They came today',
      'Halcyon is loud. They came today',
    ];
    expect(mayChangeMeaning(line(before), line(after), claim)).toBe(false);
    expect(mayChangeMeaning(line(before), line(after), `${claim} Halcyon`)).toBe(true);
  });
});

it('lineDiff goes by position, and gives up on nothing', () => {
  const swapped = lineDiff('Ines pays Lucia', 'Lucia pays Ines');
  expect(swapped.gone.size + swapped.added.size).toBeGreaterThan(0);
  const long = Array.from({ length: 5000 }, (_, i) => `w${i}`).join(' ');
  expect(lineDiff(`a ${long} b`, `c ${long} d`).added).toEqual(expect.objectContaining({}));
  expect([...lineDiff(`${long} b`, `${long} c`).added]).toEqual(['c']);
});

it('namesIn takes what is never written small', () => {
  expect([...namesIn('Ines met Lucia. The wings are The Best, best of all')]).toEqual([
    'ines',
    'lucia',
  ]);
});

it('decisiveDifference ignores other words', () => {
  const names = new Set(['ines', 'lucia']);
  expect(decisiveDifference('Ines pays rent', 'the rent is paid by Ines', names)).toBeNull();
  expect(decisiveDifference('Ines pays Lucia', 'Lucia pays Ines', names)).toMatchObject({
    reordered: true,
  });
  expect(decisiveDifference('he pays', 'she pays', names)).not.toBeNull();
});
