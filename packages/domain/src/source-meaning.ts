import { STOPWORDS } from './lexical-query.js';
import { stem } from './mission-suggestions.js';
import { linesHolding, sourceWords, wordSet } from './source-words.js';

/**
 * Which changes of a line can change what it says, and when two statements must not be taken for
 * the same one (ADR 0028).
 *
 * Lists, not a model: this decides whether a person is asked, so it has to be predictable and has
 * to err towards asking. The word lists cover the languages the product is used in, English and
 * Spanish; in another language a changed word of the claim itself still counts, a negation the
 * lists do not know does not. Words are as `sourceWords` leaves them: lower case, no accents, and
 * an apostrophe is a space, so "don't" ends in the word "t".
 */
const list = (text: string): ReadonlySet<string> => new Set(text.trim().split(/\s+/));

const NEGATIONS = list(`
  no not never none nobody nothing nowhere neither nor without cannot t hardly barely unless except
  dont doesnt didnt isnt arent wasnt werent wont cant couldnt shouldnt wouldnt havent hasnt hadnt
  nunca jamas nadie nada ni ningun ninguno ninguna sin tampoco apenas excepto salvo`);

const NUMBERS = list(`
  zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen
  sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred
  hundreds thousand thousands million millions billion half quarter third dozen double twice once
  first second
  cero uno dos tres cuatro cinco seis siete ocho nueve diez once doce trece catorce quince dieciseis
  diecisiete dieciocho diecinueve veinte veintiuno veintidos veintitres veinticuatro veinticinco
  veintiseis veintisiete veintiocho veintinueve treinta cuarenta cincuenta sesenta setenta ochenta
  noventa cien ciento cientos doscientos trescientos cuatrocientos quinientos seiscientos setecientos
  ochocientos novecientos mil miles millon millones medio media cuarto tercio docena doble primero
  primera segundo segunda tercero tercera`);

const TIMES = list(`
  monday tuesday wednesday thursday friday saturday sunday mon tue tues wed thu thurs fri sat sun
  january february march april may june july august september october november december
  jan feb apr jun jul aug sep sept oct nov dec
  day days week weeks weekend month months year years hour hours minute minutes today tonight
  tomorrow yesterday morning afternoon evening night noon midnight now later soon before after until
  since ago next last am pm
  lunes martes miercoles jueves viernes sabado domingo
  enero febrero marzo abril mayo junio julio agosto septiembre setiembre octubre noviembre diciembre
  dia dias semana semanas finde mes meses ano anos hora horas minuto minutos hoy ayer anteayer manana
  tarde tardes noche noches mediodia medianoche madrugada ahora luego pronto antes despues hasta
  desde hace proximo proxima pasado pasada siguiente temprano`);

/** Who, when it is not a name. "el" is left out: without its accent it is the article. */
const PERSONS = list(`i you he she we they yo usted ustedes ella ellos ellas nosotros nosotras`);

/** Words that open a sentence with a capital and name nobody. */
const OPENERS = list(`
  the a an this that these those it my his her our their its there here if when while and but so or
  in on at for to from of with by as is are was were be do does did will would can could should must
  have has had let what who where how why all some
  el la los las un una unos unas este esta estos estas eso esto ese esa lo le les se me mi mis tu tus
  su sus nos si cuando mientras y e pero o u en de del al a para por con que como es son era fue hay
  esta estan ya tambien todo todos toda todas donde quien`);

const isNumber = (word: string): boolean => /\p{N}/u.test(word) || NUMBERS.has(word);

/** A word that can turn a sentence around by itself: a negation, a number, a date or a time. */
export const isDecisiveWord = (word: string): boolean =>
  NEGATIONS.has(word) || isNumber(word) || TIMES.has(word);

export interface WordDiff {
  gone: ReadonlySet<string>;
  added: ReadonlySet<string>;
}

/** Beyond this many comparisons the changed stretch is taken as changed whole. */
const MAX_DIFF_CELLS = 4_000_000;

/**
 * The words a change took out and put in, by position: a word that only moved is in both, because
 * "Ines pays Lucia" and "Lucia pays Ines" have the same words and say different things.
 */
export function lineDiff(before: string, after: string): WordDiff {
  const a = sourceWords(before).split(' ').filter(Boolean);
  const b = sourceWords(after).split(' ').filter(Boolean);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  ) {
    end += 1;
  }
  const from = a.slice(start, a.length - end);
  const to = b.slice(start, b.length - end);
  if (from.length * to.length > MAX_DIFF_CELLS) return { gone: new Set(from), added: new Set(to) };

  // Longest common subsequence; what is not in it changed.
  const width = to.length + 1;
  const best = new Uint32Array((from.length + 1) * width);
  for (let i = from.length - 1; i >= 0; i -= 1) {
    for (let j = to.length - 1; j >= 0; j -= 1) {
      best[i * width + j] =
        from[i] === to[j]
          ? best[(i + 1) * width + j + 1]! + 1
          : Math.max(best[(i + 1) * width + j]!, best[i * width + j + 1]!);
    }
  }
  const gone = new Set<string>();
  const added = new Set<string>();
  let i = 0;
  let j = 0;
  while (i < from.length || j < to.length) {
    if (i < from.length && j < to.length && from[i] === to[j]) {
      i += 1;
      j += 1;
    } else if (
      j >= to.length ||
      (i < from.length && best[(i + 1) * width + j]! >= best[i * width + j + 1]!)
    ) {
      gone.add(from[i]!);
      i += 1;
    } else {
      added.add(to[j]!);
      j += 1;
    }
  }
  return { gone, added };
}

export interface SpokenLine {
  content: string;
  speaker: string | null;
}

/**
 * Whether a change of a cited line may change what a claim rests on, even with its quotation
 * intact: somebody else said it, or the changed words include a negation, a number, a date or
 * time, or a word of the claim (its statement and the names of its entities).
 */
export function mayChangeMeaning(
  before: SpokenLine,
  after: SpokenLine,
  claimText: string,
): boolean {
  if (sourceWords(before.speaker ?? '') !== sourceWords(after.speaker ?? '')) return true;
  const { gone, added } = lineDiff(before.content, after.content);
  const own = wordSet(claimText);
  return [...gone, ...added].some((word) => isDecisiveWord(word) || own.has(word));
}

const EMPTY_WORDS: ReadonlySet<string> = new Set([
  ...OPENERS,
  ...PERSONS,
  ...NEGATIONS,
  ...[...STOPWORDS].flatMap((word) => [...wordSet(word)]),
]);

/** One line of a note as it was and as it is. For a line nobody changed the two are the same. */
export interface NoteLineChange {
  before: SpokenLine & { egress?: string | null };
  after: SpokenLine & { egress?: string | null };
}

/**
 * The same question for a citation that names the note and no line. [lines] are all of the note's,
 * in order.
 *
 * With a passage that can be found, only the lines that hold it count, by the rule above. Without
 * one, nothing says which line the claim rests on, so a line counts when it is about the claim: a
 * word of the claim changed in it, or it shares a content word with the claim and changed by the
 * rule above. A number somewhere else in the note is no reason to doubt it.
 */
export function noteMayChangeMeaning(
  lines: readonly NoteLineChange[],
  claimText: string,
  passage: string | null,
): boolean {
  const held =
    passage === null
      ? null
      : (['before', 'after'] as const)
          .flatMap((side) => [
            linesHolding(
              passage,
              lines.map((line) => line[side].content),
            ),
            // A model may have quoted the redacted text.
            linesHolding(
              passage,
              lines.map((line) => line[side].egress ?? line[side].content),
            ),
          ])
          .find((found) => found !== null);
  if (held) {
    return lines.some(
      (line, index) => held.has(index) && mayChangeMeaning(line.before, line.after, claimText),
    );
  }

  const own = new Set([...wordSet(claimText)].filter((word) => !EMPTY_WORDS.has(word)));
  const topics = new Set([...own].filter((word) => !isDecisiveWord(word)).map(stem));
  return lines.some((line) => {
    const { gone, added } = lineDiff(line.before.content, line.after.content);
    if ([...gone, ...added].some((word) => own.has(word))) return true;
    const said = wordSet(`${line.before.content} ${line.after.content}`);
    return (
      [...said].some((word) => topics.has(stem(word))) &&
      mayChangeMeaning(line.before, line.after, claimText)
    );
  });
}

/**
 * The words that name somebody or something in these texts: written with a capital and never
 * without one. An ordinary word that only ever opens a sentence is taken for a name too; that
 * costs a question to a person, and the opposite mistake would cost the answer.
 */
export function namesIn(...texts: readonly string[]): ReadonlySet<string> {
  const capital = new Set<string>();
  const lower = new Set<string>();
  for (const text of texts) {
    for (const token of text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []) {
      const word = sourceWords(token);
      if (!word) continue;
      if (/^\p{Lu}/u.test(token)) capital.add(word);
      else if (/^\p{Ll}/u.test(token)) lower.add(word);
    }
  }
  return new Set([...capital].filter((word) => !lower.has(word) && !OPENERS.has(word)));
}

export interface StatementDifference extends WordDiff {
  /** The same decisive words in another order. */
  reordered: boolean;
}

/**
 * What two statements disagree on among negations, numbers, dates and who: the differences that
 * are never only another way to say the same. Null when there is none.
 */
export function decisiveDifference(
  a: string,
  b: string,
  names: ReadonlySet<string>,
): StatementDifference | null {
  const classes: ((word: string) => boolean)[] = [
    (w) => NEGATIONS.has(w),
    isNumber,
    (w) => TIMES.has(w),
    (w) => PERSONS.has(w) || names.has(w),
  ];
  const gone = new Set<string>();
  const added = new Set<string>();
  let reordered = false;
  for (const belongs of classes) {
    const left = sourceWords(a).split(' ').filter(belongs);
    const right = sourceWords(b).split(' ').filter(belongs);
    if (left.join(' ') === right.join(' ')) continue;
    const spare = [...right];
    let differs = false;
    for (const word of left) {
      const at = spare.indexOf(word);
      if (at >= 0) spare.splice(at, 1);
      else {
        gone.add(word);
        differs = true;
      }
    }
    for (const word of spare) {
      added.add(word);
      differs = true;
    }
    if (!differs) reordered = true;
  }
  return gone.size + added.size > 0 || reordered ? { gone, added, reordered } : null;
}
