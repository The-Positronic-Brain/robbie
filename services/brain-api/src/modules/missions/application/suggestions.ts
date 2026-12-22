import type { TenantClient } from '@robbie-brain/db';
import {
  suggester,
  type MissionSuggestion,
  type SuggestionClaim,
  type SuggestionEntity,
  type SuggestionMission,
} from '@robbie-brain/domain';
import type { MissionState, SuggestedMission } from '@robbie-brain/contracts';

/**
 * What the suggestion rules need to know about a space, read within bounds (ADR 0027).
 *
 * The rules themselves are pure and live in @robbie-brain/domain. Everything here is one space at
 * a time and through row security, so a suggestion can only rest on what its reader may read.
 *
 * Nothing is stored and nothing is cached: what a person sees is computed from the notes as they
 * are. That is affordable because every list below has a limit. Frequency is estimated from the
 * newest notes rather than counted over all of them, which is also the better question: whether a
 * word is distinctive among what this person writes about these days.
 */

/** Missions that can still receive notes. A closed one is not suggested; linking to it works. */
export const OPEN_STATES = ['draft', 'active', 'blocked', 'review'];

const MAX_MISSIONS = 100;
const MAX_ENTITIES = 5000;
const MAX_CLAIMS = 500;
const MAX_TIED_CLAIMS = 200;
const MAX_LINKED_PER_MISSION = 20;
/** Notes that frequency is estimated from, in all and at least per space. */
export const SAMPLE_NOTES = 500;
const MIN_SAMPLE_NOTES = 50;
/** One request reads at most this many spaces' worth of the limits above, however many it names. */
const FULL_SPACES = 4;
const MAX_SEGMENTS = 40;
const MAX_NOTE_CHARS = 8000;

export interface NoteRow {
  id: string;
  space_id: string;
  title: string | null;
  kind: string;
  created_at: Date;
  cursor_ts: string;
  body: string | null;
}

/**
 * A note as a suggestion reads it: its segments, with every secret replaced (ADR 0021), as in the
 * preview of a note. The excerpt and the words that match both come from here, so a secret is
 * neither shown nor the reason of a suggestion. A note that has not been indexed yet has no
 * words, and catches up when it is.
 */
export const SELECT_NOTE = `
  SELECT e.id, e.space_id, COALESCE(e.title, e.auto_title) AS title, e.kind, e.created_at,
         e.created_at::text AS cursor_ts,
         (SELECT left(string_agg(t.content, E'\\n' ORDER BY t.ordinal), ${MAX_NOTE_CHARS})
            FROM (SELECT COALESCE(s.egress_text, s.content) AS content, s.ordinal
                    FROM document_segments s
                   WHERE s.evidence_id = e.id AND s.deleted_at IS NULL
                   ORDER BY s.ordinal LIMIT ${MAX_SEGMENTS}) t) AS body
    FROM evidence e`;

/** What stands where a secret was says nothing about a note: two secrets are not a shared topic. */
const REDACTION = /\[REDACTED:[a-z_]+\]/g;

const textOf = (note: Pick<NoteRow, 'title' | 'body'>): string =>
  [note.title, note.body].filter(Boolean).join('\n').replace(REDACTION, ' ');

interface OpenMission {
  id: string;
  title: string;
  objective: string;
  state: MissionState;
}

export interface SpaceSuggester {
  /** The notes read to estimate frequency: the newest of the space. */
  sample: NoteRow[];
  /** For each note, the missions that suggest themselves. Notes with none are left out. */
  suggestFor(notes: readonly NoteRow[]): Promise<Map<string, SuggestedMission[]>>;
}

/** Null when the space has no open mission, and so nothing to suggest. */
export async function loadSpaceSuggester(
  client: TenantClient,
  organizationId: string,
  spaceId: string,
  spacesInRequest = 1,
): Promise<SpaceSuggester | null> {
  const share = (limit: number) =>
    Math.max(1, Math.floor((limit * FULL_SPACES) / Math.max(FULL_SPACES, spacesInRequest)));
  const missions = await client.query<OpenMission>(
    `SELECT id, title, objective, state FROM missions
      WHERE organization_id = $1 AND space_id = $2 AND deleted_at IS NULL
        AND state = ANY($3::text[])
      ORDER BY priority DESC, updated_at DESC, id
      LIMIT ${MAX_MISSIONS}`,
    [organizationId, spaceId, OPEN_STATES],
  );
  if (missions.rows.length === 0) return null;
  const missionById = new Map(missions.rows.map((mission) => [mission.id, mission]));
  const missionIds = [...missionById.keys()];

  const { entities, rootOf } = await loadEntities(
    client,
    organizationId,
    spaceId,
    share(MAX_ENTITIES),
  );

  const tied = await client.query<{ mission_id: string; entity_id: string }>(
    'SELECT mission_id, entity_id FROM mission_entities WHERE mission_id = ANY($1::uuid[])',
    [missionIds],
  );
  const tiedTo = new Map<string, Set<string>>();
  for (const row of tied.rows) {
    const root = rootOf.get(row.entity_id);
    if (root) tiedTo.set(row.mission_id, (tiedTo.get(row.mission_id) ?? new Set()).add(root));
  }
  const tiedRoots = new Set([...tiedTo.values()].flatMap((roots) => [...roots]));

  const accepted = await client.query<ClaimRow>(
    `WITH picked AS (
       (SELECT c.id FROM claims c
         WHERE c.space_id = $1 AND c.organization_id = $2 AND ${LIVE}
           AND c.review_state = 'accepted'
         ORDER BY c.created_at DESC, c.id DESC LIMIT ${share(MAX_CLAIMS)})
       UNION
       (SELECT c.id FROM claim_entities ce JOIN claims c ON c.id = ce.claim_id
         WHERE ce.entity_id = ANY($3::uuid[]) AND c.space_id = $1 AND ${LIVE}
           AND c.review_state = 'accepted'
         ORDER BY c.created_at DESC, c.id DESC LIMIT ${share(MAX_TIED_CLAIMS)})
     )
     SELECT c.id, c.statement, ${CLAIM_ENTITIES} FROM picked JOIN claims c ON c.id = picked.id
      ORDER BY c.created_at DESC, c.id DESC`,
    [
      spaceId,
      organizationId,
      [...rootOf].filter(([, root]) => tiedRoots.has(root)).map(([member]) => member),
    ],
  );

  const linked = await client.query<NoteRow & { mission_id: string }>(
    `SELECT m.id AS mission_id, n.*
       FROM unnest($1::uuid[]) AS m(id)
       CROSS JOIN LATERAL (
         ${SELECT_NOTE} JOIN mission_evidence l ON l.evidence_id = e.id
          WHERE l.mission_id = m.id AND l.standing = 'confirmed' AND e.deleted_at IS NULL
          ORDER BY l.decided_at DESC LIMIT ${share(MAX_LINKED_PER_MISSION)}
       ) n`,
    [missionIds],
  );
  const linkedTo = new Map<string, { id: string; text: string }[]>();
  for (const row of linked.rows) {
    const notes = linkedTo.get(row.mission_id) ?? [];
    notes.push({ id: row.id, text: textOf(row) });
    linkedTo.set(row.mission_id, notes);
  }

  const sampleSize = Math.max(
    MIN_SAMPLE_NOTES,
    Math.floor(SAMPLE_NOTES / Math.max(1, spacesInRequest)),
  );
  const { rows: sample } = await client.query<NoteRow>(
    `${SELECT_NOTE}
      WHERE e.space_id = $1 AND e.organization_id = $2 AND e.deleted_at IS NULL
      ORDER BY e.created_at DESC, e.id DESC LIMIT $3`,
    [spaceId, organizationId, sampleSize],
  );

  const toClaim = (row: ClaimRow): SuggestionClaim => ({
    id: row.id,
    statement: row.statement,
    entityIds: [...new Set(row.entity_ids.flatMap((id) => rootOf.get(id) ?? []))],
  });
  const suggest = suggester({
    missions: missions.rows.map((mission): SuggestionMission => ({
      id: mission.id,
      title: mission.title,
      objective: mission.objective,
      entityIds: [...(tiedTo.get(mission.id) ?? [])],
      linkedNotes: linkedTo.get(mission.id) ?? [],
    })),
    entities,
    acceptedClaims: accepted.rows.map(toClaim),
    sample: sample.map((note) => ({ id: note.id, text: textOf(note) })),
  });

  return {
    sample,
    async suggestFor(notes) {
      const ids = notes.map((note) => note.id);
      const claims = await client.query<ClaimRow & { evidence_id: string }>(
        `SELECT s.evidence_id, c.id, c.statement, ${CLAIM_ENTITIES}
           FROM (SELECT DISTINCT evidence_id, claim_id FROM claim_support
                  WHERE evidence_id = ANY($1::uuid[]) AND deleted_at IS NULL
                    AND support_type = 'supports') s
           JOIN claims c ON c.id = s.claim_id
          WHERE ${LIVE} AND c.review_state IN ('accepted', 'proposed', 'tentative')
          ORDER BY c.created_at, c.id`,
        // Only a tied entity is looked for in a note's claims.
        [tiedRoots.size > 0 ? ids : []],
      );
      const claimsOf = new Map<string, SuggestionClaim[]>();
      for (const row of claims.rows) {
        claimsOf.set(row.evidence_id, [...(claimsOf.get(row.evidence_id) ?? []), toClaim(row)]);
      }
      const decisions = await client.query<{ mission_id: string; evidence_id: string }>(
        `SELECT mission_id, evidence_id FROM mission_evidence
          WHERE evidence_id = ANY($1::uuid[]) AND mission_id = ANY($2::uuid[])`,
        [ids, missionIds],
      );
      const decidedFor = new Map<string, Set<string>>();
      for (const row of decisions.rows) {
        decidedFor.set(
          row.evidence_id,
          (decidedFor.get(row.evidence_id) ?? new Set()).add(row.mission_id),
        );
      }

      const out = new Map<string, SuggestedMission[]>();
      for (const note of notes) {
        const found = suggest(
          { id: note.id, text: textOf(note), claims: claimsOf.get(note.id) ?? [] },
          decidedFor.get(note.id),
        );
        if (found.length === 0) continue;
        out.set(
          note.id,
          found.map(({ missionId, reason }: MissionSuggestion) => {
            const mission = missionById.get(missionId)!;
            return {
              mission_id: missionId,
              title: mission.title,
              state: mission.state,
              reason,
              // A pair somebody has decided about is never suggested.
              decision_version: 0,
            };
          }),
        );
      }
      return out;
    },
  };
}

interface ClaimRow {
  id: string;
  statement: string;
  entity_ids: string[];
}

/** The claim `c` still holds, whatever its review state. */
const LIVE = `c.deleted_at IS NULL AND c.retracted_at IS NULL AND c.superseded_by IS NULL
           AND (c.valid_from IS NULL OR c.valid_from <= now())
           AND (c.valid_to IS NULL OR c.valid_to > now())`;

const CLAIM_ENTITIES = `ARRAY(SELECT ce.entity_id FROM claim_entities ce
                               WHERE ce.claim_id = c.id) AS entity_ids`;

/** The space's entities, grouped by root (0029), and the root of every row. */
async function loadEntities(
  client: TenantClient,
  organizationId: string,
  spaceId: string,
  limit: number,
): Promise<{ entities: SuggestionEntity[]; rootOf: Map<string, string> }> {
  const { rows } = await client.query<{
    id: string;
    entity_type: string;
    canonical_name: string;
    merged_into: string | null;
  }>(
    `SELECT id, entity_type, canonical_name, merged_into FROM entities
      WHERE organization_id = $1 AND space_id = $2 AND deleted_at IS NULL
      ORDER BY created_at DESC, id DESC LIMIT ${limit}`,
    [organizationId, spaceId],
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  const rootOf = new Map<string, string>();
  const namesOf = new Map<string, string[]>();
  for (const row of rows) {
    // The database refuses cycles. A chain that leaves what was read ends there and has no root.
    let at: (typeof rows)[number] | undefined = row;
    while (at?.merged_into) at = byId.get(at.merged_into);
    if (!at) continue;
    rootOf.set(row.id, at.id);
    namesOf.set(at.id, [...(namesOf.get(at.id) ?? []), row.canonical_name]);
  }
  return {
    rootOf,
    entities: rows
      .filter((row) => row.merged_into === null)
      .map((row) => ({
        id: row.id,
        name: row.canonical_name,
        kind: row.entity_type,
        names: namesOf.get(row.id) ?? [],
      })),
  };
}
