import type { TenantClient } from '@robbie-brain/db';
import {
  lineWords,
  normaliseStatement,
  passageIsIn,
  planRereading,
  type PriorClaim,
  type SpokenLine,
} from '@robbie-brain/domain';
import {
  ensureEntities,
  insertSupport,
  flagDependents,
  linkable,
  linkEntities,
  lockClaims,
  proposeClaimHandler,
  type ProposeClaimPayload,
} from '../../cognition/application/handlers.js';
import { wordsHash } from '../../cognition/application/corrected-sources.js';
import type {
  CommandInput,
  HandlerOutcome,
  RelatedChange,
} from '../../journal/application/command-bus.js';

/**
 * Whether an extraction result still speaks about the note as it is, and what a second reading
 * of a corrected note does to the claims of the first (ADR 0028).
 */

const RANK = ['public', 'internal', 'confidential', 'secret'] as const;
export type SensitivityLevel = (typeof RANK)[number];
export const sensitivityRank = (level: string): number => RANK.indexOf(level as never);

/** The words of the result are not the words of the note any more. */
export class StaleReading extends Error {
  constructor() {
    super('the note was corrected after this reading began');
    this.name = 'StaleReading';
  }
}

export interface ReadSegments {
  evidence_id?: string;
  text_version?: number;
  segments?: { segment_id: string; text: string; speaker?: string | null }[];
}

/**
 * Lock the note a result is about and refuse the result if the note changed since the job was
 * made. Called in every transaction that writes a result, after the job lease and before any
 * claim: a correction takes the same row first, so it lands entirely before or entirely after.
 *
 * A job queued before jobs carried a version is compared by its words instead.
 */
export async function requireCurrentReading(
  client: TenantClient,
  payload: ReadSegments,
): Promise<{ evidenceIds: string[]; textVersion: number }> {
  const shown = payload.segments ?? [];
  const { rows } = await client.query<{ id: string; text_version: number }>(
    `SELECT e.id, e.text_version FROM evidence e
      WHERE e.id = $2::uuid
         OR e.id IN (SELECT s.evidence_id FROM document_segments s
                      WHERE s.id = ANY($1::uuid[]) AND s.deleted_at IS NULL)
      ORDER BY e.id
        FOR UPDATE`,
    [shown.map((s) => s.segment_id), payload.evidence_id ?? null],
  );
  if (payload.text_version !== undefined) {
    // A note that is gone has no words to be current about; its segments are refused one by one.
    const note = rows.find((row) => row.id === payload.evidence_id);
    if (note && note.text_version !== payload.text_version) throw new StaleReading();
  } else {
    const current = await client.query<{ id: string; text: string; speaker: string | null }>(
      `SELECT id, COALESCE(egress_text, content) AS text, redact_secrets(speaker) AS speaker
         FROM document_segments WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
      [shown.map((s) => s.segment_id)],
    );
    const now = new Map(current.rows.map((row) => [row.id, row]));
    for (const segment of shown) {
      const line = now.get(segment.segment_id);
      if (!line) continue;
      const read = lineWords({
        content: segment.text,
        // Jobs from before speakers travelled with the text say nothing about them.
        speaker: segment.speaker === undefined ? line.speaker : segment.speaker,
      });
      if (read !== lineWords({ content: line.text, speaker: line.speaker })) {
        throw new StaleReading();
      }
    }
  }
  return {
    evidenceIds: rows.map((row) => row.id),
    textVersion: Math.max(1, ...rows.map((row) => row.text_version)),
  };
}

/** One claim of the result that passed the grounding checks, ready to be proposed. */
export interface GroundedClaim {
  proposal: ProposeClaimPayload & {
    sensitivity: string;
    support: { evidenceId: string; segmentId: string; excerpt: string }[];
  };
}

export interface RereadPayload {
  evidenceId: string;
  jobId: string;
  claims: GroundedClaim[];
}

export interface RereadResult {
  proposed: number;
  duplicates: number;
  kept: number;
  superseded: number;
  corrections: number;
  /** Proposals left in review with a warning they did not have. */
  marked: number;
}

interface PriorRow {
  id: string;
  statement: string;
  review_state: string;
  sensitivity: string;
  mission_id: string | null;
  proposed_correction_of: string | null;
  declined: boolean;
  extracted: boolean;
  accept_needs_version: boolean;
  names: string[];
  created_at: Date;
  read_from: ReadSegments | null;
  cites:
    { id: string; segment_id: string | null; excerpt: string | null; marked: boolean }[] | null;
}

/**
 * Apply the new reading of a corrected note, whole or not at all.
 *
 * What it may change is narrow on purpose: proposals an extraction made, that nobody has
 * decided, about THIS note, and only for a new claim from the same corrected line (`planRereading`).
 * Not a claim a person accepted or wrote, not another agent's proposal, not another note's. It
 * never makes a proposal easier to accept: `accept_needs_version` is not its to clear. Everything it adds goes through the ordinary proposal and waits
 * for a person (ADR 0006, ADR 0023). The caller holds the job lease and the note's row.
 */
export async function rereadNoteHandler(
  client: TenantClient,
  input: CommandInput<RereadPayload>,
): Promise<HandlerOutcome<RereadResult>> {
  const { payload } = input;
  const result: RereadResult = {
    proposed: 0,
    duplicates: 0,
    kept: 0,
    superseded: 0,
    corrections: 0,
    marked: 0,
  };
  const related: RelatedChange[] = [];

  const about = await client.query<{ id: string }>(
    // The note's own claims, and what a person wrote in place of one of them, which may cite
    // nothing.
    `WITH RECURSIVE about AS (
       SELECT claim_id AS id FROM claim_support WHERE evidence_id = $1 AND deleted_at IS NULL
       UNION
       SELECT c.id FROM claims c JOIN about a ON c.supersedes = a.id
     )
     SELECT id FROM about`,
    [payload.evidenceId],
  );
  const ids = about.rows.map((row) => row.id);
  await lockClaims(client, ids);

  const { rows: found } = await client.query<PriorRow>(
    `SELECT c.id, c.statement, c.review_state, c.sensitivity, c.mission_id,
            c.proposed_correction_of, c.accept_needs_version, c.created_at,
            ARRAY(SELECT e.canonical_name FROM claim_entities l JOIN entities e ON e.id = l.entity_id
                   WHERE l.claim_id = c.id) AS names,
            (c.review_state = 'rejected'
             OR (c.retracted_at IS NOT NULL AND c.retracted_by IS NOT NULL)
             OR (c.review_state = 'superseded' AND EXISTS (
                   SELECT 1 FROM claims n WHERE n.id = c.superseded_by AND n.created_by IS NOT NULL
                 ))) AS declined,
            -- The extractor's own. An agent is a service principal too, and its proposal waits for
            -- a person whatever it says about where it came from (ADR 0029).
            (j.id IS NOT NULL AND EXISTS (SELECT 1 FROM service_principals sp
                                           WHERE sp.id = c.created_by_sp AND sp.kind <> 'agent'))
              AS extracted,
            j.payload AS read_from,
            (SELECT json_agg(json_build_object('id', s.id, 'segment_id', s.segment_id,
                                               'excerpt', s.excerpt,
                                               'marked', s.source_corrected_at IS NOT NULL)
                             ORDER BY s.created_at)
               FROM claim_support s
              WHERE s.claim_id = c.id AND s.evidence_id = $2 AND s.deleted_at IS NULL) AS cites
       FROM claims c
       LEFT JOIN ai_jobs j ON j.id = c.job_id AND j.job_type = 'extract_claims'
      WHERE c.id = ANY($1::uuid[]) AND c.deleted_at IS NULL
      ORDER BY c.created_at, c.id`,
    [ids, payload.evidenceId],
  );

  const segments = await client.query<{
    id: string;
    text: string;
    speaker: string | null;
    was: string;
    was_speaker: string | null;
    edited_at: Date | null;
  }>(
    `SELECT id, COALESCE(egress_text, content) AS text, redact_secrets(speaker) AS speaker,
            redact_secrets(CASE WHEN edited_at IS NULL THEN content
                                ELSE COALESCE(original_content, content) END) AS was,
            redact_secrets(CASE WHEN edited_at IS NULL THEN speaker
                                ELSE original_speaker END) AS was_speaker,
            edited_at
       FROM document_segments WHERE evidence_id = $1 AND deleted_at IS NULL ORDER BY ordinal`,
    [payload.evidenceId],
  );
  const lines = new Map(
    segments.rows.map((s): [string, SpokenLine] => [s.id, { content: s.text, speaker: s.speaker }]),
  );
  /** The lines a claim was made from: what its job showed the model, or else the transcript. */
  const readFrom = (row: PriorRow): Map<string, SpokenLine> => {
    const shown = row.read_from?.segments ?? [];
    const machine = new Map(segments.rows.map((s) => [s.id, s]));
    if (shown.length > 0) {
      return new Map(
        shown.map((s) => [
          s.segment_id,
          {
            content: s.text,
            // Jobs from before speakers travelled with the text say nothing about them.
            speaker:
              s.speaker === undefined
                ? (machine.get(s.segment_id)?.was_speaker ?? null)
                : s.speaker,
          },
        ]),
      );
    }
    return new Map(
      segments.rows.map((s) => [
        s.id,
        s.edited_at !== null && row.created_at >= s.edited_at
          ? { content: s.text, speaker: s.speaker }
          : { content: s.was, speaker: s.was_speaker },
      ]),
    );
  };

  const undecided = (row: PriorRow): boolean =>
    ['proposed', 'tentative'].includes(row.review_state) && row.extracted;
  const standingOf = (row: PriorRow): PriorClaim['standing'] | null =>
    row.declined
      ? 'declined'
      : row.review_state === 'accepted'
        ? 'accepted'
        : undecided(row)
          ? 'undecided'
          : null;
  const rowOf = new Map(found.map((row) => [row.id, row]));
  const prior = found.flatMap((row): PriorClaim[] => {
    const standing = standingOf(row);
    if (standing === null) return [];
    return [
      {
        id: row.id,
        standing,
        statement: row.statement,
        names: row.names,
        passages: (row.cites ?? []).map((cite) => ({
          segmentId: cite.segment_id,
          excerpt: cite.excerpt,
        })),
        readFrom: readFrom(row),
      },
    ];
  });
  const plan = planRereading(
    prior,
    payload.claims.map(({ proposal }) => ({
      statement: proposal.statement,
      names: (proposal.entities ?? []).map((entity) => entity.name),
      segmentId: proposal.support[0]!.segmentId,
      quote: proposal.support[0]!.excerpt,
    })),
    lines,
  );

  // The same sentence already held elsewhere in the space is not proposed again (ADR 0022).
  const others = await client.query<{ id: string; statement: string; sensitivity: string }>(
    `SELECT id, statement, sensitivity FROM claims
      WHERE space_id = $1 AND deleted_at IS NULL AND retracted_at IS NULL
        AND review_state IN ('proposed','tentative','accepted')`,
    [input.spaceId],
  );
  const held = new Map<string, { id: string; rank: number }>();
  const hold = (statement: string, id: string, sensitivity: string): void => {
    const key = normaliseStatement(statement);
    const rank = sensitivityRank(sensitivity);
    if ((held.get(key)?.rank ?? -1) < rank) held.set(key, { id, rank });
  };
  for (const row of others.rows) hold(row.statement, row.id, row.sensitivity);

  // The names of every claim at once, in one order (`ensureEntities`).
  await ensureEntities(
    client,
    { organizationId: input.organizationId, spaceId: input.spaceId, actorId: null },
    [
      ...new Map(
        payload.claims.flatMap(({ proposal }, index) => {
          const { propose, same } = plan.readings[index]!;
          const kept = same !== null && plan.undecided.some((u) => u.id === same);
          return propose || kept ? linkable(proposal.entities ?? []).map((e) => [e.key, e]) : [];
        }) as [string, ReturnType<typeof linkable>[number]][],
      ).values(),
    ],
  );

  /** Which claim each reading ended up as: the one it confirmed, or the one it made. */
  const becameClaim: (string | null)[] = [];
  for (const [index, { proposal }] of payload.claims.entries()) {
    const decision = plan.readings[index]!;
    if (!decision.propose) {
      result.duplicates += 1;
      becameClaim.push(decision.same);
      continue;
    }
    const duplicate = held.get(normaliseStatement(proposal.statement));
    if (duplicate && duplicate.rank >= sensitivityRank(proposal.sensitivity)) {
      result.duplicates += 1;
      becameClaim.push(duplicate.id);
      continue;
    }
    const replaced = plan.undecided
      .filter((u) => u.fate === 'superseded' && u.by === index)
      .map((u) => rowOf.get(u.id)!);
    const carried = replaced.find((row) => {
      const target = row.proposed_correction_of;
      return target !== null && isAccepted(rowOf.get(target));
    });
    const correctionOf = decision.correctionOf ?? carried?.proposed_correction_of ?? null;
    const missionId =
      replaced.find((row) => row.mission_id !== null)?.mission_id ??
      (correctionOf ? rowOf.get(correctionOf)?.mission_id : null) ??
      null;

    const made = await proposeClaimHandler(client, {
      ...input,
      payload: { ...proposal, ...(missionId ? { missionId } : {}) },
    });
    const claimId = made.aggregateId;
    if (correctionOf !== null) {
      await client.query('UPDATE claims SET proposed_correction_of = $2 WHERE id = $1', [
        claimId,
        correctionOf,
      ]);
      result.corrections += 1;
    }
    hold(proposal.statement, claimId, proposal.sensitivity);
    becameClaim.push(claimId);
    result.proposed += 1;
    related.push({
      aggregateType: 'claim',
      aggregateId: claimId,
      events: made.events,
      audit: { action: made.audit.action, detail: made.audit.detail },
      ...(made.missionId ? { missionId: made.missionId } : {}),
    });
  }

  for (const { id, fate, by, marked } of plan.undecided) {
    const row = rowOf.get(id)!;
    const mission = row.mission_id ? { missionId: row.mission_id } : {};
    if (marked && fate !== 'superseded' && !(row.cites ?? []).some((cite) => cite.marked)) {
      await markFromReading(client, row, lines);
      result.marked += 1;
      related.push({
        aggregateType: 'claim',
        aggregateId: id,
        events: [
          {
            type: 'claim.source_marked',
            payload: { claim_id: id, evidence_id: payload.evidenceId, job_id: payload.jobId },
          },
        ],
        ...mission,
      });
    }
    if (fate === 'kept') {
      result.kept += 1;
      const confirmed = await confirmFromReading(
        client,
        input,
        row,
        payload.claims[by!]!.proposal,
        lines,
        marked,
      );
      if (!confirmed) continue;
      related.push({
        aggregateType: 'claim',
        aggregateId: id,
        events: [
          {
            type: 'claim.source_confirmed',
            payload: { claim_id: id, evidence_id: payload.evidenceId, job_id: payload.jobId },
          },
        ],
        ...mission,
      });
    }
    if (fate !== 'superseded') continue;
    const replacement = by === null ? null : (becameClaim[by] ?? null);
    result.superseded += 1;
    await client.query(
      `UPDATE claims
          SET review_state = 'superseded', superseded_by = $2, valid_to = now(),
              retraction_reason = 'The note it was read from was corrected and read again.',
              needs_review_reason = NULL, needs_review_since = NULL, needs_review_origin = NULL,
              updated_at = now()
        WHERE id = $1`,
      [id, replacement],
    );
    const { flagged } = await flagDependents(
      client,
      id,
      'A claim this one depends on was replaced after its source was corrected.',
    );
    related.push({
      aggregateType: 'claim',
      aggregateId: id,
      events: [
        {
          type: 'claim.superseded',
          payload: {
            claim_id: id,
            superseded_by: replacement,
            evidence_id: payload.evidenceId,
            job_id: payload.jobId,
            ...(flagged.length > 0
              ? { flagged_dependent_ids: flagged.map((f) => f.claim_id) }
              : {}),
          },
        },
      ],
      audit: { action: 'claim.supersede', detail: { superseded_by: replacement } },
      ...mission,
    });
  }

  return {
    aggregateType: 'evidence',
    aggregateId: payload.evidenceId,
    events: [
      {
        type: 'transcript.reread',
        payload: { evidence_id: payload.evidenceId, job_id: payload.jobId, ...result },
      },
    ],
    related,
    audit: {
      action: 'transcript.reread',
      resourceType: 'evidence',
      resourceId: payload.evidenceId,
      detail: { job_id: payload.jobId, ...result },
    },
    result,
  };
}

const isAccepted = (row: PriorRow | undefined): boolean =>
  row !== undefined && row.review_state === 'accepted' && !row.declined;

/**
 * The new reading puts this proposal in question, or could not replace it for certain. The mark
 * holds the words its citations have now: this line was not necessarily the one corrected.
 */
async function markFromReading(
  client: TenantClient,
  row: PriorRow,
  lines: ReadonlyMap<string, SpokenLine>,
): Promise<void> {
  for (const cite of row.cites ?? []) {
    const line = cite.segment_id === null ? undefined : lines.get(cite.segment_id);
    await client.query(
      `UPDATE claim_support SET source_corrected_at = now(), source_hash = $2 WHERE id = $1`,
      [cite.id, wordsHash(line ? [line] : [...lines.values()])],
    );
  }
  await client.query(
    'UPDATE claims SET accept_needs_version = true, updated_at = now() WHERE id = $1',
    [row.id],
  );
}

/**
 * The new reading says what this proposal says. It keeps its id and its words, and its citation
 * is moved onto the present text if it pointed at words that changed, unless the correction put
 * its meaning in question ([marked]): then the citation and its mark wait for a person. Returns
 * whether anything about it moved.
 */
async function confirmFromReading(
  client: TenantClient,
  input: CommandInput<RereadPayload>,
  row: PriorRow,
  proposal: GroundedClaim['proposal'],
  lines: ReadonlyMap<string, SpokenLine>,
  marked: boolean,
): Promise<boolean> {
  const cites = row.cites ?? [];
  const outdated =
    !marked &&
    cites.some(
      (cite) =>
        cite.marked ||
        cite.segment_id === null ||
        (cite.excerpt !== null &&
          !passageIsIn(cite.excerpt, lines.get(cite.segment_id)?.content ?? '')),
    );
  if (outdated) {
    await client.query('UPDATE claim_support SET deleted_at = now() WHERE id = ANY($1::uuid[])', [
      cites.map((cite) => cite.id),
    ]);
    await insertSupport(
      client,
      { organizationId: input.organizationId, spaceId: input.spaceId, actorId: null },
      row.id,
      proposal.support,
    );
  }
  // The note may have become more sensitive with the correction; never less (ADR 0022).
  const raised = sensitivityRank(proposal.sensitivity) > sensitivityRank(row.sensitivity);
  if (raised) {
    await client.query('UPDATE claims SET sensitivity = $2, updated_at = now() WHERE id = $1', [
      row.id,
      proposal.sensitivity,
    ]);
  }
  const linked = await linkEntities(
    client,
    { organizationId: input.organizationId, spaceId: input.spaceId, actorId: null },
    row.id,
    proposal.entities ?? [],
  );
  return outdated || raised || linked > 0;
}
