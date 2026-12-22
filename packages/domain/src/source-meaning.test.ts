import { describe, expect, it } from 'vitest';
import {
  decisiveDifference,
  lineDiff,
  mayChangeMeaning,
  namesIn,
  noteMayChangeMeaning,
} from './source-meaning.js';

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

describe('noteMayChangeMeaning', () => {
  const same = (content: string) => ({ before: line(content), after: line(content) });
  const change = (before: string, after: string) => ({ before: line(before), after: line(after) });

  it('finds a passage that runs over two lines, said twice, or in the redacted text', () => {
    const lines = [change('We are 15. The', 'We are 50. The'), same('wings are ready')];
    expect(noteMayChangeMeaning(lines, 'Done.', 'the wings are')).toBe(true);
    expect(noteMayChangeMeaning(lines, 'Done.', 'wings are ready')).toBe(false);
    const twice = [same('the wings are ready'), change('the wings are ready', 'the wings are not')];
    expect(noteMayChangeMeaning(twice, 'Done.', 'the wings are ready')).toBe(true);
    const redacted = [
      {
        before: { ...line('token: abc at 5'), egress: 'token: [X] at 5' },
        after: { ...line('token: abc at 6'), egress: 'token: [X] at 6' },
      },
      same('unrelated'),
    ];
    expect(noteMayChangeMeaning(redacted, 'Done.', 'token: [X] at')).toBe(true);
  });

  it('takes a passage the change brought back from the text as it is now', () => {
    const lines = [change('15 boxes', '16 boxes'), change('the wing flies', 'the kite flies')];
    expect(noteMayChangeMeaning(lines, 'Done.', 'the kite flies')).toBe(false);
  });

  it('without a passage, asks for a content word in common, in any number', () => {
    const lines = [
      change('la ala pesa 15', 'la ala pesa 50'),
      change('son 3 cajas', 'son 4 cajas'),
    ];
    expect(noteMayChangeMeaning(lines, 'Las alas pesan poco.', null)).toBe(true);
    expect(noteMayChangeMeaning(lines, 'La cola es de Ines.', null)).toBe(false);
    // Its own number, wherever it is.
    expect(noteMayChangeMeaning(lines, 'Faltan 3.', null)).toBe(true);
  });
});
