/**
 * How a natural-language question becomes a full-text query (December review, LoCoMo replay).
 *
 * `websearch_to_tsquery` ANDs every word. For a keyword search that is right; for a question it
 * is nearly always empty — "When did Caroline go to the LGBTQ support group?" demands that
 * "when", "did", "go", "to" and "the" all sit in one passage. The replay measured the lexical
 * arm at 4.7% recall for exactly that reason, on a benchmark whose queries are questions.
 *
 * So: a query written as a search expression (quotes, `or`, a leading `-`) keeps the websearch
 * semantics its author chose. Anything else is read as a question: stopwords dropped, the rest
 * joined with OR, and ranking left to `ts_rank_cd`, which prefers the passage that matches more
 * of them. No IDF is available from `ts_rank_cd`, which is why the stopword list matters more
 * than it would in a BM25 engine.
 */

export const STOPWORDS: ReadonlySet<string> = new Set(
  // English
  (
    'a an and are as at be been but by can could did do does for from had has have he her his how i ' +
    'if in into is it its me my no not of on or our she should so than that the their them then ' +
    'there these they this to was we were what when where which who whom why will with would you your ' +
    // Spanish
    'al algo con como cual cuales cuando cuanto cuantos de del donde el ella ellos en es esta este ' +
    'esto fue ha han la las le les lo los me mi mis muy no nos o para pero por que quien se si sin ' +
    'su sus te tu un una uno y ya'
  ).split(' '),
);

export type LexicalQuery =
  { mode: 'websearch'; text: string } | { mode: 'or'; text: string } | { mode: 'none' };

const hasSearchSyntax = (q: string): boolean => /["]|(^|\s)-\S|\bOR\b/.test(q);

export function buildLexicalQuery(question: string): LexicalQuery {
  if (hasSearchSyntax(question)) return { mode: 'websearch', text: question };
  const terms = [
    ...new Set(
      (question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
        (w) => w.length > 1 && !STOPWORDS.has(w),
      ),
    ),
  ];
  // A question made only of stopwords has nothing to search for; fall back to the words as given
  // rather than searching for nothing.
  if (terms.length === 0) return { mode: 'websearch', text: question };
  return { mode: 'or', text: terms.join(' | ') };
}
