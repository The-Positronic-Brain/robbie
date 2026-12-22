import type { Pool } from 'pg';
import { withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import {
  executeCommand,
  type CommandActor,
  type CommandInput,
  type CommandOutput,
  type HandlerOutcome,
} from '../../journal/application/command-bus.js';
import {
  examineClaimsCiting,
  wordsChanged,
  type CorrectedLine,
} from '../../cognition/application/corrected-sources.js';
import { supersedeReadings } from './correct-transcript.js';
import { forbidden, notFound } from '../../../platform/problem.js';

/**
 * Notes whose correction has not reached their claims yet (ADR 0028).
 *
 * Two kinds: those corrected before the server did this by itself, whose claims are examined
 * here for the first time, and those whose new reading never came (extraction was off, or it
 * failed for good), whose marked proposals are still waiting. A person asks for it, because it
 * can put claims in doubt and it costs a model call per note.
 *
 * Repeating it is safe and always advances: a note whose reading is already queued is skipped, and
 * one that was asked for in the last ten minutes, however that ended. The rest go in the order they
 * were last asked for, those never asked for first.
 */

const NOTES_PER_CALL = 100;
const ASK_AGAIN_AFTER = '10 minutes';

export interface RereadCorrectedResult {
  notes: number;
  marked: number;
  doubted: number;
  more: boolean;
}

export async function rereadCorrectedNotes(
  pool: Pool,
  request: {
    clientCommandId: string;
    organizationId: string;
    spaceId: string;
    actor: CommandActor;
    requestId?: string;
    traceId?: string;
  },
): Promise<{ result: RereadCorrectedResult; published: CommandOutput['published'] }> {
  if (request.actor.type !== 'user' || !request.actor.id) {
    throw forbidden('A person asks for corrected notes to be read again.');
  }
  const { notes, more } = await withTenantTransaction(
    pool,
    {
      userId: request.actor.id,
      organizationId: request.organizationId,
      spaceIds: [request.spaceId],
    },
    async (client) => {
      const access = await client.query<{ read: boolean; write: boolean }>(
        `SELECT app_can_access_space($1, 'read') AS read,
                app_can_access_space($1, 'write') AS write`,
        [request.spaceId],
      );
      if (!access.rows[0]?.read) throw notFound();
      if (!access.rows[0].write) throw forbidden('You can read this space but not write in it.');
      const { rows } = await client.query<{ id: string }>(
        `SELECT e.id
           FROM evidence e
          WHERE e.space_id = $1 AND e.kind = 'audio' AND e.deleted_at IS NULL
            AND EXISTS (SELECT 1 FROM document_segments s
                         WHERE s.evidence_id = e.id AND s.deleted_at IS NULL
                           AND (s.edited_at IS NOT NULL OR e.text_version > 1))
            -- Asked for moments ago and still here: extraction is off, the model failed, or there
            -- was nothing to read. Asking again now would go round in circles.
            AND (e.reading_requested_at IS NULL
                 OR e.reading_requested_at < now() - interval '${ASK_AGAIN_AFTER}')
            -- Nothing for these words is on its way already.
            AND NOT EXISTS (SELECT 1 FROM ai_jobs j
                             WHERE j.job_type = 'extract_claims'
                               AND j.payload ->> 'evidence_id' = e.id::text
                               AND j.payload -> 'text_version' = to_jsonb(e.text_version)
                               AND j.status IN ('pending','leased','succeeded'))
            AND NOT EXISTS (SELECT 1 FROM outbox_jobs o
                             WHERE o.job_type = 'transcript.reread'
                               AND o.payload ->> 'evidence_id' = e.id::text
                               AND o.status IN ('pending','leased'))
            AND EXISTS (SELECT 1 FROM claim_support cs JOIN claims c ON c.id = cs.claim_id
                         WHERE cs.evidence_id = e.id AND cs.deleted_at IS NULL
                           AND c.deleted_at IS NULL AND c.retracted_at IS NULL
                           AND ((e.text_version = 1
                                 AND c.review_state IN ('proposed','tentative','accepted'))
                                OR (c.review_state IN ('proposed','tentative')
                                    AND cs.source_corrected_at IS NOT NULL)))
          ORDER BY e.reading_requested_at NULLS FIRST, e.id
          LIMIT $2`,
        [request.spaceId, NOTES_PER_CALL + 1],
      );
      return { notes: rows.slice(0, NOTES_PER_CALL), more: rows.length > NOTES_PER_CALL };
    },
  );

  const result: RereadCorrectedResult = {
    notes: 0,
    marked: 0,
    doubted: 0,
    more,
  };
  const published: CommandOutput['published'] = [];
  for (const note of notes) {
    const output = await executeCommand(
      pool,
      {
        clientCommandId: crypto.randomUUID(),
        commandType: 'transcript.request_reading',
        organizationId: request.organizationId,
        spaceId: request.spaceId,
        actor: request.actor,
        payload: { evidenceId: note.id, requestedBy: request.clientCommandId },
        ...(request.requestId ? { requestId: request.requestId } : {}),
        ...(request.traceId ? { traceId: request.traceId } : {}),
      },
      requestReadingHandler,
    );
    published.push(...output.published);
    if (output.result.queued) result.notes += 1;
    result.marked += output.result.marked;
    result.doubted += output.result.doubted;
  }
  return { result, published };
}

async function requestReadingHandler(
  client: TenantClient,
  input: CommandInput<{ evidenceId: string; requestedBy: string }>,
): Promise<HandlerOutcome<{ queued: boolean; marked: number; doubted: number }>> {
  const { evidenceId } = input.payload;
  // The note, then its lines, then its claims: the order a correction takes them in.
  const note = await client.query<{ text_version: number }>(
    'SELECT text_version FROM evidence WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
    [evidenceId],
  );
  const version = note.rows[0]?.text_version;
  if (version === undefined) throw notFound();
  // Somebody else may have asked for it since the list was read.
  const due = await client.query(
    `UPDATE evidence SET reading_requested_at = clock_timestamp()
      WHERE id = $1 AND (reading_requested_at IS NULL
                         OR reading_requested_at < now() - interval '${ASK_AGAIN_AFTER}')`,
    [evidenceId],
  );
  const asked = (due.rowCount ?? 0) > 0;

  let examined = { related: [], marked: 0, doubted: 0, restored: 0 } as Awaited<
    ReturnType<typeof examineClaimsCiting>
  >;
  let queued = asked && version > 1;
  if (asked && version === 1) {
    const { rows } = await client.query<{
      id: string;
      content: string;
      speaker: string | null;
      egress_text: string | null;
      original_content: string;
      original_speaker: string | null;
      original_egress: string;
      edited_at: Date;
    }>(
      `SELECT id, content, speaker, egress_text, COALESCE(original_content, content)
                AS original_content, original_speaker,
              redact_secrets(COALESCE(original_content, content)) AS original_egress, edited_at
         FROM document_segments
        WHERE evidence_id = $1 AND deleted_at IS NULL AND edited_at IS NOT NULL
        ORDER BY ordinal FOR UPDATE`,
      [evidenceId],
    );
    const lines = rows.map((row): CorrectedLine => ({
      segmentId: row.id,
      before: {
        content: row.original_content,
        egress: row.original_egress,
        speaker: row.original_speaker,
      },
      after: { content: row.content, egress: row.egress_text, speaker: row.speaker },
    }));
    // Only commas were ever fixed here: there is nothing to read again.
    queued = lines.some(wordsChanged);
    if (queued) {
      await supersedeReadings(client, evidenceId);
      examined = await examineClaimsCiting(
        client,
        { spaceId: input.spaceId, evidenceId },
        lines,
        new Map(rows.map((row) => [row.id, row.edited_at])),
      );
    }
  }

  return {
    aggregateType: 'evidence',
    aggregateId: evidenceId,
    events: queued
      ? [{ type: 'transcript.reading_requested', payload: { evidence_id: evidenceId } }]
      : [],
    ...(queued
      ? { jobs: [{ type: 'transcript.reread', payload: { evidence_id: evidenceId } }] }
      : {}),
    related: examined.related,
    audit: {
      action: 'transcript.request_reading',
      resourceType: 'evidence',
      resourceId: evidenceId,
      detail: { queued, claims_marked: examined.marked, claims_doubted: examined.doubted },
    },
    result: { queued, marked: examined.marked, doubted: examined.doubted },
  };
}
