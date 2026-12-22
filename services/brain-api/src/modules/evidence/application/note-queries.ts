import type { Pool } from 'pg';
import { withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import type { NoteDetail, NoteList, NoteListItem, NoteSegment } from '@robbie-brain/contracts';
import { badRequest, notFound } from '../../../platform/problem.js';

/**
 * Reads over every kind of note. Scope and visibility are those of the voice-note reads
 * (audio-queries.ts): a tenant transaction, so RLS intersects the spaces asked for with the
 * spaces the caller can read.
 */

export interface NoteQueryContext {
  userId: string;
  organizationId: string;
  spaceIds: readonly string[];
}

export interface ListNotesOptions {
  kind?: 'audio' | 'text';
  missionId?: string;
  q?: string;
  before?: string;
  after?: string;
  cursor?: string;
  limit?: number;
}

/**
 * Case- and accent-folded form of an SQL text expression: decomposed, then the combining marks
 * deleted, which needs no `unaccent` extension and so no migration. A regular expression,
 * because `translate` over the same marks is some ten times slower.
 */
const fold = (expression: string) =>
  `regexp_replace(normalize(lower(${expression}), NFD), '[\\u0300-\\u036f]', '', 'g')`;

const CURSOR_RE = /^v1:(.+)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const STAMP_RE =
  /^([1-9]\d{3})-(\d{2})-(\d{2}) ([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,6})?[+-](0\d|1[0-4])(:[0-5]\d){0,2}$/;

/**
 * Both halves are cast in SQL, so anything PostgreSQL would reject has to be refused here as a
 * 400. `Date.UTC` rolls 30 February into March, which is how an impossible day is caught.
 */
function decodeCursor(cursor: string): { capturedAt: string; id: string } {
  const match = CURSOR_RE.exec(Buffer.from(cursor, 'base64url').toString('utf8'));
  const [, capturedAt, id] = match ?? [];
  const stamp = capturedAt ? STAMP_RE.exec(capturedAt) : null;
  if (stamp && capturedAt && id) {
    const [year, month, day] = [Number(stamp[1]), Number(stamp[2]), Number(stamp[3])];
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() === month - 1 && date.getUTCDate() === day) return { capturedAt, id };
  }
  throw badRequest('`cursor` is not a valid cursor.');
}

const encodeCursor = (capturedAt: string, id: string) =>
  Buffer.from(`v1:${capturedAt}|${id}`, 'utf8').toString('base64url');

export async function listNotes(
  pool: Pool,
  ctx: NoteQueryContext,
  options: ListNotesOptions = {},
): Promise<NoteList> {
  const limit = options.limit ?? 50;
  const cursor = options.cursor === undefined ? null : decodeCursor(options.cursor);
  // Every word must appear, each anywhere in the titles or the text and as part of any word.
  const terms = options.q?.split(/\s+/).filter(Boolean) ?? [];

  const params: unknown[] = [];
  const bind = (value: unknown) => `$${params.push(value)}`;
  const spaces = `${bind(ctx.spaceIds)}::uuid[]`;

  const where = [`e.space_id = ANY(${spaces})`, 'e.deleted_at IS NULL'];
  if (options.kind) where.push(`e.kind = ${bind(options.kind)}`);
  if (options.missionId) {
    where.push(
      `EXISTS (SELECT 1 FROM missions m
                WHERE m.id = e.mission_id AND m.id = ${bind(options.missionId)}::uuid
                  AND m.deleted_at IS NULL)`,
    );
  }
  const capturedAt = 'COALESCE(e.valid_from, e.created_at)';
  if (options.before) where.push(`${capturedAt} < ${bind(options.before)}::timestamptz`);
  if (options.after) where.push(`${capturedAt} > ${bind(options.after)}::timestamptz`);

  // The text is only read when there is something to look for. It is the redacted text, as in
  // the preview, so a secret cannot be searched for. `strpos` has no wildcards to escape.
  let textJoin = '';
  if (terms.length > 0) {
    textJoin = `
      LEFT JOIN (
        SELECT s.evidence_id,
               string_agg(concat_ws(' ', array_to_string(s.heading_path, ' '),
                                    COALESCE(s.egress_text, s.content)),
                          E'\\n' ORDER BY COALESCE(s.start_ms, 0), s.ordinal) AS text
          FROM document_segments s
         WHERE s.space_id = ANY(${spaces}) AND s.deleted_at IS NULL
         GROUP BY s.evidence_id
      ) body ON body.evidence_id = e.id
      CROSS JOIN LATERAL (
        SELECT ${fold(`concat_ws(E'\\n', COALESCE(e.title, e.auto_title), body.text)`)} AS text
        OFFSET 0
      ) hay`;
    where.push(
      `(SELECT bool_and(strpos(hay.text, needle.text) > 0)
          FROM (SELECT ${fold('word')} AS text
                  FROM unnest(${bind(terms)}::text[]) AS word OFFSET 0) needle)`,
    );
  }

  const after = cursor
    ? `WHERE (captured_at, id) < (${bind(cursor.capturedAt)}::timestamptz, ${bind(cursor.id)}::uuid)`
    : '';

  return withTenantTransaction(pool, ctx, async (client) => {
    // One statement, so the total and the page come from the same snapshot. The outer join
    // keeps the total when the page is empty.
    const { rows } = await client.query<{
      total: number;
      id: string | null;
      cursor_ts: string;
    }>(
      `WITH matched AS (
         SELECT e.id, ${capturedAt} AS captured_at
           FROM evidence e ${textJoin}
          WHERE ${where.join(' AND ')}
       )
       SELECT t.total, page.id, page.captured_at::text AS cursor_ts
         FROM (SELECT count(*)::int AS total FROM matched) t
         LEFT JOIN (
           SELECT id, captured_at FROM matched ${after}
            ORDER BY captured_at DESC, id DESC
            LIMIT ${bind(limit + 1)}
         ) page ON true
        ORDER BY page.captured_at DESC, page.id DESC`,
      params,
    );

    const found = rows.filter((row): row is typeof row & { id: string } => row.id !== null);
    const page = found.slice(0, limit);
    const last = page.at(-1);
    return {
      items: await readNotes(
        client,
        page.map((row) => row.id),
      ),
      next_cursor: found.length > limit && last ? encodeCursor(last.cursor_ts, last.id) : null,
      total: rows[0]?.total ?? 0,
    };
  });
}

export async function getNote(
  pool: Pool,
  ctx: NoteQueryContext,
  evidenceId: string,
): Promise<NoteDetail> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const [note] = await readNotes(client, [evidenceId]);
    if (!note) throw notFound();

    // The words as the person has them, like the transcript on the voice-note detail
    // (ADR 0021: redaction is for what leaves, and for previews).
    const { rows } = await client.query<NoteSegment>(
      `SELECT id, ordinal, content, heading_path, start_ms, end_ms, speaker
         FROM document_segments
        WHERE evidence_id = $1 AND deleted_at IS NULL
        ORDER BY COALESCE(start_ms, 0), ordinal`,
      [evidenceId],
    );

    // A typed note the worker has not segmented yet would otherwise open blank.
    let unprocessed: string | null = null;
    if (rows.length === 0 && note.kind !== 'audio') {
      const version = await client.query<{ text_content: string | null }>(
        `SELECT text_content FROM evidence_versions
          WHERE evidence_id = $1 ORDER BY version DESC LIMIT 1`,
        [evidenceId],
      );
      unprocessed = version.rows[0]?.text_content ?? null;
    }
    return { ...note, segments: rows, unprocessed_text: unprocessed };
  });
}

interface NoteRow extends Omit<NoteListItem, 'duration_ms' | 'claims'> {
  metadata: Record<string, unknown> | null;
  proposed: number;
  accepted: number;
  in_doubt: number;
}

/** The listed fields of these notes, newest first, in one query however many there are. */
async function readNotes(client: TenantClient, ids: readonly string[]): Promise<NoteListItem[]> {
  if (ids.length === 0) return [];
  const { rows } = await client.query<NoteRow>(
    `WITH supported AS (
       SELECT DISTINCT evidence_id, claim_id FROM claim_support
        WHERE evidence_id = ANY($1::uuid[]) AND support_type = 'supports' AND deleted_at IS NULL
     ),
     tally AS (
       SELECT s.evidence_id, c.space_id,
              count(*) FILTER (WHERE c.needs_review_since IS NULL
                                 AND c.review_state IN ('proposed', 'tentative'))::int AS proposed,
              count(*) FILTER (WHERE c.needs_review_since IS NULL
                                 AND c.review_state = 'accepted')::int AS accepted,
              count(*) FILTER (WHERE c.needs_review_since IS NOT NULL
                                 AND c.review_state IN ('proposed', 'tentative', 'accepted')
                              )::int AS in_doubt
         FROM supported s
         JOIN claims c ON c.id = s.claim_id AND c.deleted_at IS NULL
        GROUP BY s.evidence_id, c.space_id
     )
     SELECT e.id, e.space_id, e.kind, e.source_type,
            COALESCE(e.title, e.auto_title) AS title,
            (e.title IS NULL AND e.auto_title IS NOT NULL) AS title_is_auto,
            body.preview,
            COALESCE(e.valid_from, e.created_at) AS captured_at,
            e.created_at, e.ingest_state, e.metadata,
            m.id AS mission_id,
            body.transcript_edited_at,
            COALESCE(t.proposed, 0) AS proposed,
            COALESCE(t.accepted, 0) AS accepted,
            COALESCE(t.in_doubt, 0) AS in_doubt
       FROM evidence e
       LEFT JOIN missions m ON m.id = e.mission_id AND m.deleted_at IS NULL
       LEFT JOIN tally t ON t.evidence_id = e.id AND t.space_id = e.space_id
      CROSS JOIN LATERAL (
        SELECT NULLIF(left(btrim(regexp_replace(
                 string_agg(COALESCE(s.egress_text, s.content), ' '
                            ORDER BY COALESCE(s.start_ms, 0), s.ordinal)
                   FILTER (WHERE s.deleted_at IS NULL),
                 '\\s+', ' ', 'g')), 160), '') AS preview,
               max(s.edited_at) AS transcript_edited_at
          FROM document_segments s
         WHERE s.evidence_id = e.id
      ) body
      WHERE e.id = ANY($1::uuid[]) AND e.deleted_at IS NULL
      ORDER BY captured_at DESC, e.id DESC`,
    [ids],
  );

  return rows.map(({ metadata, proposed, accepted, in_doubt, ...row }) => ({
    ...row,
    duration_ms: typeof metadata?.duration_ms === 'number' ? metadata.duration_ms : null,
    claims: { proposed, accepted, in_doubt },
  }));
}
