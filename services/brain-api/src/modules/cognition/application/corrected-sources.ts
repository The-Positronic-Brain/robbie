import type { TenantClient } from '@robbie-brain/db';
import { hashContent, lineWords, passageWasLost, passageIsIn } from '@robbie-brain/domain';
import type { RelatedChange } from '../../journal/application/command-bus.js';
import { flagDependents, lockClaimsOfSpace } from './handlers.js';

/**
 * What a correction of a note's words does to the claims already made from it (ADR 0028).
 *
 * Nothing here rewrites, withdraws or replaces a claim, and nothing here can make one believed.
 * An undecided proposal is marked, so that accepting it takes a person who saw it after the
 * change. An accepted claim is put in doubt when the passage it quotes is gone, and that doubt
 * is taken back when the passage returns.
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

const lineHash = (line: LineReading): string => hashContent(lineWords(line));

const bothTexts = (line: LineReading): string =>
  line.egress === null ? line.content : `${line.content}\n${line.egress}`;

const LOST =
  'The transcript this claim quotes was corrected, and no longer contains the passage it quotes.';
const DEPENDS_ON_LOST =
  'A claim this one depends on quotes a passage its corrected source no longer contains.';

/**
 * Lock the claims, in id order, against a person deciding them meanwhile.
 *
 * NO KEY UPDATE, not UPDATE: it conflicts with accepting, retracting and correcting, which is
 * the point, and not with a row that merely references the claim.
 */
export async function lockClaims(
  client: TenantClient,
  spaceId: string,
  ids: readonly string[],
): Promise<void> {
  await lockClaimsOfSpace(client, spaceId);
  await client.query(
    'SELECT id FROM claims WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE',
    [ids],
  );
}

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
      WHERE segment_id = ANY($1::uuid[]) AND deleted_at IS NULL`,
    [[...changed.keys()]],
  );
  if (citing.rows.length === 0) return outcome;
  const ids = citing.rows.map((row) => row.claim_id);
  await lockClaims(client, scope.spaceId, ids);

  // Read after the locks: a person may have decided one of these while this waited.
  const { rows } = await client.query<{
    id: string;
    claim_id: string;
    segment_id: string;
    excerpt: string | null;
    support_type: string;
    source_hash: string | null;
    review_state: string;
    mission_id: string | null;
    created_at: Date;
  }>(
    `SELECT s.id, s.claim_id, s.segment_id, s.excerpt, s.support_type, s.source_hash,
            c.review_state, c.mission_id, c.created_at
       FROM claim_support s JOIN claims c ON c.id = s.claim_id
      WHERE s.segment_id = ANY($1::uuid[]) AND c.id = ANY($2::uuid[]) AND s.deleted_at IS NULL
        AND c.deleted_at IS NULL AND c.retracted_at IS NULL
        AND c.review_state IN ('proposed','tentative','accepted')
      ORDER BY s.claim_id, s.created_at`,
    [[...changed.keys()], ids],
  );

  const touched = new Map<
    string,
    { accepted: boolean; missionId: string | null; lost: boolean; intact: boolean }
  >();
  for (const row of rows) {
    const line = changed.get(row.segment_id)!;
    const corrected = madeBefore?.get(row.segment_id);
    if (corrected && row.created_at >= corrected) continue;
    const accepted = row.review_state === 'accepted';
    // A passage that counts against a claim does not stop supporting it by changing.
    if (accepted && row.support_type !== 'supports') continue;

    const intact =
      row.excerpt !== null
        ? passageIsIn(row.excerpt, bothTexts(line.after))
        : row.source_hash === lineHash(line.after);
    let mark: string | null | undefined;
    if (row.source_hash !== null) {
      // An undecided proposal needs the old words back; an accepted claim, only its passage.
      if (row.source_hash === lineHash(line.after) || (accepted && intact)) mark = null;
    } else if (accepted) {
      // With no quotation, the whole line is the passage.
      const lost =
        row.excerpt === null
          ? lineWords({ ...line.before, speaker: null }) !==
            lineWords({ ...line.after, speaker: null })
          : passageWasLost(row.excerpt, bothTexts(line.before), bothTexts(line.after));
      if (lost) mark = lineHash(line.before);
    } else {
      mark = lineHash(line.before);
    }

    if (mark === undefined && !accepted) continue;
    if (mark !== undefined) {
      await client.query(
        `UPDATE claim_support
            SET source_hash = $2,
                source_corrected_at = CASE WHEN $2::text IS NULL THEN NULL ELSE now() END
          WHERE id = $1`,
        [row.id, mark],
      );
    }
    const seen = touched.get(row.claim_id);
    touched.set(row.claim_id, {
      accepted,
      missionId: row.mission_id,
      lost: (seen?.lost ?? false) || typeof mark === 'string',
      intact: (seen?.intact ?? true) && (intact || mark === null),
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
    } else if (claim.lost) {
      // A doubt already there for another reason (a premise withdrawn) keeps its own words: it
      // is not this correction's to raise, nor later to clear.
      const raised = await client.query(
        `UPDATE claims SET needs_review_reason = $2, needs_review_since = now(),
                           needs_review_origin = id, updated_at = now()
          WHERE id = $1 AND (needs_review_since IS NULL
                             OR (needs_review_origin IS NOT NULL AND needs_review_origin <> id))
        RETURNING id`,
        [claimId, LOST],
      );
      effect = 'doubted';
      if (raised.rows.length > 0) {
        const cascade = await flagDependents(client, claimId, DEPENDS_ON_LOST, { origin: claimId });
        flagged = cascade.flagged.map((f) => f.claim_id);
      }
    } else if (!inQuestion && claim.intact) {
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
    await flagDependents(client, root.id, DEPENDS_ON_LOST, { origin: root.id, only: cleared });
  }
}
