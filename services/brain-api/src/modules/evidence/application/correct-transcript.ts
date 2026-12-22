import { refreshDerivedTitle, type TenantClient } from '@robbie-brain/db';
import type { CommandInput, HandlerOutcome } from '../../journal/application/command-bus.js';
import {
  examineClaimsCiting,
  wordsChanged,
  type CorrectedLine,
} from '../../cognition/application/corrected-sources.js';
import { badRequest, forbidden, notFound } from '../../../platform/problem.js';

/**
 * transcript.correct — a person fixes what the machine heard (spec §3.9, §11.3, §18).
 *
 * Transcription mishears names, jargon, and anything said over a passing bus, and a transcript
 * nobody can fix is one nobody can cite. This is the repair.
 *
 * Three properties hold it together:
 *
 *   - **The recording is untouched.** Audio is the evidence and is content-addressed; the
 *     transcript is derived material (§3.9). Nothing here can alter what was said, only the
 *     system's reading of it.
 *   - **The machine's version survives.** `original_content` keeps the model's own output from
 *     the first correction onward, so "what did the model actually produce, and who changed it"
 *     stays answerable (§0.5) — and so a correction can be undone.
 *   - **Segment ids do not move.** `claim_support.segment_id` cites a span of a recording, and
 *     that span is the same span after a word in it is spelled correctly. Superseding the row
 *     the way a claim correction does (§11.3) would break every citation into it in order to
 *     record a typo.
 *
 * And it reaches what was made from the old words: the claims that cite a changed line are
 * examined in this transaction, and the note is queued to be read again (ADR 0028).
 */

export interface CorrectTranscriptPayload {
  evidenceId: string;
  segments: { id: string; content?: string; speaker?: string | null }[];
}

export interface CorrectTranscriptResult {
  evidenceId: string;
  corrected: number;
  reverted: number;
}

interface SegmentRow {
  id: string;
  content: string;
  speaker: string | null;
  original_content: string | null;
  original_speaker: string | null;
  edited_at: string | null;
  egress_text: string | null;
}

export async function correctTranscriptHandler(
  client: TenantClient,
  input: CommandInput<CorrectTranscriptPayload>,
): Promise<HandlerOutcome<CorrectTranscriptResult>> {
  const { payload } = input;

  /**
   * People only. §3.4 — a model may propose, a person accepts — and a transcript correction is
   * the person's side of exactly that arrangement. An agent that could silently rewrite a
   * transcript could launder its own output into evidence a human already reviewed.
   */
  if (input.actor.type !== 'user') {
    throw forbidden('Only a person can correct a transcript (spec §3.4).');
  }

  const ids = payload.segments.map((segment) => segment.id);
  if (new Set(ids).size !== ids.length) {
    throw badRequest('The same segment appears twice in one correction.');
  }

  const evidence = await client.query<{ id: string; ingest_state: string }>(
    `SELECT id, ingest_state FROM evidence
     WHERE id = $1 AND kind = 'audio' AND deleted_at IS NULL`,
    [payload.evidenceId],
  );
  if (!evidence.rows[0]) throw notFound();

  /**
   * Every id must belong to this recording.
   *
   * The query is filtered by `evidence_id` as well as by id, and a short result is a 404 rather
   * than a partial success. A caller who could correct one segment and be told the others were
   * "not applied" would have a probe for whether a given segment id exists at all — §8.4 is
   * explicit that a cross-tenant miss must be indistinguishable from an id that was never
   * issued, and RLS makes both of them zero rows here.
   */
  // The note row first, then its segments: a model title being applied holds the same row
  // lock while it compares its source text (apply-title.ts), so a title made from the old
  // words either lands before this correction (which then re-derives it) or sees the new words
  // and is refused. Without it the two could interleave and restore a stale title.
  await client.query(`SELECT id FROM evidence WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [
    payload.evidenceId,
  ]);
  const found = await client.query<SegmentRow>(
    `SELECT id, content, speaker, original_content, original_speaker, edited_at,
            egress_text
       FROM document_segments
      WHERE evidence_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL
      FOR UPDATE`,
    [payload.evidenceId, ids],
  );
  if (found.rows.length !== ids.length) throw notFound();

  const current = new Map(found.rows.map((row) => [row.id, row]));
  const changed: string[] = [];
  const lines: CorrectedLine[] = [];
  let corrected = 0;
  let reverted = 0;

  for (const patch of payload.segments) {
    const row = current.get(patch.id)!;
    const nextContent = patch.content !== undefined ? patch.content.trim() : row.content;
    const nextSpeaker = patch.speaker !== undefined ? normaliseSpeaker(patch.speaker) : row.speaker;

    if (nextContent.length === 0) {
      // Deleting a line would silently move every timestamp after it out of alignment with the
      // audio. Removing what was said is a deletion of evidence (§19.5), not an edit.
      throw badRequest('A transcript line cannot be emptied. Correct the words instead.');
    }
    if (nextContent === row.content && nextSpeaker === row.speaker) continue;

    if (nextSpeaker !== null && nextSpeaker !== row.speaker) {
      // A label names a voice. A secret typed into one would travel with every line it
      // labels, outside the content scan that classifies the note (ADR 0021), so it is
      // refused here rather than carried at the wrong sensitivity.
      const scanned = await client.query<{ kinds: string[] | null }>(
        'SELECT scan_secrets($1) AS kinds',
        [nextSpeaker],
      );
      if (scanned.rows[0]?.kinds) {
        throw badRequest('A speaker label cannot contain a secret. Use a name.');
      }
    }

    // What the model produced. Captured on the first correction and never overwritten after,
    // so a second revision still compares against the machine rather than against a person.
    const wasEdited = row.edited_at !== null;
    const machineContent = wasEdited ? (row.original_content ?? row.content) : row.content;
    const machineSpeaker = wasEdited ? row.original_speaker : row.speaker;

    let written: { rows: { egress_text: string | null }[] };
    if (nextContent === machineContent && nextSpeaker === machineSpeaker) {
      // Back to exactly what was transcribed: the line is the machine's again, and saying so
      // is more honest than leaving it marked as corrected to its own original text.
      written = await client.query<{ egress_text: string | null }>(
        `UPDATE document_segments
            SET content = $2, speaker = $3, original_content = NULL, original_speaker = NULL,
                edited_by = NULL, edited_at = NULL, embedded_at = NULL
          WHERE id = $1
        RETURNING egress_text`,
        [row.id, machineContent, machineSpeaker],
      );
      reverted += 1;
    } else {
      written = await client.query<{ egress_text: string | null }>(
        `UPDATE document_segments
            SET content = $2, speaker = $3, original_content = $4, original_speaker = $5,
                edited_by = $6, edited_at = now(), embedded_at = NULL
          WHERE id = $1
        RETURNING egress_text`,
        [row.id, nextContent, nextSpeaker, machineContent, machineSpeaker, input.actor.id],
      );
      corrected += 1;
    }
    changed.push(row.id);
    lines.push({
      segmentId: row.id,
      before: { content: row.content, egress: row.egress_text, speaker: row.speaker },
      after: {
        content: nextContent,
        egress: written.rows[0]?.egress_text ?? null,
        speaker: nextSpeaker,
      },
    });
  }

  if (changed.length > 0) {
    /**
     * The old vector described the old words. `search_vector` is a generated column and has
     * already followed the text (migration 0004); embeddings have not, and one left in place
     * would keep matching a sentence the transcript no longer contains.
     */
    await client.query('DELETE FROM segment_embeddings WHERE segment_id = ANY($1::uuid[])', [
      changed,
    ]);
    // A title the system derived (or a model wrote) from the old words would now describe a
    // sentence the note no longer says. Re-derive it from the corrected text; a person's own
    // title is untouched. The reembed job below queues a new model title when those are on.
    await refreshDerivedTitle(client, payload.evidenceId, 'transcript');
  }

  // Fixing a comma changes no words: what was made from this note still stands, and a reading
  // under way is still a reading of it.
  // (Unless it also changed what may leave: "password: x" is a secret, "password x" is not.)
  const reworded = lines.some(
    (line) => wordsChanged(line) || line.before.egress !== line.after.egress,
  );
  if (reworded) await supersedeReadings(client, payload.evidenceId);
  const claims = await examineClaimsCiting(
    client,
    { spaceId: input.spaceId, evidenceId: payload.evidenceId },
    lines,
  );

  return {
    aggregateType: 'evidence',
    aggregateId: payload.evidenceId,
    events: [
      {
        type: 'transcript.corrected',
        // Which lines changed and how many, never the words. Both versions are on the segment
        // rows, and the journal's job here is to record that a person made a judgement about
        // this recording — not to hold a second copy of a private conversation (§24).
        payload: {
          evidence_id: payload.evidenceId,
          segment_ids: changed,
          corrected,
          reverted,
        },
      },
    ],
    // Re-embedding goes through the outbox rather than straight into `ai_jobs`, for the reason
    // `capture.index` gives: `ai_jobs` is leased over HTTP by a process outside the trust
    // boundary, and §15.2's routing and sensitivity rules apply in one place.
    ...(changed.length > 0
      ? {
          jobs: [
            { type: 'transcript.reembed', payload: { evidence_id: payload.evidenceId } },
            ...(reworded
              ? [{ type: 'transcript.reread', payload: { evidence_id: payload.evidenceId } }]
              : []),
          ],
        }
      : {}),
    related: claims.related,
    audit: {
      action: 'transcript.correct',
      resourceType: 'evidence',
      resourceId: payload.evidenceId,
      detail: {
        corrected,
        reverted,
        segments: changed.length,
        claims_marked: claims.marked,
        claims_doubted: claims.doubted,
        claims_restored: claims.restored,
      },
    },
    result: { evidenceId: payload.evidenceId, corrected, reverted },
  };
}

/**
 * The note's words changed: every reading made from an earlier version is now out of date.
 *
 * One still waiting is cancelled, so several quick corrections cost one reading. One already
 * with a worker cannot be called back; its result names an older version and is refused when it
 * arrives (apply-extraction.ts).
 */
export async function supersedeReadings(client: TenantClient, evidenceId: string): Promise<void> {
  await client.query('UPDATE evidence SET text_version = text_version + 1 WHERE id = $1', [
    evidenceId,
  ]);
  await client.query(
    `UPDATE ai_jobs SET status = 'cancelled', updated_at = now(),
                        last_error = 'The note was corrected before it was read.'
      WHERE job_type = 'extract_claims' AND status = 'pending'
        AND payload ->> 'evidence_id' = $1`,
    [evidenceId],
  );
}

/**
 * An empty speaker label is no label.
 *
 * A form that submits `""` for a cleared field is the common case, and storing it would give
 * the transcript a voice whose name is nothing — rendered as an anonymous chip that is neither
 * a speaker nor an absence.
 */
function normaliseSpeaker(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}
