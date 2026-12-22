import { describe, expect, it } from 'vitest';
import {
  lineWords,
  passageIsIn,
  passageWasLost,
  sourceWords,
  wordChanges,
  wordSimilarity,
} from './source-words.js';

describe('sourceWords', () => {
  it('ignores case, accents, spacing and punctuation', () => {
    expect(sourceWords('  ¿Mañana, debo IR al   otro apartamento?')).toBe(
      sourceWords('manana debo ir al otro apartamento'),
    );
    expect(sourceWords('Halcyon — "wings"!')).toBe('halcyon wings');
  });

  it('keeps the punctuation that carries a value', () => {
    for (const [a, b] of [
      ['1.5 metres', '15 metres'],
      ['1.5 metres', '1 5 metres'],
      ['-5 degrees', '5 degrees'],
      ['50% paid', '50 paid'],
      ['€50', '$50'],
      ['at 12:30', 'at 12 30'],
    ]) {
      expect(sourceWords(a!)).not.toBe(sourceWords(b!));
    }
    expect(sourceWords('It is 1.5, or 50%.')).toBe('it is 1.5 or 50%');
  });

  it('does not strip marks that are letters in other scripts', () => {
    expect(sourceWords('की')).not.toBe(sourceWords('का'));
  });
});

it('a line is its words and who said them', () => {
  const line = { content: 'I will go', speaker: 'speaker_1' };
  expect(lineWords(line)).toBe(lineWords({ content: 'i will go.', speaker: 'Speaker_1' }));
  expect(lineWords(line)).not.toBe(lineWords({ ...line, speaker: 'Ines' }));
  expect(lineWords(line)).not.toBe(lineWords({ ...line, speaker: null }));
});

describe('passages', () => {
  it('are found as whole words', () => {
    expect(passageIsIn('the budget is 50', 'So the Budget is 50, he said')).toBe(true);
    expect(passageIsIn('the budget is 50', 'the budget is 500')).toBe(false);
    expect(passageIsIn('...', 'anything')).toBe(false);
  });

  it('are lost only by the change that took them', () => {
    expect(passageWasLost('wings for Halcion', 'wings for Halcion', 'wings for Halcyon')).toBe(
      true,
    );
    expect(passageWasLost('wings for', 'wings for Halcion', 'wings for Halcyon')).toBe(false);
    expect(passageWasLost('a paraphrase', 'wings for Halcion', 'wings for Halcyon')).toBe(false);
    // A quotation cut inside a word is still a quotation of that line.
    expect(passageWasLost('ings for Hal', 'wings for Halcion', 'wings for Halcyon')).toBe(false);
    expect(passageWasLost('ings for Halc', 'wings for Halcion', 'the tail is done')).toBe(true);
  });
});

it('word changes count occurrences', () => {
  const { gone, added } = wordChanges('not a, not b', 'not a b today');
  expect([...gone]).toEqual(['not']);
  expect([...added]).toEqual(['today']);
});

it('similarity is over distinct words', () => {
  expect(wordSimilarity('a b c d', 'a b c e')).toBe(0.75);
  expect(wordSimilarity('', 'a')).toBe(0);
});
