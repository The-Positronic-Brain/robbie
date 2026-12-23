import { passageIsIn, sourceWords, wordSet, wordSimilarity } from './source-words.js';
import {
  decisiveDifference,
  lineDiff,
  mayChangeMeaning,
  namesIn,
  type SpokenLine,
  type StatementDifference,
  type WordDiff,
} from './source-meaning.js';
import { normaliseStatement, voicesAsLabels } from './claim-grounding.js';

/**
 * What a second reading of a corrected note does to the claims of the first (ADR 0028).
 *
 * Pure: the caller loads the claims, holds the locks and writes. Only an *undecided proposal made
 * by an extraction* can be retired here; a claim a person accepted, wrote or refused is an input
 * to the decision and never its subject. And it is retired only by a new claim that cites the
 * same corrected line and whose every decisive difference is one the correction made. Anything
 * less certain keeps both, the old one marked.
 */

export interface PriorClaim {
  id: string;
  /**
   * `undecided`: an extraction proposal nobody has decided. `accepted`: believed.
   * `declined`: a person refused it, withdrew it, or replaced it with their own words.
   */
  standing: 'undecided' | 'accepted' | 'declined';
  statement: string;
  /** The names of the entities linked to it. */
  names?: readonly string[];
  /** Where in this note it points; a null segment is the whole note. */
  passages: readonly { segmentId: string | null; excerpt: string | null }[];
  /** The lines as they were when this claim was made from them. */
  readFrom: ReadonlyMap<string, SpokenLine>;
}

/** A claim of the new reading, already checked against the text it was made from. */
export interface NewReading {
  statement: string;
  names?: readonly string[];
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
  /**
   * One per undecided prior claim. `by` is the reading that confirmed or replaced it. `marked`:
   * a person still has to be told that its source was corrected.
   */
  undecided: {
    id: string;
    fate: 'kept' | 'superseded' | 'left';
    by: number | null;
    marked: boolean;
  }[];
}

/** Two statements this alike are about the same thing. */
const ALIKE = 0.5;
/** Less is asked of two statements that quote the same passage. */
const ALIKE_SAME_PASSAGE = 0.4;
/** A paraphrase, not a second claim from the same sentence. */
const PARAPHRASE = 0.6;
const SAME_PASSAGE = 0.6;

const spoken = (line: SpokenLine | undefined): string =>
  line ? `${line.speaker ?? ''}\n${line.content}` : '';
const whole = (lines: ReadonlyMap<string, SpokenLine>): string =>
  [...lines.values()].map(spoken).join('\n');

export function planRereading(
  priorClaims: readonly PriorClaim[],
  newReadings: readonly NewReading[],
  /** The note as it is now, by segment. */
  lines: ReadonlyMap<string, SpokenLine>,
): RereadingPlan {
  // An unnamed voice is one word, the same however the statement writes it.
  const asLabels = <T extends { statement: string }>(claim: T): T => ({
    ...claim,
    statement: voicesAsLabels(claim.statement),
  });
  const prior = priorClaims.map(asLabels);
  const readings = newReadings.map(asLabels);
  const plan: RereadingPlan = {
    readings: readings.map(() => ({ propose: true, same: null, correctionOf: null })),
    undecided: [],
  };
  const now = whole(lines);
  const matched = new Set<string>();
  const taken = new Set<number>();
  const doubtful = new Set<string>();
  const fates = new Map<string, { fate: 'kept' | 'superseded'; by: number }>();

  /** What the correction did to the line this passage cites; null when the line is untouched. */
  const changeOf = (claim: PriorClaim, segmentId: string | null): WordDiff | null => {
    const before =
      segmentId === null ? whole(claim.readFrom) : spoken(claim.readFrom.get(segmentId));
    const after = segmentId === null ? now : spoken(lines.get(segmentId));
    return sourceWords(before) === sourceWords(after) ? null : lineDiff(before, after);
  };

  /** A line it cites was corrected in a way that may change what the claim says. */
  const isUnsettled = (claim: PriorClaim): boolean => {
    const text = [claim.statement, ...(claim.names ?? [])].join(' ');
    const changed = (id: string): boolean => {
      const before = claim.readFrom.get(id);
      const after = lines.get(id);
      return before !== undefined && after !== undefined && mayChangeMeaning(before, after, text);
    };
    return claim.passages.some((p) =>
      p.segmentId === null ? [...lines.keys()].some(changed) : changed(p.segmentId),
    );
  };

  const samePassage = (claim: PriorClaim, reading: NewReading): boolean =>
    claim.passages.some(
      (p) =>
        (p.segmentId === reading.segmentId || p.segmentId === null) &&
        (p.excerpt === null ||
          passageIsIn(p.excerpt, reading.quote) ||
          passageIsIn(reading.quote, p.excerpt) ||
          wordSimilarity(p.excerpt, reading.quote) >= SAME_PASSAGE),
    );

  const differenceOf = (claim: PriorClaim, reading: NewReading): StatementDifference | null =>
    decisiveDifference(
      claim.statement,
      reading.statement,
      new Set([
        ...namesIn(whole(claim.readFrom), now, inside(claim.statement), inside(reading.statement)),
        ...wordSet([...(claim.names ?? []), ...(reading.names ?? [])].join(' ')),
      ]),
    );

  const settle = (claim: PriorClaim, index: number, same: boolean): void => {
    matched.add(claim.id);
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
    .filter((claim) => !matched.has(claim.id))
    .flatMap((claim) => {
      const old = wordSet(claim.statement);
      return readings.flatMap((reading, index) => {
        // A reading that already is some claim, word for word, can still retire a proposal.
        if (taken.has(index) && claim.standing !== 'undecided') return [];
        const score = wordSimilarity(claim.statement, reading.statement);
        const passage = samePassage(claim, reading);
        if (score < (passage ? ALIKE_SAME_PASSAGE : ALIKE)) return [];

        const cited = claim.passages.find(
          (p) => p.segmentId === reading.segmentId || p.segmentId === null,
        );
        const change = cited ? changeOf(claim, cited.segmentId) : null;
        const difference = differenceOf(claim, reading);
        // Different because the line says something else, and not only another way to put it.
        const reworded =
          change !== null &&
          ([...old].some((word) => change.gone.has(word)) ||
            [...wordSet(reading.statement)].some((w) => change.added.has(w) && !old.has(w)));
        if (!reworded) {
          if (passage && difference !== null) doubtful.add(claim.id);
          return passage && score >= PARAPHRASE && difference === null
            ? [{ claim, index, score, same: true }]
            : [];
        }
        // A new wording of something refused is a new question, not the refused one again.
        if (claim.standing === 'declined') return [];
        const explained =
          difference === null ||
          (!difference.reordered &&
            [...difference.gone].every((word) => change.gone.has(word)) &&
            [...difference.added].every((word) => change.added.has(word)));
        if (!explained) {
          doubtful.add(claim.id);
          return [];
        }
        return [{ claim, index, score, same: false }];
      });
    })
    .sort((a, b) => b.score - a.score || order[b.claim.standing] - order[a.claim.standing]);
  for (const { claim, index, same } of pairs) {
    if (matched.has(claim.id)) continue;
    if (!taken.has(index)) {
      settle(claim, index, same);
    } else if (!same && claim.standing === 'undecided' && plan.readings[index]!.same !== null) {
      // As when a correction is undone: the line says again what is already held.
      matched.add(claim.id);
      fates.set(claim.id, { fate: 'superseded', by: index });
    }
  }

  for (const claim of prior) {
    if (claim.standing !== 'undecided') continue;
    const fate = fates.get(claim.id);
    if (fate) {
      plan.undecided.push({
        id: claim.id,
        ...fate,
        // The model repeating itself does not settle what a correction put in question.
        marked: fate.fate === 'kept' && isUnsettled(claim),
      });
      continue;
    }
    // Not found again, or not surely: it stays. It is marked if a line it cites was corrected, if
    // it uses a word the correction took out of the note, or if the reading now says otherwise.
    const { gone } = lineDiff(whole(claim.readFrom), now);
    const present = wordSet(now);
    const marked =
      doubtful.has(claim.id) ||
      claim.passages.some((p) => changeOf(claim, p.segmentId) !== null) ||
      [...wordSet(claim.statement)].some((word) => gone.has(word) && !present.has(word));
    plan.undecided.push({ id: claim.id, fate: 'left', by: null, marked });
  }
  return plan;
}

/** A statement without the capital that only opens it. */
const inside = (statement: string): string => statement.trim().replace(/^\S+/, '');
