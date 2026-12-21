import { describe, expect, it } from 'vitest';
import { deriveNoteTitle, sanitizeModelTitle } from './note-title.js';

describe('deriveNoteTitle', () => {
  it('takes the first sentence of an English note', () => {
    expect(deriveNoteTitle('Call the plumber about the leak. Then buy milk.')).toBe(
      'Call the plumber about the leak',
    );
  });

  it('takes the first sentence of a Spanish note, keeping accents', () => {
    expect(
      deriveNoteTitle('Recordar llamar a Lucía mañana por la reunión. Además, comprar pan.'),
    ).toBe('Recordar llamar a Lucía mañana por la reunión');
  });

  it('drops Spanish opening marks and handles questions and exclamations', () => {
    expect(deriveNoteTitle('¿Qué hacemos con el presupuesto de Meridian? No sé.')).toBe(
      'Qué hacemos con el presupuesto de Meridian',
    );
    expect(deriveNoteTitle('¡Reunión cancelada! Se mueve al lunes.')).toBe('Reunión cancelada');
  });

  it('ends a sentence at a line break', () => {
    expect(deriveNoteTitle('Shopping list\n- eggs\n- milk')).toBe('Shopping list');
  });

  it('does not split on a decimal point or an abbreviation without a space', () => {
    expect(deriveNoteTitle('The budget is 3.5 million for Porto. Done.')).toBe(
      'The budget is 3.5 million for Porto',
    );
  });

  it('skips a leading filler sentence', () => {
    expect(deriveNoteTitle('Ok. Mm. Ideas for the Halcyon launch event')).toBe(
      'Ideas for the Halcyon launch event',
    );
  });

  it('strips markdown and quote noise and collapses whitespace', () => {
    expect(deriveNoteTitle('##   "Weekly   review"  \n')).toBe('Weekly review');
  });

  it('cuts a long text without punctuation at a word boundary with an ellipsis', () => {
    const title = deriveNoteTitle(
      'this is a very long dictation without any punctuation at all that keeps going and going for a while',
    )!;
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title.endsWith('…')).toBe(true);
    expect(title).toBe('this is a very long dictation without any punctuation at…');
  });

  it('hard-cuts one very long word', () => {
    const title = deriveNoteTitle('a'.repeat(200))!;
    expect(Array.from(title)).toHaveLength(60);
    expect(title.endsWith('…')).toBe(true);
  });

  it('never splits an emoji', () => {
    const title = deriveNoteTitle(`${'party 🎉 '.repeat(20)}`)!;
    expect(Array.from(title).length).toBeLessThanOrEqual(60);
    expect(title).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(deriveNoteTitle('Fiesta de Ines 🎉 el sábado.')).toBe('Fiesta de Ines 🎉 el sábado');
    expect(deriveNoteTitle('😀😀😀')).toBeNull();
  });

  it('leaves a title of exactly the limit alone', () => {
    const exact = `${'word '.repeat(11)}word`.slice(0, 60).trim();
    expect(deriveNoteTitle(exact)).toBe(exact);
  });

  it('returns null for empty, whitespace, punctuation-only or too-short text', () => {
    expect(deriveNoteTitle('')).toBeNull();
    expect(deriveNoteTitle('   \n\t ')).toBeNull();
    expect(deriveNoteTitle('...!?')).toBeNull();
    expect(deriveNoteTitle('Ok.')).toBeNull();
    expect(deriveNoteTitle('mm')).toBeNull();
  });

  it('works on non-Latin scripts', () => {
    expect(deriveNoteTitle('会議の準備をする。明日。')).toBe('会議の準備をする');
  });

  it('ignores control characters', () => {
    expect(deriveNoteTitle('Hello\u0000 world\u0007 again.')).toBe('Hello world again');
  });
});

describe('sanitizeModelTitle', () => {
  it('accepts a plain title', () => {
    expect(sanitizeModelTitle('Presupuesto del proyecto Meridian')).toBe(
      'Presupuesto del proyecto Meridian',
    );
  });

  it('strips wrapping quotes, a trailing period, control characters and extra spaces', () => {
    expect(sanitizeModelTitle('  "Plan  for\u0007 Porto."  ')).toBe('Plan for Porto');
    expect(sanitizeModelTitle('«Reunión con Mariana»')).toBe('Reunión con Mariana');
  });

  it('refuses a reply that spans several lines', () => {
    expect(sanitizeModelTitle('Title:\nBudget review')).toBeNull();
    expect(sanitizeModelTitle('Budget\r\nreview')).toBeNull();
  });

  it('refuses empty, over-long and non-string output', () => {
    expect(sanitizeModelTitle('')).toBeNull();
    expect(sanitizeModelTitle('   ')).toBeNull();
    expect(sanitizeModelTitle('""')).toBeNull();
    expect(sanitizeModelTitle('x'.repeat(81))).toBeNull();
    expect(sanitizeModelTitle('x'.repeat(80))).toBe('x'.repeat(80));
    expect(sanitizeModelTitle(null)).toBeNull();
    expect(sanitizeModelTitle(42)).toBeNull();
    expect(sanitizeModelTitle({ title: 'x' })).toBeNull();
  });

  it('allows a trailing newline but not content after it', () => {
    expect(sanitizeModelTitle('Budget review\n')).toBe('Budget review');
  });
});
