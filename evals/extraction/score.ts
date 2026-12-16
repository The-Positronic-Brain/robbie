import { normaliseStatement, quoteIsGrounded } from '@robbie-brain/domain';

/**
 * Scoring for claim extraction (ADR 0022). The server already refuses a claim whose quotation
 * is not in the text; this measures how well what gets through serves the person reading the
 * review queue.
 *
 * Reference facts are LoCoMo's own `observation` annotations — one short sentence per fact,
 * each tied to the turn it came from. They were produced by the dataset authors' pipeline, not
 * written by hand, so they are a yardstick for *coverage*, not a ruling on what is true.
 * Precision cannot be settled without a person: `precisionProxy` only says a claim cites a turn
 * the reference also cites. A correct claim about an un-annotated turn counts against it, so
 * read it as a lower bound and use the sample file for real review.
 */

export interface Segment {
  segment_id: string;
  text: string;
}
export interface ExtractedClaim {
  statement: string;
  segment_id: string;
  quote: string;
}
export interface ReferenceFact {
  fact: string;
  segment_id: string;
}
export interface SessionCase {
  key: string;
  segments: Segment[];
  reference: ReferenceFact[];
}
export interface SessionResult {
  key: string;
  claims: ExtractedClaim[];
}

export interface ExtractionScore {
  sessions: number;
  referenceFacts: number;
  claimsProduced: number;
  /** Share of produced claims whose quotation is verbatim in the segment they cite. */
  groundedRate: number;
  /** Share rejected for citing a segment the session never carried. */
  unknownSegmentRate: number;
  /** Reference facts whose source turn is cited by at least one grounded claim. */
  recallByCitation: number;
  /** Reference facts also matched in wording by a grounded claim on the same turn (F1 ≥ 0.4). */
  recallByWording: number;
  /** Grounded claims citing a turn the reference also cites (lower bound on precision). */
  precisionProxy: number;
  /** Grounded claims per session, after dropping restatements. */
  claimsPerSession: number;
}

const WORD = /[\p{L}\p{N}]+/gu;
const STOP = new Set(
  'a an and are as at be been but by for from had has have he her his i in is it its of on or she that the their they this to was were with you your'.split(
    ' ',
  ),
);
const contentWords = (s: string): Set<string> =>
  new Set((s.toLowerCase().match(WORD) ?? []).filter((w) => w.length > 1 && !STOP.has(w)));

/** Token-level F1 between two sentences' content words. */
export function wordingF1(a: string, b: string): number {
  const x = contentWords(a);
  const y = contentWords(b);
  if (x.size === 0 || y.size === 0) return 0;
  let overlap = 0;
  for (const w of x) if (y.has(w)) overlap += 1;
  if (overlap === 0) return 0;
  const p = overlap / x.size;
  const r = overlap / y.size;
  return (2 * p * r) / (p + r);
}

export function scoreExtraction(
  cases: readonly SessionCase[],
  results: readonly SessionResult[],
): ExtractionScore {
  const byKey = new Map(results.map((r) => [r.key, r.claims]));
  let produced = 0;
  let grounded = 0;
  let unknown = 0;
  let precisionHits = 0;
  let reference = 0;
  let citedHits = 0;
  let wordingHits = 0;
  let kept = 0;

  for (const session of cases) {
    const text = new Map(session.segments.map((s) => [s.segment_id, s.text]));
    const referenceTurns = new Set(session.reference.map((r) => r.segment_id));
    const seen = new Set<string>();
    const good: ExtractedClaim[] = [];

    for (const claim of byKey.get(session.key) ?? []) {
      produced += 1;
      const source = text.get(claim.segment_id);
      if (source === undefined) {
        unknown += 1;
        continue;
      }
      if (!quoteIsGrounded(claim.quote, source)) continue;
      grounded += 1;
      const key = normaliseStatement(claim.statement);
      if (seen.has(key)) continue;
      seen.add(key);
      good.push(claim);
      if (referenceTurns.has(claim.segment_id)) precisionHits += 1;
    }
    kept += good.length;

    for (const fact of session.reference) {
      reference += 1;
      const onTurn = good.filter((c) => c.segment_id === fact.segment_id);
      if (onTurn.length > 0) citedHits += 1;
      if (onTurn.some((c) => wordingF1(c.statement, fact.fact) >= 0.4)) wordingHits += 1;
    }
  }

  const ratio = (n: number, d: number) => (d === 0 ? 0 : n / d);
  return {
    sessions: cases.length,
    referenceFacts: reference,
    claimsProduced: produced,
    groundedRate: ratio(grounded, produced),
    unknownSegmentRate: ratio(unknown, produced),
    recallByCitation: ratio(citedHits, reference),
    recallByWording: ratio(wordingHits, reference),
    precisionProxy: ratio(precisionHits, kept),
    claimsPerSession: ratio(kept, cases.length),
  };
}
