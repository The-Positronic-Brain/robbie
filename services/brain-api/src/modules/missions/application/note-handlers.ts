import type { TenantClient } from '@robbie-brain/db';
import type { CommandInput, HandlerOutcome } from '../../journal/application/command-bus.js';
import { requireInSpace } from '../../journal/application/require-in-space.js';
import { conflict, forbidden, notFound } from '../../../platform/problem.js';

/**
 * Which notes belong to a mission, and what the mission is about (ADR 0027, migration 0033).
 *
 * A person says both. An agent is refused before anything is looked up, here and by the row
 * policies: what is linked decides which claims the next agent is handed.
 *
 * Two versions must not be confused. The aggregate of these commands is the note's membership
 * (`mission_evidence`, by note) or the mission's subject (`mission_entities`), never `mission`:
 * adding a note does not conflict with moving the mission, so a transition queued on a phone
 * still finds the version it named. The events do carry the mission's id, and the context
 * revision is the last journal position that does, so an agent holding an older pack is told.
 *
 * Each command states an outcome rather than a change, so saying it twice, or from two phones,
 * is one decision. A repetition that changes nothing writes no event and moves no revision.
 */

const LINKS = 'mission_evidence';

export interface MissionNotePayload {
  missionId: string;
  evidenceId: string;
}

export interface MissionNoteResult {
  missionId: string;
  evidenceId: string;
  /** Whether the note belongs to the mission now. */
  linked: boolean;
}

function requirePerson(input: CommandInput<unknown>): string {
  if (input.actor.type !== 'user' || !input.actor.id) {
    throw forbidden('Only a person can say which notes belong to a mission, or what it is about.');
  }
  return input.actor.id;
}

/** Records that the note belongs to the mission. False when it already did. */
async function confirmLink(
  client: TenantClient,
  input: Pick<CommandInput, 'organizationId' | 'spaceId'>,
  actorId: string,
  { missionId, evidenceId }: MissionNotePayload,
): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO mission_evidence (organization_id, space_id, mission_id, evidence_id, standing,
                                   decided_by)
     VALUES ($1,$2,$3,$4,'confirmed',$5)
     ON CONFLICT (mission_id, evidence_id) DO UPDATE
       SET standing = 'confirmed', decided_by = EXCLUDED.decided_by, decided_at = now()
       WHERE mission_evidence.standing <> 'confirmed'`,
    [input.organizationId, input.spaceId, missionId, evidenceId, actorId],
  );
  return rowCount === 1;
}

const noteEvent = (type: string, link: MissionNotePayload) => ({
  type,
  payload: { mission_id: link.missionId, evidence_id: link.evidenceId },
});

/**
 * A capture made for a mission is a person saying the note belongs to it. Returns what the
 * capture's own outcome adds, so the mission's timeline shows it. A capture for no mission, or
 * one whose note was already linked, adds nothing.
 */
export async function linkCapture(
  client: TenantClient,
  input: CommandInput<{ missionId?: string }>,
  evidenceId: string,
): Promise<{ missionId?: string; events: { type: string; payload: unknown }[] }> {
  const { missionId } = input.payload;
  if (missionId === undefined) return { events: [] };
  const link = { missionId, evidenceId };
  const changed = await confirmLink(client, input, requirePerson(input), link);
  return { missionId, events: changed ? [noteEvent('mission.note_linked', link)] : [] };
}

const outcome = (
  link: MissionNotePayload,
  action: string,
  event: string,
  changed: boolean,
  linked: boolean,
): HandlerOutcome<MissionNoteResult> => ({
  aggregateType: LINKS,
  aggregateId: link.evidenceId,
  missionId: link.missionId,
  events: changed ? [noteEvent(event, link)] : [],
  audit: {
    action,
    resourceType: 'mission',
    resourceId: link.missionId,
    detail: { evidence_id: link.evidenceId, changed },
  },
  result: { missionId: link.missionId, evidenceId: link.evidenceId, linked },
});

/** Both ends, live and in the command's space. Anything else is one and the same 404 (§8.4). */
async function requireBoth(
  client: TenantClient,
  input: CommandInput<MissionNotePayload>,
): Promise<void> {
  await requireInSpace(client, input, 'missions', input.payload.missionId);
  await requireInSpace(client, input, 'evidence', input.payload.evidenceId);
}

/** The note belongs to the mission. Also the way back from an earlier no. */
export async function linkNoteHandler(
  client: TenantClient,
  input: CommandInput<MissionNotePayload>,
): Promise<HandlerOutcome<MissionNoteResult>> {
  const actorId = requirePerson(input);
  await requireBoth(client, input);
  const changed = await confirmLink(client, input, actorId, input.payload);
  return outcome(input.payload, 'mission.link_note', 'mission.note_linked', changed, true);
}

/**
 * The note does not belong to the mission after all. It is remembered as a no: whoever took it out
 * does not want it suggested back. For a note that was never linked there is nothing to do.
 */
export async function unlinkNoteHandler(
  client: TenantClient,
  input: CommandInput<MissionNotePayload>,
): Promise<HandlerOutcome<MissionNoteResult>> {
  const actorId = requirePerson(input);
  await requireBoth(client, input);
  const { rowCount } = await client.query(
    `UPDATE mission_evidence SET standing = 'dismissed', decided_by = $3, decided_at = now()
      WHERE mission_id = $1 AND evidence_id = $2 AND standing = 'confirmed'`,
    [input.payload.missionId, input.payload.evidenceId, actorId],
  );
  return outcome(
    input.payload,
    'mission.unlink_note',
    'mission.note_unlinked',
    rowCount === 1,
    false,
  );
}

/**
 * No to a suggestion. It answers a suggestion only: if somebody has linked the note since this
 * person saw it, a refusal that waited in an outbox must not quietly undo that.
 */
export async function dismissNoteHandler(
  client: TenantClient,
  input: CommandInput<MissionNotePayload>,
): Promise<HandlerOutcome<MissionNoteResult>> {
  const actorId = requirePerson(input);
  await requireBoth(client, input);
  const { missionId, evidenceId } = input.payload;
  const inserted = await client.query(
    `INSERT INTO mission_evidence (organization_id, space_id, mission_id, evidence_id, standing,
                                   decided_by)
     VALUES ($1,$2,$3,$4,'dismissed',$5)
     ON CONFLICT (mission_id, evidence_id) DO NOTHING`,
    [input.organizationId, input.spaceId, missionId, evidenceId, actorId],
  );
  if (inserted.rowCount !== 1) {
    const { rows } = await client.query<{ standing: string }>(
      'SELECT standing FROM mission_evidence WHERE mission_id = $1 AND evidence_id = $2',
      [missionId, evidenceId],
    );
    if (rows[0]?.standing === 'confirmed') {
      throw conflict('That note is already linked to the mission. Unlink it instead.');
    }
  }
  return outcome(
    input.payload,
    'mission.dismiss_note',
    'mission.note_dismissed',
    inserted.rowCount === 1,
    false,
  );
}

// ---------------------------------------------------------------------------
// mission.set_entities
// ---------------------------------------------------------------------------

export interface SetMissionEntitiesPayload {
  missionId: string;
  entityIds: string[];
}

/** What the mission is about: exactly these, replacing what was said before. */
export async function setMissionEntitiesHandler(
  client: TenantClient,
  input: CommandInput<SetMissionEntitiesPayload>,
): Promise<HandlerOutcome<{ missionId: string; entityIds: string[] }>> {
  const actorId = requirePerson(input);
  const { missionId } = input.payload;
  await requireInSpace(client, input, 'missions', missionId);
  const wanted = [...new Set(input.payload.entityIds)];

  // Another name for something means the thing itself. A merge made later is followed on reading.
  const { rows: roots } = await client.query<{ start_id: string; id: string }>(
    `WITH RECURSIVE chain(start_id, id, merged_into) AS (
       SELECT id, id, merged_into FROM entities
        WHERE id = ANY($1::uuid[]) AND space_id = $2 AND organization_id = $3
          AND deleted_at IS NULL
       UNION
       SELECT c.start_id, p.id, p.merged_into
         FROM chain c JOIN entities p ON p.id = c.merged_into AND p.deleted_at IS NULL
     )
     SELECT start_id, id FROM chain WHERE merged_into IS NULL`,
    [wanted, input.spaceId, input.organizationId],
  );
  if (roots.length !== wanted.length) throw notFound();
  const entityIds = [...new Set(roots.map((row) => row.id))].sort();

  // One set at a time: two replacements side by side would leave the union of both.
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('mission-entities:' || $1, 0))`,
    [missionId],
  );
  const removed = await client.query(
    `DELETE FROM mission_entities WHERE mission_id = $1 AND entity_id <> ALL($2::uuid[])`,
    [missionId, entityIds],
  );
  const added = await client.query(
    `INSERT INTO mission_entities (organization_id, space_id, mission_id, entity_id, decided_by)
     SELECT $1, $2, $3, id, $4 FROM unnest($5::uuid[]) AS id
     ON CONFLICT (mission_id, entity_id) DO NOTHING`,
    [input.organizationId, input.spaceId, missionId, actorId, entityIds],
  );
  const changed = (removed.rowCount ?? 0) + (added.rowCount ?? 0) > 0;
  return {
    aggregateType: 'mission_entities',
    aggregateId: missionId,
    missionId,
    events: changed
      ? [
          {
            type: 'mission.entities_set',
            payload: { mission_id: missionId, entity_ids: entityIds },
          },
        ]
      : [],
    audit: {
      action: 'mission.set_entities',
      resourceType: 'mission',
      resourceId: missionId,
      detail: { entity_ids: entityIds, changed },
    },
    result: { missionId, entityIds },
  };
}
