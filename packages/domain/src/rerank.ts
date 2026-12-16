/**
 * Reranking by weighted query-term coverage (December review, finding 6).
 *
 * Reciprocal rank fusion sees only ranks. It cannot tell that one candidate contains every
 * distinctive word of the question and another contains the one common word the question also
 * has. This looks at the candidates' text: each query term is weighted by how rare it is
 * AMONG THE CANDIDATES (a term every candidate shares tells them apart not at all), and a
 * candidate scores the weighted share of the question's terms it actually contains.
 *
 * It is deliberately small and model-free: pure, deterministic, no network, same answer for
 * the same inputs. A cross-encoder behind an endpoint would be stronger and is a different
 * dependency; this is the version that can ship in the default install and be measured.
 *
 * Terms match by prefix of length ≥ 5 on either side ("engineer" ~ "engineering",
 * "meeting" ~ "meetings"), a crude stemmer that needs no language data.
 */

const WORD = /[\p{L}\p{N}]+/gu;

const tokens = (text: string): string[] => text.toLowerCase().match(WORD) ?? [];

function termMatches(term: string, candidate: Set<string>, candidateList: string[]): boolean {
  if (candidate.has(term)) return true;
  if (term.length < 5) return false;
  const stem = term.slice(0, Math.max(5, term.length - 3));
  return candidateList.some((w) => w.length >= 5 && (w.startsWith(stem) || term.startsWith(w)));
}

export interface Rerankable {
  id: string;
  /** The score the candidate already has (e.g. fused rank score). Higher is better. */
  score: number;
  text: string;
}

export interface RerankOptions {
  /** Terms that carry no signal and are not counted. */
  stopwords?: ReadonlySet<string>;
  /** Weight of coverage against the incoming score, which is first scaled to [0, 1]. */
  weight: number;
}

export function rerankByCoverage<T extends Rerankable>(
  query: string,
  candidates: readonly T[],
  options: RerankOptions,
): (T & { rerankScore: number; coverage: number })[] {
  if (candidates.length === 0) return [];
  const stop = options.stopwords ?? new Set<string>();
  const terms = [...new Set(tokens(query).filter((t) => t.length > 1 && !stop.has(t)))];

  const lists = candidates.map((c) => tokens(c.text));
  const sets = lists.map((l) => new Set(l));
  const present = terms.map((term) =>
    candidates.map((_, i) => termMatches(term, sets[i]!, lists[i]!)),
  );

  // Rarity among the candidates: ln(1 + N / (1 + df)). Never zero, so a term every candidate
  // shares is down-weighted rather than ignored.
  const idf = present.map((hits) => {
    const df = hits.filter(Boolean).length;
    return Math.log(1 + candidates.length / (1 + df));
  });
  const total = idf.reduce((a, b) => a + b, 0);

  const top = Math.max(...candidates.map((c) => c.score));
  const scale = top > 0 ? top : 1;

  return candidates
    .map((candidate, i) => {
      const coverage =
        total === 0
          ? 0
          : present.reduce((sum, hits, t) => sum + (hits[i] ? idf[t]! : 0), 0) / total;
      return {
        ...candidate,
        coverage,
        rerankScore: candidate.score / scale + options.weight * coverage,
      };
    })
    .sort((a, b) => b.rerankScore - a.rerankScore);
}
