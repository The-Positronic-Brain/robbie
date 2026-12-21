/**
 * Titles for notes that have none.
 *
 * A voice note arrives with no title, and so can a typed one. Clients used to show "Untitled
 * note"; the system now derives a title and keeps it apart from the person's own (`auto_title`
 * beside `title`), so a person's title is never overwritten and a derived one is never mistaken
 * for theirs.
 *
 * Two sources, both pure functions of text:
 *
 *   - `deriveNoteTitle` — deterministic, no model, always available: the first sentence of the
 *     note, tidied and cut to a short length.
 *   - `sanitizeModelTitle` — a title a model proposed. A model's reply is untrusted text, so this
 *     is the gate it passes through before it may fill `auto_title`: one line, no control
 *     characters, a bounded length, or nothing.
 */

/** The longest derived title, in characters, ellipsis included. */
export const DERIVED_TITLE_MAX = 60;
/** The longest title a model may propose. */
export const MODEL_TITLE_MAX = 80;
/** Fewer letters and digits than this is not a title ("Ok.", "mm"). */
const MIN_TITLE_CHARS = 3;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** `.`, `?`, `!` (or `…`) closing a sentence: followed by space or the end, so "3.5" is whole. */
const SENTENCE_END = /[.?!…]+(?=\s|$)|[。！？]+/u;
const LEADING_NOISE = /^[\s¿¡#>*\-–—+•"'“”‘’«»`_]+/u;
const TRAILING_NOISE = /[\s,;:\-–—"'“”‘’«»`_([{¿¡]+$/u;

const countLettersAndDigits = (text: string): number => (text.match(/[\p{L}\p{N}]/gu) ?? []).length;

/**
 * The first usable sentence of [text] as a short title, or null when there is none.
 *
 * Sentences end at `. ? !` followed by a space, or at a line break. The first one with at least
 * three letters or digits wins, so a leading "Ok." or "Um." does not become the title. Leading
 * markup (`#`, `-`, `>`, quotes, `¿`) is dropped; whitespace is collapsed; and a result over
 * [max] characters is cut at a word boundary and ends in "…". Accents, emoji and other scripts
 * are kept whole: the cut never splits a character.
 */
export function deriveNoteTitle(text: string, max: number = DERIVED_TITLE_MAX): string | null {
  for (const line of text
    .replace(CONTROL, (c) => (c === '\n' || c === '\r' ? '\n' : ' '))
    .split('\n')) {
    let rest = line;
    while (rest.trim() !== '') {
      const end = SENTENCE_END.exec(rest);
      const sentence = end ? rest.slice(0, end.index) : rest;
      rest = end ? rest.slice(end.index + end[0].length) : '';
      const clean = sentence
        .replace(LEADING_NOISE, '')
        .replace(/\s+/g, ' ')
        .replace(TRAILING_NOISE, '')
        .trim();
      if (countLettersAndDigits(clean) < MIN_TITLE_CHARS) continue;
      return shorten(clean, max);
    }
  }
  return null;
}

function shorten(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const room = chars.slice(0, max - 1);
  // Back up to the last space, unless that would throw away most of the title (one long word).
  const lastSpace = room.lastIndexOf(' ');
  const kept = lastSpace >= Math.floor(max / 3) ? room.slice(0, lastSpace) : room;
  return `${kept.join('').replace(TRAILING_NOISE, '')}…`;
}

/**
 * A model's proposed title, made safe, or null when it cannot be.
 *
 * Refused: anything that is not a string, a reply that spans several lines (a model that wrote an
 * explanation is not giving a title), and an empty or over-long one. Control characters are
 * stripped, whitespace collapsed, wrapping quotes and a trailing full stop removed.
 */
export function sanitizeModelTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (/[\r\n\u2028\u2029]/.test(raw.trim())) return null;
  let title = raw.replace(CONTROL, '').replace(/\s+/g, ' ').trim();
  const wrapped = /^(["'“”‘’«»`])(.*)(["'“”‘’«»`])$/u.exec(title);
  if (wrapped) title = wrapped[2]!.trim();
  title = title.replace(/\.+$/, '').trim();
  if (title === '' || Array.from(title).length > MODEL_TITLE_MAX) return null;
  if (countLettersAndDigits(title) < 1) return null;
  return title;
}
