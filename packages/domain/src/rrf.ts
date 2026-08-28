/**
 * Reciprocal Rank Fusion (spec §12.1 step 9).
 *
 * Two retrieval arms — lexical full-text and vector similarity — return differently scaled
 * scores. BM25-ish ranks are unbounded and corpus-dependent; cosine similarity sits in
 * [-1, 1] and clusters tightly. Normalising them onto a common scale means picking a
 * normalisation, and every choice there is a hidden tuning parameter that drifts as the
 * corpus grows.
 *
 * RRF sidesteps that: it discards the scores and fuses the *ranks*, so no arm can dominate
 * because its numbers happen to be bigger. That property is why pgvector's own documentation
 * recommends it for hybrid search, and why §12.1 specifies it rather than a weighted sum.
 *
 *     score(d) = Σ  weight_arm / (k + rank_arm(d))
 *
 * `k` damps the top of each list. With k=60 (the value from the original Cormack et al.
 * paper, and the de facto default) the difference between rank 1 and rank 2 is small, so one
 * arm being confidently wrong cannot bury a document that every other arm agrees on.
 */

export interface RankedItem {
  id: string;
  /** Arm-native score, kept only for debugging — fusion never reads it. */
  score?: number;
}

export interface FusionArm {
  name: string;
  items: readonly RankedItem[];
  /** Relative influence. Equal weights are the honest default until a benchmark says otherwise. */
  weight?: number;
}

export interface FusedItem {
  id: string;
  score: number;
  /** Which arms found it, and at what rank — the explanation for why it placed here. */
  contributions: { arm: string; rank: number; contribution: number }[];
}

export interface RrfOptions {
  /** Rank damping constant. 60 is the standard value; changing it is a tuning decision. */
  k?: number;
  limit?: number;
}

export function reciprocalRankFusion(
  arms: readonly FusionArm[],
  options: RrfOptions = {},
): FusedItem[] {
  const { k = 60, limit } = options;
  if (k <= 0) throw new Error('RRF k must be positive');

  const fused = new Map<string, FusedItem>();

  for (const arm of arms) {
    const weight = arm.weight ?? 1;
    arm.items.forEach((item, index) => {
      // Rank is 1-based: rank 0 would make the first result's contribution weight/k for every
      // arm, erasing the distinction between "top hit" and "also present".
      const rank = index + 1;
      const contribution = weight / (k + rank);

      const existing = fused.get(item.id);
      if (existing) {
        existing.score += contribution;
        existing.contributions.push({ arm: arm.name, rank, contribution });
      } else {
        fused.set(item.id, {
          id: item.id,
          score: contribution,
          contributions: [{ arm: arm.name, rank, contribution }],
        });
      }
    });
  }

  const ranked = [...fused.values()].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    // Deterministic tie-break. Without it, two documents with identical scores can swap
    // between runs, which makes a benchmark result irreproducible for no real reason.
    return a.id < b.id ? -1 : 1;
  });

  return limit === undefined ? ranked : ranked.slice(0, limit);
}

/**
 * Retrieval quality metrics (spec §12.4).
 *
 * These are the numbers §3.14 demands before any optimisation is accepted: "Toda optimización
 * debe justificarse con métricas reales."
 */

/** Fraction of expected items found in the top k. */
export function recallAtK(
  retrieved: readonly string[],
  expected: readonly string[],
  k: number,
): number {
  if (expected.length === 0) return 1;
  const top = new Set(retrieved.slice(0, k));
  const found = expected.filter((id) => top.has(id)).length;
  return found / expected.length;
}

/**
 * Normalised discounted cumulative gain.
 *
 * Recall says whether the right answer came back; nDCG says whether it came back near the
 * top. Both matter, because §13 budgets a context pack by tokens — a correct result at rank
 * 40 is a result that never reaches the model.
 */
export function ndcgAtK(
  retrieved: readonly string[],
  expected: readonly string[],
  k: number,
): number {
  if (expected.length === 0) return 1;

  // Graded relevance from the expected ORDER: the first expected id is the most relevant.
  const relevance = new Map<string, number>();
  expected.forEach((id, index) => relevance.set(id, expected.length - index));

  const dcg = retrieved
    .slice(0, k)
    .reduce((sum, id, index) => sum + (relevance.get(id) ?? 0) / Math.log2(index + 2), 0);

  const ideal = [...relevance.values()]
    .sort((a, b) => b - a)
    .slice(0, k)
    .reduce((sum, rel, index) => sum + rel / Math.log2(index + 2), 0);

  return ideal === 0 ? 0 : dcg / ideal;
}

/**
 * Fraction of returned results that must never have been visible.
 *
 * §12.4 lists cross-space leakage as a retrieval metric alongside recall, which is the right
 * instinct: a retrieval change that improves ranking while leaking is a regression, and only
 * measuring both together makes that visible. This must be 0. Not "low" — zero.
 */
export function leakageRate(retrieved: readonly string[], forbidden: readonly string[]): number {
  if (retrieved.length === 0) return 0;
  const banned = new Set(forbidden);
  return retrieved.filter((id) => banned.has(id)).length / retrieved.length;
}

/** Fraction of results that arrived with at least one citation (§12.4, §13.3). */
export function citationPrecision(results: readonly { citations: readonly unknown[] }[]): number {
  if (results.length === 0) return 1;
  return results.filter((r) => r.citations.length > 0).length / results.length;
}

export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)]!;
}
