import { DERIVED_TITLE_MAX, deriveNoteTitle } from '@robbie-brain/domain';
import type { TenantClient } from './tenant-context.js';

/**
 * Titles the system chooses for notes that have none (migration 0031).
 *
 * The person's `title` is never written here. A derived title goes to `auto_title`, and every
 * statement below is guarded by `title IS NULL`, so a title a person set — before or after — wins
 * and these writes become no-ops. The API returns COALESCE(title, auto_title).
 */

export type AutoTitleSource = 'transcript' | 'text' | 'model';

/** How many characters of a note a title (derived or by a model) is made from. */
export const TITLE_SOURCE_CHARS = 2000;

/**
 * A digest of the text a title of note `evidence.id` is made from. A model's title is stored with
 * it, in `metadata.model_title_of`, so one written from words since corrected can be told apart.
 */
const titleTextDigest = (evidence: string) =>
  `(SELECT md5(left(string_agg(COALESCE(s.egress_text, s.content), E'\\n' ORDER BY s.ordinal),
                    ${TITLE_SOURCE_CHARS}))
      FROM document_segments s
     WHERE s.evidence_id = ${evidence}.id AND s.deleted_at IS NULL)`;

/** True of a model title whose words have changed since. A title from before the digest was kept
 *  counts as such only if a person has corrected a line. */
const staleModelTitle = (e: string) =>
  `(${e}.auto_title_source = 'model' AND CASE
      WHEN ${e}.metadata ? 'model_title_of'
        THEN ${e}.metadata ->> 'model_title_of' IS DISTINCT FROM ${titleTextDigest(e)}
      ELSE EXISTS (SELECT 1 FROM document_segments c
                    WHERE c.evidence_id = ${e}.id AND c.deleted_at IS NULL
                      AND c.edited_at IS NOT NULL)
    END)`;

export async function modelTitleIsStale(
  client: TenantClient,
  evidenceId: string,
): Promise<boolean> {
  const { rows } = await client.query<{ stale: boolean | null }>(
    `SELECT ${staleModelTitle('e')} AS stale FROM evidence e WHERE e.id = $1`,
    [evidenceId],
  );
  return rows[0]?.stale === true;
}

/**
 * Set `auto_title` on a note that has no title of its own. Returns whether a row changed.
 *
 * A deterministic title ('transcript', 'text') may replace an earlier deterministic one — a
 * re-transcribed or re-indexed note — but never a model's: the model's is the better one, and
 * only a later model result may replace it. A model result may replace any derived title.
 */
export async function setAutoTitle(
  client: TenantClient,
  evidenceId: string,
  title: string,
  source: AutoTitleSource,
): Promise<boolean> {
  const result = await client.query(
    `UPDATE evidence
        SET auto_title = $2, auto_title_source = $3, updated_at = now(),
            metadata = CASE WHEN $3 = 'model'
              THEN metadata || jsonb_build_object('model_title_of', ${titleTextDigest('evidence')})
              ELSE metadata END
      WHERE id = $1 AND deleted_at IS NULL AND title IS NULL
        AND (auto_title IS NULL
             OR auto_title_source IS DISTINCT FROM 'model'
             OR $3 = 'model')
        AND (auto_title IS DISTINCT FROM $2 OR auto_title_source IS DISTINCT FROM $3)`,
    [evidenceId, title, source],
  );
  return (result.rowCount ?? 0) > 0;
}

/**
 * The redacted text a note's title is made from: its live segments in order, as the segments'
 * `egress_text` (secrets already replaced, ADR 0021) where there is one. Never the raw content of
 * a segment that scanned as holding a secret.
 */
export async function titleSourceText(client: TenantClient, evidenceId: string): Promise<string> {
  const { rows } = await client.query<{ text: string | null }>(
    `SELECT left(string_agg(COALESCE(s.egress_text, s.content), E'\\n' ORDER BY s.ordinal), $2)
              AS text
       FROM document_segments s
      WHERE s.evidence_id = $1 AND s.deleted_at IS NULL`,
    [evidenceId, TITLE_SOURCE_CHARS],
  );
  return rows[0]?.text ?? '';
}

/**
 * Derive and store the deterministic title for a note, if it has none. Returns the title set, or
 * null when the note already has one, has no usable text, or the title was unchanged.
 */
export async function applyDerivedTitle(
  client: TenantClient,
  evidenceId: string,
  source: 'transcript' | 'text',
): Promise<string | null> {
  const title = deriveNoteTitle(await titleSourceText(client, evidenceId), DERIVED_TITLE_MAX);
  if (title === null) return null;
  return (await setAutoTitle(client, evidenceId, title, source)) ? title : null;
}

/**
 * Re-derive the deterministic title after a person corrected a note's words. Unlike
 * `applyDerivedTitle`, this replaces a model title too: that title described the old words, and
 * a fresh model title (if model titles are on) is queued by the `transcript.reembed` job that
 * follows the correction. Still guarded by `title IS NULL`: a person's title always wins.
 */
export async function refreshDerivedTitle(
  client: TenantClient,
  evidenceId: string,
  source: 'transcript' | 'text',
): Promise<string | null> {
  const title = deriveNoteTitle(await titleSourceText(client, evidenceId), DERIVED_TITLE_MAX);
  if (title === null) {
    await client.query(
      `UPDATE evidence SET auto_title = NULL, auto_title_source = NULL, updated_at = now()
        WHERE id = $1 AND deleted_at IS NULL AND title IS NULL AND auto_title IS NOT NULL`,
      [evidenceId],
    );
    return null;
  }
  const result = await client.query(
    `UPDATE evidence SET auto_title = $2, auto_title_source = $3, updated_at = now()
      WHERE id = $1 AND deleted_at IS NULL AND title IS NULL
        AND (auto_title IS DISTINCT FROM $2 OR auto_title_source IS DISTINCT FROM $3)`,
    [evidenceId, title, source],
  );
  return (result.rowCount ?? 0) > 0 ? title : null;
}

/**
 * Queue one `title_note` job for a note that has no title of its own and no model title yet.
 *
 * Only the redacted text crosses the boundary, bounded in length, with the note's sensitivity so
 * §15.2 can keep a confidential note away from a cloud endpoint. The capability is `title_note`
 * (migration 0031): only a worker that announces it is ever handed one. Skipped when the note
 * has a person's title, already has a model title, or already has a job waiting.
 */
export async function enqueueTitleJob(
  client: TenantClient,
  scope: { organizationId: string; spaceId: string; traceId?: string | null },
  evidenceId: string,
): Promise<boolean> {
  const result = await client.query(
    `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                          required_capability, trace_id)
     SELECT $1, $2, 'title_note',
            jsonb_build_object(
              'evidence_id', e.id,
              'text', (SELECT left(string_agg(COALESCE(s.egress_text, s.content), E'\\n'
                                              ORDER BY s.ordinal), $5)
                         FROM document_segments s
                        WHERE s.evidence_id = e.id AND s.deleted_at IS NULL)),
            e.sensitivity, 'title_note', $4
       FROM evidence e
      WHERE e.id = $3 AND e.deleted_at IS NULL AND e.title IS NULL
        AND (e.auto_title_source IS DISTINCT FROM 'model' OR ${staleModelTitle('e')})
        AND EXISTS (SELECT 1 FROM document_segments s
                     WHERE s.evidence_id = e.id AND s.deleted_at IS NULL)
        -- A job still waiting for the same text makes this one redundant. A job made from
        -- words a person has since corrected does not: its result will be refused as stale
        -- (apply-title.ts), so a new job for the current text is queued alongside it.
        AND NOT EXISTS (SELECT 1 FROM ai_jobs j
                         WHERE j.job_type = 'title_note' AND j.status IN ('pending', 'leased')
                           AND j.payload ->> 'evidence_id' = e.id::text
                           AND j.payload ->> 'text' IS NOT DISTINCT FROM
                               (SELECT left(string_agg(COALESCE(s.egress_text, s.content), E'\\n'
                                                       ORDER BY s.ordinal), $5)
                                  FROM document_segments s
                                 WHERE s.evidence_id = e.id AND s.deleted_at IS NULL))`,
    [scope.organizationId, scope.spaceId, evidenceId, scope.traceId ?? null, TITLE_SOURCE_CHARS],
  );
  return (result.rowCount ?? 0) > 0;
}
