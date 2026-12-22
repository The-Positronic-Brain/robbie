import { withTenantTransaction, type TenantClient, type TenantContext } from '@robbie-brain/db';
import type { MissionMovePreview } from '@robbie-brain/contracts';
import type { Pool } from 'pg';
import type { CommandInput, HandlerOutcome } from '../../journal/application/command-bus.js';
import { notFound } from '../../../platform/problem.js';
import { sqlRefusal } from '../../../platform/sql-refusal.js';

/**
 * mission.move — a mission goes to another space, with what people wrote in it (ADR 0032).
 *
 * The database function decides who may and does all of it: the rows of two spaces change at
 * once, which no tenant context can. It also writes the two change-feed events, one per space,
 * so the command itself has none.
 */

export interface MoveMissionPayload {
  missionId: string;
  toSpaceId: string;
  expectedVersion: number;
}

export interface MoveMissionResult {
  version: number;
  notes: number;
  claims: number;
  fromSpaceId: string;
  toOrganizationId: string;
  awaySequence: string;
  arrivedSequence: string;
}

const refuse = (error: unknown): never => {
  throw sqlRefusal(error) ?? error;
};

export async function moveMissionHandler(
  client: TenantClient,
  input: CommandInput<MoveMissionPayload>,
): Promise<HandlerOutcome<MoveMissionResult>> {
  const { missionId, toSpaceId, expectedVersion } = input.payload;
  const { rows } = await client
    .query<{
      version: number;
      notes: number;
      claims: number;
      from_space: string;
      to_organization: string;
      away_sequence: string;
      arrived_sequence: string;
    }>('SELECT * FROM app_move_mission($1, $2, $3)', [missionId, toSpaceId, expectedVersion])
    .catch(refuse);
  const moved = rows[0]!;

  return {
    // Not 'mission': the function has already moved the mission's version, to the other side.
    aggregateType: 'mission_move',
    aggregateId: missionId,
    events: [],
    audit: { action: 'mission.move', resourceType: 'mission', resourceId: missionId },
    result: {
      version: moved.version,
      notes: moved.notes,
      claims: moved.claims,
      fromSpaceId: moved.from_space,
      toOrganizationId: moved.to_organization,
      awaySequence: moved.away_sequence,
      arrivedSequence: moved.arrived_sequence,
    },
  };
}

export async function previewMissionMove(
  pool: Pool,
  ctx: TenantContext,
  missionId: string,
  toSpaceId?: string,
): Promise<MissionMovePreview> {
  return withTenantTransaction(pool, { ...ctx, readOnly: true }, async (client) => {
    const may = await client.query<{ may: boolean | null }>(
      'SELECT app_can_move_mission($1) AS may',
      [missionId],
    );
    const canMove = may.rows[0]?.may ?? null;
    if (canMove === null) throw notFound();
    if (toSpaceId === undefined) return { can_move: canMove };

    await client
      .query('SELECT app_check_mission_move($1, $2)', [missionId, toSpaceId])
      .catch(refuse);
    const { rows } = await client.query<{
      notes: number;
      claims: number;
      entities: number;
      questions: number;
      decisions: number;
      artifacts: number;
    }>('SELECT * FROM app_mission_move_counts($1)', [missionId]);
    const counts = rows[0]!;
    return {
      can_move: true,
      notes_unlinked: counts.notes,
      claims_unlinked: counts.claims,
      entities_unlinked: counts.entities,
      questions: counts.questions,
      decisions: counts.decisions,
      artifacts_unlinked: counts.artifacts,
    };
  });
}
