import type { TenantClient } from '@robbie-brain/db';
import type {
  CommandHandler,
  CommandInput,
  HandlerOutcome,
} from '../../journal/application/command-bus.js';
import { lockSpaceEntities } from '../../cognition/application/entity-handlers.js';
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
 *
 * But an outcome can also arrive after somebody has decided otherwise, and an old answer must not
 * undo a newer one. The client says which decision it saw (`expected_decision_version`), and if
 * another has been taken since, the answer is a 409. A client that does not say is held to the
 * time it gives: a command issued before the standing decision was taken is refused.
 */

const LINKS = 'mission_evidence';

export interface MissionNotePayload {
  missionId: string;
  evidenceId: string;
  /** The decision the person was looking at; 0 when there was none. */
  expectedDecisionVersion?: number;
}

export interface MissionNoteResult {
  missionId: string;
  evidenceId: string;
  /** Whether the note belongs to the mission now. */
  linked: boolean;
  /** The decision that stands now, to name in the next command about this pair. */
  decisionVersion: number;
}

function requirePerson(input: CommandInput<unknown>): string {
  if (input.actor.type !== 'user' || !input.actor.id) {
    throw forbidden('Only a person can say which notes belong to a mission, or what it is about.');
  }
  return input.actor.id;
}

type Standing = 'confirmed' | 'dismissed';
type Pair = Pick<MissionNotePayload, 'missionId' | 'evidenceId'>;

interface Decision {
  /** Null when nobody has decided about the pair. */
  standing: Standing | null;
  version: number;
  decidedAt: Date | null;
}

/** What stands for this pair. Nobody else decides about it until this transaction ends. */
async function lockDecision(client: TenantClient, pair: Pair): Promise<Decision> {
  // A row that may not exist yet cannot be locked itself. Taken before the pair's row and the
  // aggregate's, and one per command, so two commands cannot hold what the other waits for.
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('mission-note:' || $1, 0))`, [
    `${pair.missionId}:${pair.evidenceId}`,
  ]);
  const { rows } = await client.query<{ standing: Standing; version: number; decided_at: Date }>(
    `SELECT standing, version, decided_at FROM mission_evidence
      WHERE mission_id = $1 AND evidence_id = $2`,
    [pair.missionId, pair.evidenceId],
  );
  const row = rows[0];
  return row
    ? { standing: row.standing, version: row.version, decidedAt: row.decided_at }
    : { standing: null, version: 0, decidedAt: null };
}

/**
 * When the person decided: what an offline command says, never later than now. Stored as the time
 * of the decision, so a queue that drains in order does not find its own first command newer than
 * its second.
 */
const decidedAt = (input: Pick<CommandInput, 'issuedAt'>): Date =>
  new Date(Math.min(input.issuedAt?.getTime() ?? Infinity, Date.now()));

/** Whether an offline command was issued before the decision that stands was taken. */
const isOlder = (input: Pick<CommandInput, 'issuedAt'>, current: Decision): boolean =>
  input.issuedAt !== undefined &&
  current.decidedAt !== null &&
  decidedAt(input).getTime() < current.decidedAt.getTime();

/** Writes a decision that differs from the one that stands. Returns its version. */
async function decide(
  client: TenantClient,
  input: Pick<CommandInput, 'organizationId' | 'spaceId' | 'issuedAt'>,
  actorId: string,
  pair: Pair,
  standing: Standing,
): Promise<number> {
  const { rows } = await client.query<{ version: number }>(
    `INSERT INTO mission_evidence (organization_id, space_id, mission_id, evidence_id, standing,
                                   decided_by, decided_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     ON CONFLICT (mission_id, evidence_id) DO UPDATE
       SET standing = EXCLUDED.standing, decided_by = EXCLUDED.decided_by,
           decided_at = EXCLUDED.decided_at, version = mission_evidence.version + 1
     RETURNING version`,
    [
      input.organizationId,
      input.spaceId,
      pair.missionId,
      pair.evidenceId,
      standing,
      actorId,
      decidedAt(input),
    ],
  );
  return rows[0]!.version;
}

const noteEvent = (type: string, link: Pair) => ({
  type,
  payload: { mission_id: link.missionId, evidence_id: link.evidenceId },
});

/**
 * A capture made for a mission is a person saying the note belongs to it. Returns what the
 * capture's own outcome adds, so the mission's timeline shows it. A capture for no mission, or
 * one whose note was already linked, adds nothing.
 *
 * Two captures keep their note and get no link. One is text an agent captured: it uses a person's
 * credential, and the mission it names is not that person's choice (ADR 0024). The other repeats
 * an existing note after somebody has decided about it: refusing would lose what was captured.
 */
export async function linkCapture(
  client: TenantClient,
  input: CommandInput<{ missionId?: string; sourceType?: string }>,
  evidenceId: string,
): Promise<{ missionId?: string; events: { type: string; payload: unknown }[] }> {
  const { missionId, sourceType } = input.payload;
  if (missionId === undefined) return { events: [] };
  if (sourceType === 'model' || input.actor.type !== 'user') return { missionId, events: [] };
  const actorId = requirePerson(input);
  const pair = { missionId, evidenceId };
  const current = await lockDecision(client, pair);
  if (current.standing === 'confirmed' || isOlder(input, current)) return { missionId, events: [] };
  await decide(client, input, actorId, pair, 'confirmed');
  return { missionId, events: [noteEvent('mission.note_linked', pair)] };
}

/**
 * One decision about one pair. `action` names the command and `event` what it writes when it
 * changes something.
 */
async function decideNote(
  client: TenantClient,
  input: CommandInput<MissionNotePayload>,
  wanted: Standing,
  names: { action: string; event: string },
  /** What to do about the decision that stands: leave it, or refuse. Undefined goes on. */
  settle: (current: Decision) => 'leave' | undefined,
): Promise<HandlerOutcome<MissionNoteResult>> {
  const actorId = requirePerson(input);
  const { missionId, evidenceId, expectedDecisionVersion } = input.payload;
  // Both ends, live and in the command's space. Anything else is one and the same 404 (§8.4).
  await requireInSpace(client, input, 'missions', missionId);
  await requireInSpace(client, input, 'evidence', evidenceId);

  const pair = { missionId, evidenceId };
  const current = await lockDecision(client, pair);
  let { standing, version } = current;
  let changed = false;
  // Already as asked: nothing to overwrite, whoever said it and whatever this client had seen.
  if (standing !== wanted && settle(current) !== 'leave') {
    const stale =
      expectedDecisionVersion === undefined
        ? isOlder(input, current)
        : expectedDecisionVersion !== current.version;
    if (stale) {
      throw conflict(
        'Somebody has decided about this note and this mission since. Look again, then decide.',
      );
    }
    version = await decide(client, input, actorId, pair, wanted);
    standing = wanted;
    changed = true;
  }
  return {
    aggregateType: LINKS,
    aggregateId: evidenceId,
    missionId,
    events: changed ? [noteEvent(names.event, pair)] : [],
    audit: {
      action: names.action,
      resourceType: 'mission',
      resourceId: missionId,
      detail: { evidence_id: evidenceId, changed },
    },
    result: {
      missionId,
      evidenceId,
      linked: standing === 'confirmed',
      decisionVersion: version,
    },
  };
}

/** The note belongs to the mission. Also the way back from an earlier no. */
export const linkNoteHandler: CommandHandler<MissionNotePayload, MissionNoteResult> = (
  client,
  input,
) =>
  decideNote(
    client,
    input,
    'confirmed',
    { action: 'mission.link_note', event: 'mission.note_linked' },
    () => undefined,
  );

/**
 * The note does not belong to the mission after all. It is remembered as a no: whoever took it out
 * does not want it suggested back. For a note that was never linked there is nothing to do.
 */
export const unlinkNoteHandler: CommandHandler<MissionNotePayload, MissionNoteResult> = (
  client,
  input,
) =>
  decideNote(
    client,
    input,
    'dismissed',
    { action: 'mission.unlink_note', event: 'mission.note_unlinked' },
    (current) => (current.standing === null ? 'leave' : undefined),
  );

/**
 * No to a suggestion. It answers a suggestion only: if somebody has linked the note since this
 * person saw it, a refusal that waited in an outbox must not quietly undo that.
 */
export const dismissNoteHandler: CommandHandler<MissionNotePayload, MissionNoteResult> = (
  client,
  input,
) =>
  decideNote(
    client,
    input,
    'dismissed',
    { action: 'mission.dismiss_note', event: 'mission.note_dismissed' },
    (current) => {
      if (current.standing === 'confirmed') {
        throw conflict('That note is already linked to the mission. Unlink it instead.');
      }
      return undefined;
    },
  );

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

  // A merge must not land between reading the roots and tying them: it tells the missions that are
  // tied when it happens (`tellMissions`). It also keeps two replacements from leaving the union
  // of both.
  await lockSpaceEntities(client, input.spaceId);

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
