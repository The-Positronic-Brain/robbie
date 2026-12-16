/**
 * Whether a model's quotation actually appears in the text it was shown (spec §11.3).
 *
 * §11.3 requires every proposed claim to carry source segment ids and quotations. A model that
 * is allowed to *assert* a quotation is a model that can fabricate provenance: a fluent claim,
 * a real segment id, and a "quote" that was never there. This is the deterministic check that
 * turns the quotation from a claim about the source into a fact about it.
 *
 * Comparison ignores case, runs of whitespace, and the quotation marks and trailing punctuation
 * a model tends to add — and nothing else. It is not fuzzy: a paraphrase is not a quotation.
 * A quote shorter than `MIN_QUOTE_LENGTH` is refused regardless, because "the" is in every
 * segment and grounds nothing.
 */
export const MIN_QUOTE_LENGTH = 12;

const normalise = (text: string): string =>
  text
    .normalize('NFKC')
    .replace(/[‘’“”"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

export function quoteIsGrounded(quote: string, sourceText: string): boolean {
  const q = normalise(quote)
    .replace(/[.,;:!?…]+$/u, '')
    .trim();
  if (q.length < MIN_QUOTE_LENGTH) return false;
  return normalise(sourceText).includes(q);
}

/** The statement a duplicate check compares: case, spacing and trailing full stops ignored. */
export function normaliseStatement(statement: string): string {
  return normalise(statement).replace(/[.\s]+$/u, '');
}
