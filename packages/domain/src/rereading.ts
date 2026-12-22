import { passageIsIn, sourceWords, wordChanges, wordSet, wordSimilarity } from './source-words.js';
import { normaliseStatement } from './claim-grounding.js';

/**
 * What a second reading of a corrected note does to the claims of the first (ADR 0028).
 *
 * Pure: the caller loads the claims, holds the locks and writes. The rule that matters is about
 * which claims this may touch. Only an *undecided proposal made by an extraction* can be
 * retired here, and only for a reason the reading gives; a claim a person accepted, wrote or
 * refused is an input to the decision and never its subject.
 */

export interface PriorClaim {
  id: string;
  /**
   * `undecided`: an extraction proposal nobody has decided. `accepted`: believed.
   * `declined`: a person refused it, withdrew it, or replaced it with their own words.
   */
  standing: 'undecided' | 'accepted' | 'declined';
  statement: string;
  /** Where in this note it points, and what it quotes there. */
  passages: readonly { segmentId: string; excerpt: string | null }[];
  /** The whole note as the model that wrote this claim was shown it; null when unknown. */
  readFrom: string | null;
}

/** A claim of the new reading, already checked against the text it was made from. */
export interface NewReading {
  statement: string;
  segmentId: string;
  quote: string;
}

export interface RereadingPlan {
  /** One per reading, in order. */
  readings: {
    propose: boolean;
    /** The claim that already says this, when nothing is proposed. */
    same: string | null;
    /** The accepted claim this is a new wording of. */
    correctionOf: string | null;
  }[];
  /** One per undecided prior claim. `by` is the reading that confirmed or replaced it. */
  undecided: { id: string; fate: 'kept' | 'superseded' | 'left'; by: number | null }[];
}

/** Two statements this alike are about the same thing wherever in the note they were read. */
const ALIKE = 0.5;
/** Less is asked of two statements that quote the same passage. */
const ALIKE_SAME_PASSAGE = 0.4;
/** A paraphrase, not a second claim from the same sentence. */
const PARAPHRASE = 0.6;
const SAME_PASSAGE = 0.6;

export function planRereading(
  prior: readonly PriorClaim[],
  readings: readonly NewReading[],
  /** The note as it is now, by segment. */
  lines: ReadonlyMap<string, string>,
): RereadingPlan {
  const plan: RereadingPlan = {
    readings: readings.map(() => ({ propose: true, same: null, correctionOf: null })),
    undecided: [],
  };
  const now = [...lines.values()].join('\n');
  const matchOf = new Map<string, number>();
  const taken = new Set<number>();
  const fates = new Map<string, { fate: 'kept' | 'superseded' | 'left'; by: number | null }>();

  /** The claim uses words the correction took out of the note, or quotes a passage it lost. */
  const isStale = (claim: PriorClaim): boolean => {
    if (
      claim.passages.some(
        (p) => p.excerpt !== null && !passageIsIn(p.excerpt, lines.get(p.segmentId) ?? ''),
      )
    ) {
      return true;
    }
    if (claim.readFrom === null) return false;
    const { gone } = wordChanges(claim.readFrom, now);
    return [...wordSet(claim.statement)].some((word) => gone.has(word));
  };

  const samePassage = (claim: PriorClaim, reading: NewReading): boolean =>
    claim.passages.some(
      (p) =>
        p.segmentId === reading.segmentId &&
        (p.excerpt === null ||
          passageIsIn(p.excerpt, reading.quote) ||
          passageIsIn(reading.quote, p.excerpt) ||
          wordSimilarity(p.excerpt, reading.quote) >= SAME_PASSAGE),
    );

  /** Different words because the note says something else, and not only another way to put it. */
  const isReworded = (claim: PriorClaim, reading: NewReading): boolean => {
    if (claim.readFrom === null || isStale(claim)) return true;
    const { added } = wordChanges(claim.readFrom, now);
    const old = wordSet(claim.statement);
    return [...wordSet(reading.statement)].some((word) => added.has(word) && !old.has(word));
  };

  const settle = (claim: PriorClaim, index: number, same: boolean): void => {
    matchOf.set(claim.id, index);
    taken.add(index);
    const outcome = plan.readings[index]!;
    if (same) {
      outcome.propose = false;
      outcome.same = claim.id;
    } else if (claim.standing === 'accepted') {
      outcome.correctionOf = claim.id;
    }
    if (claim.standing === 'undecided') {
      fates.set(claim.id, { fate: same ? 'kept' : 'superseded', by: index });
    }
  };

  // The same words first, and a person's decision before a waiting proposal.
  const order = { accepted: 0, declined: 1, undecided: 2 } as const;
  const decidedFirst = [...prior].sort((a, b) => order[a.standing] - order[b.standing]);
  for (const claim of decidedFirst) {
    const index = readings.findIndex(
      (reading, i) =>
        !taken.has(i) &&
        (normaliseStatement(reading.statement) === normaliseStatement(claim.statement) ||
          sourceWords(reading.statement) === sourceWords(claim.statement)),
    );
    if (index >= 0) settle(claim, index, true);
  }

  // Then the closest wording. On a tie the undecided proposal is the one to replace.
  const pairs = prior
    .filter((claim) => !matchOf.has(claim.id))
    .flatMap((claim) =>
      readings.flatMap((reading, index) => {
        if (taken.has(index)) return [];
        const score = wordSimilarity(claim.statement, reading.statement);
        const passage = samePassage(claim, reading);
        if (score < (passage ? ALIKE_SAME_PASSAGE : ALIKE)) return [];
        const reworded = isReworded(claim, reading);
        // Alike, about nothing that changed, and either from elsewhere in the note or not close
        // enough: a different claim that happens to share words.
        if (!reworded && (!passage || score < PARAPHRASE)) return [];
        // A new wording of something refused is a new question, not the refused one again.
        if (reworded && claim.standing === 'declined') return [];
        return [{ claim, index, score, reworded }];
      }),
    )
    .sort((a, b) => b.score - a.score || order[b.claim.standing] - order[a.claim.standing]);
  for (const { claim, index, reworded } of pairs) {
    if (matchOf.has(claim.id) || taken.has(index)) continue;
    settle(claim, index, !reworded);
  }

  for (const claim of prior) {
    if (claim.standing !== 'undecided') continue;
    const fate = fates.get(claim.id);
    if (fate) {
      plan.undecided.push({ id: claim.id, ...fate });
      continue;
    }
    // Not found again. A reading that found nothing at all replaces nothing, and a proposal
    // whose own words still stand was more likely missed than unsaid: both stay for the person.
    if (readings.length === 0 || !isStale(claim)) {
      plan.undecided.push({ id: claim.id, fate: 'left', by: null });
      continue;
    }
    let by: number | null = null;
    let best = -1;
    readings.forEach((reading, index) => {
      const score = wordSimilarity(claim.statement, reading.statement);
      const sameLine = claim.passages.some((p) => p.segmentId === reading.segmentId);
      if ((sameLine || score >= ALIKE) && score > best) {
        best = score;
        by = index;
      }
    });
    // With nothing to point at in its place it stays, marked: a proposal never just disappears.
    plan.undecided.push({ id: claim.id, fate: by === null ? 'left' : 'superseded', by });
  }
  return plan;
}
