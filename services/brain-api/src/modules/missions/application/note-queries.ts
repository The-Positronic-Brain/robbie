import type { Pool } from 'pg';
import { withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import { SUGGESTION_RANK } from '@robbie-brain/domain';
import type {
  LinkedNote,
  LinkedNoteClaim,
  MissionEntity,
  MissionSuggestionList,
  NoteMissions,
  SuggestedNote,
} from '@robbie-brain/contracts';
import { decodeCursor, encodeCursor } from '../../../platform/keyset-cursor.js';
import { notFound } from '../../../platform/problem.js';
import type { QueryContext } from './queries.js';
import { OPEN_STATES, SELECT_NOTE, loadSpaceSuggester, type NoteRow } from './suggestions.js';

/** Reads of the link between notes and missions (ADR 0027), from both ends. */

const MAX_LINKED_NOTES = 100;
const MAX_LINKED_CLAIMS = 1000;
const MAX_SUGGESTED_NOTES = 20;
/** Older notes looked at for one mission because a claim of theirs names what it is about. */
const MAX_NOTES_BY_ENTITY = 200;
/** Notes one page of pending suggestions looks at. */
const NOTES_PER_PAGE = 500;
const EXCERPT_CHARS = 160;

/** What a person linked, with each note's claims exactly as they stand. */
export async function listLinkedNotes(
  client: TenantClient,
  missionId: string,
): Promise<{ notes: LinkedNote[]; count: number }> {
  const { rows } = await client.query<{
    evidence_id: string;
    title: string | null;
    kind: string;
    created_at: string;
    linked_at: string;
    linked_by: string | null;
    decision_version: number;
    count: number;
  }>(
    `SELECT e.id AS evidence_id, COALESCE(e.title, e.auto_title) AS title, e.kind, e.created_at,
            l.decided_at AS linked_at, l.decided_by AS linked_by,
            l.version AS decision_version, count(*) OVER ()::int AS count
       FROM mission_evidence l JOIN evidence e ON e.id = l.evidence_id
      WHERE l.mission_id = $1 AND l.standing = 'confirmed' AND e.deleted_at IS NULL
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT ${MAX_LINKED_NOTES}`,
    [missionId],
  );
  const claims = await client.query<LinkedNoteClaim & { evidence_id: string }>(
    `SELECT s.evidence_id, c.id, c.statement, c.claim_type, c.review_state, c.needs_review_reason,
            EXISTS (SELECT 1 FROM claim_support m
                     WHERE m.claim_id = c.id AND m.deleted_at IS NULL
                       AND m.source_corrected_at IS NOT NULL) AS source_corrected
       FROM (SELECT DISTINCT evidence_id, claim_id FROM claim_support
              WHERE evidence_id = ANY($1::uuid[]) AND deleted_at IS NULL
                AND support_type = 'supports') s
       JOIN claims c ON c.id = s.claim_id
      WHERE c.deleted_at IS NULL AND c.retracted_at IS NULL AND c.superseded_by IS NULL
        AND c.review_state IN ('accepted', 'proposed', 'tentative')
      ORDER BY c.created_at, c.id
      LIMIT ${MAX_LINKED_CLAIMS}`,
    [rows.map((row) => row.evidence_id)],
  );
  const claimsOf = new Map<string, LinkedNoteClaim[]>();
  for (const { evidence_id, ...claim } of claims.rows) {
    const list = claimsOf.get(evidence_id) ?? [];
    list.push(claim);
    claimsOf.set(evidence_id, list);
  }
  return {
    count: rows[0]?.count ?? 0,
    notes: rows.map(({ count: _count, ...note }) => ({
      ...note,
      claims: claimsOf.get(note.evidence_id) ?? [],
    })),
  };
}

/** What a person said the mission is about, through merges made since. */
export async function listMissionEntities(
  client: TenantClient,
  missionId: string,
): Promise<MissionEntity[]> {
  const { rows } = await client.query<MissionEntity>(
    `WITH RECURSIVE chain(id, merged_into) AS (
       SELECT e.id, e.merged_into FROM mission_entities t JOIN entities e ON e.id = t.entity_id
        WHERE t.mission_id = $1 AND e.deleted_at IS NULL
       UNION
       SELECT p.id, p.merged_into
         FROM chain c JOIN entities p ON p.id = c.merged_into AND p.deleted_at IS NULL
     )
     SELECT e.id, e.canonical_name AS name, e.entity_type AS kind
       FROM chain JOIN entities e ON e.id = chain.id
      WHERE chain.merged_into IS NULL
      ORDER BY lower(e.canonical_name), e.id`,
    [missionId],
  );
  return rows;
}

/**
 * Notes that may belong to one mission: among the newest of the space, and among older ones when
 * a claim of theirs names what the mission is about. The rest of the past is in the list of
 * pending suggestions, a page at a time.
 */
export async function suggestNotesFor(
  client: TenantClient,
  mission: { id: string; organizationId: string; spaceId: string },
): Promise<SuggestedNote[]> {
  const open = await client.query(
    `SELECT 1 FROM missions WHERE id = $1 AND state NOT IN ('done', 'abandoned')`,
    [mission.id],
  );
  if (!open.rows[0]) return [];
  const space = await loadSpaceSuggester(client, mission.organizationId, mission.spaceId);
  if (!space) return [];

  const older = await client.query<NoteRow>(
    `WITH RECURSIVE up(id, merged_into) AS (
       SELECT e.id, e.merged_into FROM mission_entities t JOIN entities e ON e.id = t.entity_id
        WHERE t.mission_id = $1
       UNION
       SELECT p.id, p.merged_into FROM up JOIN entities p ON p.id = up.merged_into
     ), member(id) AS (
       SELECT id FROM up WHERE merged_into IS NULL
       UNION
       SELECT e.id FROM member m JOIN entities e ON e.merged_into = m.id
     )
     ${SELECT_NOTE}
      WHERE e.deleted_at IS NULL AND e.id <> ALL($2::uuid[])
        AND e.id IN (SELECT s.evidence_id FROM member m
                       JOIN claim_entities ce ON ce.entity_id = m.id
                       JOIN claim_support s ON s.claim_id = ce.claim_id)
      ORDER BY e.created_at DESC, e.id DESC LIMIT ${MAX_NOTES_BY_ENTITY}`,
    [mission.id, space.sample.map((note) => note.id)],
  );
  const notes = [...space.sample, ...older.rows];
  const suggested = await space.suggestFor(notes);
  return notes
    .flatMap((note): SuggestedNote[] => {
      const match = suggested.get(note.id)?.find((s) => s.mission_id === mission.id);
      return match
        ? [{ ...describe(note), reason: match.reason, decision_version: match.decision_version }]
        : [];
    })
    .sort((a, b) => SUGGESTION_RANK[a.reason.kind] - SUGGESTION_RANK[b.reason.kind])
    .slice(0, MAX_SUGGESTED_NOTES);
}

const describe = (note: NoteRow) => ({
  evidence_id: note.id,
  title: note.title,
  kind: note.kind,
  created_at: note.created_at.toISOString(),
});

/** The missions of one note: the ones a person confirmed, and the ones it may belong to. */
export async function getNoteMissions(
  pool: Pool,
  ctx: QueryContext,
  evidenceId: string,
): Promise<NoteMissions> {
  return withTenantTransaction(pool, ctx, async (client) => {
    const { rows } = await client.query<NoteRow>(
      `${SELECT_NOTE} WHERE e.id = $1 AND e.deleted_at IS NULL`,
      [evidenceId],
    );
    const note = rows[0];
    if (!note) throw notFound();
    const confirmed = await client.query<NoteMissions['confirmed'][number]>(
      `SELECT m.id AS mission_id, m.title, m.state, l.decided_at AS linked_at,
              l.decided_by AS linked_by, l.version AS decision_version
         FROM mission_evidence l JOIN missions m ON m.id = l.mission_id AND m.deleted_at IS NULL
        WHERE l.evidence_id = $1 AND l.standing = 'confirmed'
        ORDER BY l.decided_at DESC, m.id`,
      [evidenceId],
    );
    const dismissed = await client.query<NoteMissions['dismissed'][number]>(
      `SELECT m.id AS mission_id, m.title, m.state, l.version AS decision_version
         FROM mission_evidence l JOIN missions m ON m.id = l.mission_id AND m.deleted_at IS NULL
        WHERE l.evidence_id = $1 AND l.standing = 'dismissed'
        ORDER BY l.decided_at DESC, m.id`,
      [evidenceId],
    );
    const space = await loadSpaceSuggester(client, ctx.organizationId, note.space_id);
    const suggested = await space?.suggestFor([note]);
    return {
      evidence_id: note.id,
      confirmed: confirmed.rows,
      dismissed: dismissed.rows,
      suggested: suggested?.get(note.id) ?? [],
    };
  });
}

/**
 * Notes across the named spaces that wait for a yes or a no, newest first.
 *
 * The cursor marks the last note looked at, not the last one shown, so every request does the
 * same bounded work wherever the suggestions happen to be, and following the cursor reaches every
 * note there is.
 */
export async function listMissionSuggestions(
  pool: Pool,
  ctx: QueryContext,
  options: { limit?: number; cursor?: string } = {},
): Promise<MissionSuggestionList> {
  const limit = Math.min(options.limit ?? 20, 50);
  const after = options.cursor === undefined ? null : decodeCursor(options.cursor);
  const spaceIds = [...new Set(ctx.spaceIds)];
  return withTenantTransaction(pool, ctx, async (client) => {
    const open = await client.query<{ space_id: string }>(
      `SELECT DISTINCT space_id FROM missions
        WHERE organization_id = $1 AND space_id = ANY($2::uuid[]) AND state = ANY($3::text[])
          AND deleted_at IS NULL`,
      [ctx.organizationId, spaceIds, OPEN_STATES],
    );
    // The newest of each space through its index, then the newest of those: asked for all spaces
    // at once, every note in them would be read to be sorted.
    const { rows } = await client.query<NoteRow>(
      `${SELECT_NOTE}
         JOIN (SELECT n.id FROM unnest($2::uuid[]) AS s(id)
                CROSS JOIN LATERAL (
                  SELECT e.id, e.created_at FROM evidence e
                   WHERE e.organization_id = $1 AND e.space_id = s.id AND e.deleted_at IS NULL
                     AND ($3::timestamptz IS NULL
                          OR (e.created_at, e.id) < ($3::timestamptz, $4::uuid))
                   ORDER BY e.created_at DESC, e.id DESC LIMIT $5
                ) n
                ORDER BY n.created_at DESC, n.id DESC LIMIT $5) page ON page.id = e.id
        ORDER BY e.created_at DESC, e.id DESC`,
      [
        ctx.organizationId,
        open.rows.map((row) => row.space_id),
        after?.createdAt ?? null,
        after?.id ?? null,
        NOTES_PER_PAGE + 1,
      ],
    );
    const notes = rows.slice(0, NOTES_PER_PAGE);
    // Only the spaces this page has notes of, and they divide one budget between them.
    const inPage = [...new Set(notes.map((note) => note.space_id))];
    const suggested = new Map<string, NoteMissions['suggested']>();
    for (const spaceId of inPage) {
      const space = await loadSpaceSuggester(client, ctx.organizationId, spaceId, inPage.length);
      const found = await space?.suggestFor(notes.filter((note) => note.space_id === spaceId));
      for (const [id, missions] of found ?? []) suggested.set(id, missions);
    }

    const items: MissionSuggestionList['items'] = [];
    let last: NoteRow | undefined;
    let looked = 0;
    for (const note of notes) {
      if (items.length === limit) break;
      looked += 1;
      last = note;
      const missions = suggested.get(note.id);
      if (!missions) continue;
      items.push({
        ...describe(note),
        space_id: note.space_id,
        excerpt: [...(note.body ?? '').slice(0, 2 * EXCERPT_CHARS)]
          .slice(0, EXCERPT_CHARS)
          .join(''),
        missions,
      });
    }
    return {
      items,
      next_cursor:
        last && looked < rows.length
          ? encodeCursor({ createdAt: last.cursor_ts, id: last.id })
          : null,
    };
  });
}
