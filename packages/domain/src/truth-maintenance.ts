/**
 * Truth maintenance — what happens to everything else when one belief is withdrawn.
 *
 * This is the hardest question in the cognitive model, and the spec answers it precisely.
 * The Fase 2 gate (§27) reads: "Una premisa corregida aparece como retractada, conserva
 * historial y **marca** las claims dependientes." Marks — not retracts.
 *
 * The distinction is the whole design. If retracting a claim automatically retracted
 * everything derived from it, then one correction to a widely-used premise would silently
 * empty large parts of the knowledge base, and a claim that happens to also be true for
 * independent reasons would be destroyed along with the bad reasoning that reached it.
 *
 * So a retraction propagates *doubt*, not *falsehood*. Dependents keep their state and gain
 * `needs_review`. A human or an agent then decides, per claim, whether it still holds — which
 * is exactly the kind of judgement §3.4 keeps away from automation.
 *
 * Pure logic, no database: the traversal rules are the part worth testing exhaustively, and
 * they should be readable without a schema in your head.
 */

export interface ClaimNode {
  id: string;
  /** Claims this one was derived from, assumes, or specializes. */
  dependsOn: readonly string[];
}

export interface CascadeResult {
  /** Claims to flag for review, in breadth-first order from the retracted claim. */
  flagged: string[];
  /** Depth of each flagged claim: 1 is a direct dependent, 2 depends on a dependent, … */
  depth: Map<string, number>;
  /** True when the traversal stopped at `maxDepth` with work still pending. */
  truncated: boolean;
  /**
   * Dependents reached but deliberately not flagged, because they have evidence of their own.
   * Reported so the exemption is visible: "not flagged" must never be indistinguishable from
   * "not reached".
   */
  spared: string[];
}

export interface CascadeOptions {
  /**
   * Spec §12.3 limits recursive traversals to a bounded depth. A cycle would be a bug — the
   * schema forbids self-dependency but not longer loops — and an unbounded walk through a
   * dense belief graph can touch everything. Bounded, with the truncation reported, so a
   * caller can tell "nothing further" from "we stopped looking".
   */
  maxDepth?: number;
  /**
   * Claims that have evidence of their own, independent of the claim being retracted. Such a
   * claim has an alternative justification, so withdrawing one of its premises does not make it
   * doubtful: it is neither flagged nor walked through, and what leans only on it is untouched.
   * The retraction benchmark measured the cost of ignoring this at about a fifth of all
   * independently supported claims flagged for a review that could only confirm them.
   */
  grounded?: ReadonlySet<string>;
}

/**
 * Breadth-first walk from a retracted claim to everything that leans on it.
 *
 * Visited-tracking makes cycles safe: a claim already flagged is never expanded twice, so a
 * loop terminates at its first repetition instead of spinning.
 */
export function collectDependents(
  retractedClaimId: string,
  graph: ReadonlyMap<string, ClaimNode>,
  options: CascadeOptions = {},
): CascadeResult {
  const { maxDepth = 5, grounded } = options;

  // Invert the edges once: claims store what they depend ON, and the cascade needs the
  // opposite direction.
  const dependents = new Map<string, string[]>();
  for (const node of graph.values()) {
    for (const parent of node.dependsOn) {
      const list = dependents.get(parent);
      if (list) list.push(node.id);
      else dependents.set(parent, [node.id]);
    }
  }

  const flagged: string[] = [];
  const spared: string[] = [];
  const depth = new Map<string, number>();
  const visited = new Set<string>([retractedClaimId]);
  let frontier = [retractedClaimId];
  let currentDepth = 0;
  let truncated = false;

  while (frontier.length > 0) {
    currentDepth += 1;
    if (currentDepth > maxDepth) {
      // Something was still pending when the limit hit; say so rather than implying the
      // cascade was complete.
      truncated = frontier.some((id) => (dependents.get(id) ?? []).some((d) => !visited.has(d)));
      break;
    }

    const next: string[] = [];
    for (const id of frontier) {
      for (const dependent of dependents.get(id) ?? []) {
        if (visited.has(dependent)) continue;
        if (grounded?.has(dependent)) {
          visited.add(dependent);
          spared.push(dependent);
          continue;
        }
        visited.add(dependent);
        flagged.push(dependent);
        depth.set(dependent, currentDepth);
        next.push(dependent);
      }
    }
    frontier = next;
  }

  return { flagged, depth, truncated, spared };
}

/**
 * Whether a claim may be accepted (spec §11.3).
 *
 * "No se acepta una claim sin evidencia o marcado explícito de 'user assertion'." A model may
 * propose anything; turning a proposal into accepted state requires either evidence or a
 * person putting their own name to it. This is the check that keeps a plausible-sounding
 * model output from becoming a fact nobody ever verified.
 */
export interface AcceptabilityInput {
  supportCount: number;
  sourceType: string;
  /** Set when a person explicitly asserts the claim on their own authority. */
  userAsserted: boolean;
}

export type Acceptability = { acceptable: true } | { acceptable: false; reason: string };

export function claimIsAcceptable(input: AcceptabilityInput): Acceptability {
  if (input.supportCount > 0) return { acceptable: true };
  if (input.userAsserted && input.sourceType === 'user') return { acceptable: true };

  if (input.sourceType === 'model') {
    return {
      acceptable: false,
      reason:
        'A model-proposed claim needs supporting evidence before it can be accepted ' +
        '(spec §11.3). Attach evidence, or record it as a user assertion.',
    };
  }
  return {
    acceptable: false,
    reason:
      'A claim needs supporting evidence, or an explicit user assertion, before it can be ' +
      'accepted (spec §11.3).',
  };
}

/**
 * Contradictions are stored once, not twice, so the pair needs a canonical order. Sorting by
 * id is arbitrary but stable — which is all a symmetric relation requires.
 */
export function orderContradictionPair(a: string, b: string): [string, string] {
  if (a === b) throw new Error('A claim cannot contradict itself');
  return a < b ? [a, b] : [b, a];
}

/**
 * Whether a claim currently counts as believed.
 *
 * Retraction, supersession and validity windows are three different ways of ceasing to hold,
 * and the context compiler (Fase 4) must exclude all three: §28's slice ends with "el contexto
 * siguiente excluye la afirmación retractada".
 *
 * `needs_review` deliberately does NOT make a claim un-believed. It is still the best current
 * answer; it is just no longer unexamined. Dropping flagged claims from context would make
 * one correction blank out a mission's working state, which is the failure this whole design
 * exists to avoid.
 */
export interface BeliefState {
  reviewState: string;
  retractedAt: Date | null;
  supersededBy: string | null;
  validFrom: Date | null;
  validTo: Date | null;
}

export function isCurrentlyBelieved(claim: BeliefState, asOf: Date = new Date()): boolean {
  if (claim.retractedAt !== null) return false;
  if (claim.supersededBy !== null) return false;
  if (['retracted', 'rejected', 'superseded', 'proposed'].includes(claim.reviewState)) {
    return false;
  }
  if (claim.validFrom && claim.validFrom > asOf) return false;
  if (claim.validTo && claim.validTo <= asOf) return false;
  return true;
}
