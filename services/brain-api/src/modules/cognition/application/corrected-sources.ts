import type { TenantClient } from '@robbie-brain/db';
import {
  hashContent,
  lineWords,
  mayChangeMeaning,
  noteMayChangeMeaning,
  passageIsIn,
  passageWasLost,
} from '@robbie-brain/domain';
import type { RelatedChange } from '../../journal/application/command-bus.js';
import { flagDependents, lockClaims } from './handlers.js';

/**
 * What a correction of a note's words does to the claims already made from it (ADR 0028).
 *
 * Nothing here rewrites, withdraws or replaces a claim, and nothing here can make one believed.
 * An undecided proposal is marked, and from then on accepting it takes a person who names the
 * version they saw. An accepted claim is put in doubt when the passage it quotes is gone, or when
 * the change may alter what the line says about it (`mayChangeMeaning`); undoing the correction
 * takes that doubt back. A citation without a line cites the whole note, and only the lines that
 * bear on the claim count (`noteMayChangeMeaning`).
 */

export interface LineReading {
  content: string;
  /** The redacted text a model was shown, when the line holds a secret (ADR 0021). */
  egress: string | null;
  speaker: string | null;
}

export interface CorrectedLine {
  segmentId: string;
  before: LineReading;
  after: LineReading;
}

export interface ExaminedClaims {
  related: RelatedChange[];
  marked: number;
  doubted: number;
  restored: number;
}

/** Whether the correction changed what the line says or who says it, and not only its commas. */
export const wordsChanged = (line: CorrectedLine): boolean =>
  lineWords(line.before) !== lineWords(line.after);

/** Identifies the words of what a citation points at: one line, or all of them. */
export const wordsHash = (lines: readonly { content: string; speaker: string | null }[]): string =>
  hashContent(lines.map(lineWords).join('\n'));

const LOST =
  'The transcript this claim quotes was corrected, and no longer contains the passage it quotes.';
const REWORDED =
  'The transcript line this claim comes from was corrected in a way that may change what it says.';
const DEPENDS_ON_DOUBTFUL =
  'A claim this one depends on came from a source that was corrected since.';

/**
 * Examine every live claim that cites one of [lines]. The caller holds the note's row and its
 * segments, in that order.
 *
 * [madeBefore] limits it to claims made before each line was corrected, for a note corrected
 * before the server did this at the time.
 */
export async function examineClaimsCiting(
  client: TenantClient,
  scope: { spaceId: string; evidenceId: string },
  lines: readonly CorrectedLine[],
  madeBefore?: ReadonlyMap<string, Date>,
): Promise<ExaminedClaims> {
  const changed = new Map(lines.filter(wordsChanged).map((line) => [line.segmentId, line]));
  const outcome: ExaminedClaims = { related: [], marked: 0, doubted: 0, restored: 0 };
  if (changed.size === 0) return outcome;

  const citing = await client.query<{ claim_id: string }>(
    `SELECT DISTINCT claim_id FROM claim_support
      WHERE deleted_at IS NULL
        AND (segment_id = ANY($1::uuid[]) OR (evidence_id = $2 AND segment_id IS NULL))`,
    [[...changed.keys()], scope.evidenceId],
  );
  if (citing.rows.length === 0) return outcome;
  const ids = citing.rows.map((row) => row.claim_id);
  await lockClaims(client, ids);

  // Read after the locks: a person may have decided one of these while this waited.
  const { rows } = await client.query<{
    id: string;
    claim_id: string;
    segment_id: string | null;
    excerpt: string | null;
    support_type: string;
    source_hash: string | null;
    marked: boolean;
    source_meaning_changed: boolean;
    review_state: string;
    mission_id: string | null;
    created_at: Date;
    names: string;
  }>(
    `SELECT s.id, s.claim_id, s.segment_id, s.excerpt, s.support_type, s.source_hash,
            s.source_corrected_at IS NOT NULL AS marked,
            s.source_meaning_changed, c.review_state, c.mission_id, c.created_at,
            concat_ws(' ', c.statement,
              (SELECT string_agg(concat_ws(' ', e.canonical_name,
                        (SELECT string_agg(a.alias, ' ') FROM entity_aliases a
                          WHERE a.entity_id = e.id)), ' ')
                 FROM claim_entities l JOIN entities e ON e.id = l.entity_id
                WHERE l.claim_id = c.id)) AS names
       FROM claim_support s JOIN claims c ON c.id = s.claim_id
      WHERE (s.segment_id = ANY($1::uuid[]) OR (s.evidence_id = $3 AND s.segment_id IS NULL))
        AND c.id = ANY($2::uuid[]) AND s.deleted_at IS NULL
        AND c.deleted_at IS NULL AND c.retracted_at IS NULL
        AND c.review_state IN ('proposed','tentative','accepted')
      ORDER BY s.claim_id, s.created_at`,
    [[...changed.keys()], ids, scope.evidenceId],
  );

  // For citations of the note without a line: all its lines, in order, as they are now.
  const note = rows.some((row) => row.segment_id === null)
    ? (
        await client.query<LineReading & { id: string }>(
          `SELECT id, content, speaker, egress_text AS egress FROM document_segments
            WHERE evidence_id = $1 AND deleted_at IS NULL ORDER BY ordinal`,
          [scope.evidenceId],
        )
      ).rows
    : [];

  const touched = new Map<
    string,
    { accepted: boolean; missionId: string | null; doubt: string | null; cleared: boolean }
  >();
  for (const row of rows) {
    const madeAfter = (segmentId: string): boolean => {
      const at = madeBefore?.get(segmentId);
      return at !== undefined && row.created_at >= at;
    };
    const cited = (row.segment_id === null ? [...changed.values()] : [changed.get(row.segment_id)!])
      // A claim made from the corrected words is not touched by the correction.
      .filter((line) => !madeAfter(line.segmentId));
    if (cited.length === 0) continue;
    const accepted = row.review_state === 'accepted';
    // A passage that counts against a claim does not stop supporting it by changing.
    if (accepted && row.support_type !== 'supports') continue;

    const was = new Map(cited.map((line) => [line.segmentId, line.before]));
    const [before, after] =
      row.segment_id === null
        ? [note.map((line) => was.get(line.id) ?? line), note]
        : [[cited[0]!.before], [cited[0]!.after]];
    const text = (side: readonly { content: string }[], egress: (string | null)[]): string =>
      [side.map((l) => l.content).join(' '), ...egress.filter((t) => t !== null)].join('\n');
    const textBefore = text(
      before,
      cited.map((line) => line.before.egress),
    );
    const textAfter = text(
      after,
      cited.map((line) => line.after.egress),
    );

    const undone = row.source_hash !== null && row.source_hash === wordsHash(after);
    const altered =
      row.segment_id === null
        ? noteMayChangeMeaning(
            note.map((line) => ({ before: was.get(line.id) ?? line, after: line })),
            row.names,
            row.excerpt,
          )
        : mayChangeMeaning(cited[0]!.before, cited[0]!.after, row.names);
    const lost = row.excerpt !== null && passageWasLost(row.excerpt, textBefore, textAfter);
    const intact = row.excerpt === null || passageIsIn(row.excerpt, textAfter);
    // An undecided proposal needs the old words back. So does an accepted claim whose meaning
    // was in question; one that only lost its passage needs the passage.
    const settled = undone || (accepted && !row.source_meaning_changed && !altered && intact);

    const cleared = row.marked && settled;
    const mark = !settled && (row.marked || !accepted || lost || altered);
    await client.query(
      `UPDATE claim_support
          SET source_hash = CASE WHEN $2 THEN NULL ELSE COALESCE(source_hash, $3) END,
              source_corrected_at = CASE WHEN $4 THEN COALESCE(source_corrected_at, now()) END,
              source_meaning_changed = $4 AND (source_meaning_changed OR $5)
        WHERE id = $1`,
      [row.id, undone, wordsHash(before), mark, altered],
    );
    if (!cleared && !mark) continue;
    const seen = touched.get(row.claim_id);
    touched.set(row.claim_id, {
      accepted,
      missionId: row.mission_id,
      doubt: seen?.doubt ?? (cleared ? null : lost ? LOST : altered ? REWORDED : null),
      cleared: (seen?.cleared ?? false) || cleared,
    });
  }

  const cleared: string[] = [];
  for (const [claimId, claim] of touched) {
    const still = await client.query(
      `SELECT 1 FROM claim_support
        WHERE claim_id = $1 AND deleted_at IS NULL AND source_corrected_at IS NOT NULL LIMIT 1`,
      [claimId],
    );
    const inQuestion = still.rows.length > 0;
    let effect: 'marked' | 'doubted' | 'restored' | null = null;
    let flagged: string[] = [];

    if (!claim.accepted) {
      effect = inQuestion ? 'marked' : 'restored';
      if (inQuestion) {
        // It outlives the mark: neither a model repeating the claim nor the words coming back
        // says which wording an accept already on its way was aimed at.
        await client.query(
          'UPDATE claims SET accept_needs_version = true, updated_at = now() WHERE id = $1',
          [claimId],
        );
      }
    } else if (claim.doubt !== null) {
      // A doubt already there for another reason (a premise withdrawn) keeps its own words: it
      // is not this correction's to raise, nor later to clear.
      const raised = await client.query(
        `UPDATE claims SET needs_review_reason = $2, needs_review_since = now(),
                           needs_review_origin = id, updated_at = now()
          WHERE id = $1 AND (needs_review_since IS NULL
                             OR (needs_review_origin IS NOT NULL AND needs_review_origin <> id))
        RETURNING id`,
        [claimId, claim.doubt],
      );
      effect = 'doubted';
      if (raised.rows.length > 0) {
        const cascade = await flagDependents(client, claimId, DEPENDS_ON_DOUBTFUL, {
          origin: claimId,
        });
        flagged = cascade.flagged.map((f) => f.claim_id);
      }
    } else if (!inQuestion && claim.cleared) {
      const { rows: lifted } = await client.query<{ id: string }>(
        `UPDATE claims SET needs_review_reason = NULL, needs_review_since = NULL,
                           needs_review_origin = NULL, updated_at = now()
          WHERE needs_review_origin = $1 AND space_id = $2
        RETURNING id`,
        [claimId, scope.spaceId],
      );
      cleared.push(...lifted.map((row) => row.id));
      if (lifted.length > 0) effect = 'restored';
    }
    if (effect === null) continue;
    outcome[effect] += 1;
    outcome.related.push({
      aggregateType: 'claim',
      aggregateId: claimId,
      events: [
        {
          type: `claim.source_${effect}`,
          payload: {
            claim_id: claimId,
            evidence_id: scope.evidenceId,
            ...(flagged.length > 0 ? { flagged_dependent_ids: flagged } : {}),
          },
        },
      ],
      ...(claim.missionId ? { missionId: claim.missionId } : {}),
    });
  }

  if (cleared.length > 0) await flagAgain(client, scope.spaceId, cleared);
  return outcome;
}

/**
 * A claim whose doubt was just cleared may rest on another claim that is still in doubt for the
 * same kind of reason, which had not been recorded because one doubt hides the next.
 */
async function flagAgain(
  client: TenantClient,
  spaceId: string,
  cleared: readonly string[],
): Promise<void> {
  const { rows: roots } = await client.query<{ id: string }>(
    `SELECT id FROM claims
      WHERE space_id = $1 AND needs_review_origin = id AND deleted_at IS NULL
        AND retracted_at IS NULL AND review_state = 'accepted'
      ORDER BY needs_review_since, id`,
    [spaceId],
  );
  for (const root of roots) {
    await flagDependents(client, root.id, DEPENDS_ON_DOUBTFUL, { origin: root.id, only: cleared });
  }
}
