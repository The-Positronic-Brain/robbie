/**
 * Whether two readings of a line say the same words, and whether a quoted passage is still
 * among them (ADR 0028).
 *
 * Case, accents, spacing and punctuation are ignored, so fixing a comma neither starts a new
 * reading nor casts doubt on anything. Punctuation that carries a value is kept: "1.5" is not
 * "15", "-5" is not "5", "50%" is not "50".
 */
const words = (text: string): string[] =>
  text
    .normalize('NFKD')
    // Latin accents only. In other scripts a combining mark can be the vowel itself. The two
    // private-use characters mark, below, the punctuation that is kept.
    .replace(/[\u0300-\u036f\ue000\ue001]/g, '')
    .toLowerCase()
    .replace(/(?<=\d)[.,:/](?=\d)|(?<![\p{L}\p{N}])[-−](?=\d)|%/gu, (kept) => `\ue000${kept}\ue001`)
    .replace(/(?<!\ue000)\p{P}/gu, ' ')
    .replace(/[\ue000\ue001]/g, '')
    .split(/\s+/)
    .filter(Boolean);

/** The words of a text, in order, one space between them. */
export function sourceWords(text: string): string {
  return words(text).join(' ');
}

/** What a model reads on one line: the words, and who said them. */
export function lineWords(line: { content: string; speaker: string | null }): string {
  return `${sourceWords(line.speaker ?? '')}|${sourceWords(line.content)}`;
}

/** Whether the line still contains the passage, as whole words. */
export function passageIsIn(passage: string, line: string): boolean {
  const wanted = sourceWords(passage);
  return wanted.length > 0 && ` ${sourceWords(line)} `.includes(` ${wanted} `);
}

/**
 * Whether a change of the line took the passage away: it was there and no longer is. A passage
 * the old line did not contain either (somebody's paraphrase) was not lost by this change.
 */
export function passageWasLost(passage: string, before: string, after: string): boolean {
  if (passageIsIn(passage, before)) return !passageIsIn(passage, after);
  // A quotation may start or stop inside a word (`quoteIsGrounded` allows it).
  const wanted = sourceWords(passage);
  return (
    wanted.length > 0 &&
    sourceWords(before).includes(wanted) &&
    !sourceWords(after).includes(wanted)
  );
}

/** Dice coefficient over distinct words: 1 for the same words, 0 for none in common. */
export function wordSimilarity(a: string, b: string): number {
  const left = new Set(words(a));
  const right = new Set(words(b));
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const word of left) if (right.has(word)) shared += 1;
  return (2 * shared) / (left.size + right.size);
}

export const wordSet = (text: string): ReadonlySet<string> => new Set(words(text));
