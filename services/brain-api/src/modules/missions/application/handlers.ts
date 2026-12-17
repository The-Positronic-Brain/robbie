import type { TenantClient } from '@robbie-brain/db';
import type { CommandInput, HandlerOutcome } from '../../journal/application/command-bus.js';
import { badRequest, notFound } from '../../../platform/problem.js';
import { canTransition, isTerminal, type MissionState } from '../domain/state-machine.js';

/**
 * Mission commands (spec §9.5, Epic F).
 *
 * Every handler here receives an open, tenant-scoped transaction from the command bus and
 * returns the events, jobs and audit entry that describe what it changed. It cannot skip the
 * journal, because it never writes the journal itself.
 */

// ---------------------------------------------------------------------------
// mission.create
// ---------------------------------------------------------------------------

export interface CreateMissionPayload {
  title: string;
  objective: string;
  definitionOfDone?: string;
  intentId?: string;
  priority?: number;
  dueAt?: string;
  sensitivity?: string;
}

export async function createMissionHandler(
  client: TenantClient,
  input: CommandInput<CreateMissionPayload>,
): Promise<HandlerOutcome<{ missionId: string; state: string; createdAt: string }>> {
  const { payload } = input;

  const { rows } = await client.query<{ id: string; created_at: string }>(
    `INSERT INTO missions (organization_id, space_id, intent_id, title, objective,
                           definition_of_done, priority, due_at, sensitivity, created_by,
                           created_by_sp, source_type, source_id, state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'draft')
     RETURNING id, created_at`,
    [
      input.organizationId,
      input.spaceId,
      payload.intentId ?? null,
      payload.title,
      payload.objective,
      payload.definitionOfDone ?? null,
      payload.priority ?? 0,
      payload.dueAt ?? null,
      payload.sensitivity ?? 'internal',
      input.actor.type === 'service_principal' ? null : input.actor.id,
      input.actor.type === 'service_principal' ? input.actor.id : null,
      input.actor.type === 'service_principal' ? 'model' : 'user',
      input.actor.id,
    ],
  );
  const mission = rows[0];
  if (!mission) throw new Error('Failed to create mission');

  // The creator owns the mission. Without this they would have no membership row, and
  // "who is working on this" would be empty from the start.
  await client.query(
    `INSERT INTO mission_members (mission_id, user_id, service_principal_id, role)
     VALUES ($1,$2,$3,'owner')`,
    [
      mission.id,
      input.actor.type === 'user' ? input.actor.id : null,
      input.actor.type === 'service_principal' ? input.actor.id : null,
    ],
  );

  if (payload.intentId) {
    await client.query(
      `UPDATE intents SET status = 'promoted', promoted_to = $1, updated_at = now()
       WHERE id = $2`,
      [mission.id, payload.intentId],
    );
  }

  return {
    aggregateType: 'mission',
    aggregateId: mission.id,
    events: [
      {
        type: 'mission.created',
        payload: {
          mission_id: mission.id,
          title: payload.title,
          state: 'draft',
          has_definition_of_done: Boolean(payload.definitionOfDone),
        },
      },
    ],
    audit: {
      action: 'mission.create',
      resourceType: 'mission',
      resourceId: mission.id,
      detail: { title: payload.title },
    },
    result: { missionId: mission.id, state: 'draft', createdAt: mission.created_at },
    missionId: mission.id,
  };
}

// ---------------------------------------------------------------------------
// mission.transition
// ---------------------------------------------------------------------------

export interface TransitionMissionPayload {
  missionId: string;
  toState: MissionState;
  reason?: string;
}

export async function transitionMissionHandler(
  client: TenantClient,
  input: CommandInput<TransitionMissionPayload>,
): Promise<HandlerOutcome<{ missionId: string; from: string; to: string }>> {
  const { payload } = input;

  const { rows } = await client.query<{ state: MissionState }>(
    'SELECT state FROM missions WHERE id = $1 AND deleted_at IS NULL',
    [payload.missionId],
  );
  const current = rows[0];
  // 404 rather than 403: an unreadable mission and a nonexistent one must be
  // indistinguishable (§8.4).
  if (!current) throw notFound();

  const check = canTransition(current.state, payload.toState);
  if (!check.allowed) throw badRequest(check.reason);
  if (check.requiresReason && !payload.reason?.trim()) {
    throw badRequest(
      `Moving a mission to '${payload.toState}' requires a reason — the state alone does not ` +
        `record why it happened.`,
    );
  }

  await client.query(
    `UPDATE missions
     SET state = $2,
         state_reason = $3,
         closed_at = CASE WHEN $4 THEN now() ELSE NULL END,
         updated_at = now()
     WHERE id = $1`,
    [payload.missionId, payload.toState, payload.reason ?? null, isTerminal(payload.toState)],
  );

  return {
    aggregateType: 'mission',
    aggregateId: payload.missionId,
    events: [
      {
        type: 'mission.transitioned',
        payload: {
          mission_id: payload.missionId,
          from: current.state,
          to: payload.toState,
          reason: payload.reason ?? null,
        },
      },
    ],
    audit: {
      action: 'mission.transition',
      resourceType: 'mission',
      resourceId: payload.missionId,
      detail: { from: current.state, to: payload.toState },
    },
    result: { missionId: payload.missionId, from: current.state, to: payload.toState },
    missionId: payload.missionId,
  };
}

// ---------------------------------------------------------------------------
// decision.record
// ---------------------------------------------------------------------------

export interface RecordDecisionPayload {
  missionId?: string;
  title: string;
  statement: string;
  rationale?: string;
  options?: {
    label: string;
    description?: string;
    chosen?: boolean;
    rejectedBecause?: string;
  }[];
  supersedesDecisionId?: string;
}

export async function recordDecisionHandler(
  client: TenantClient,
  input: CommandInput<RecordDecisionPayload>,
): Promise<HandlerOutcome<{ decisionId: string; decidedAt: string }>> {
  const { payload } = input;

  const { rows } = await client.query<{ id: string; decided_at: string }>(
    `INSERT INTO decisions (organization_id, space_id, mission_id, title, statement, rationale,
                            decided_by, decided_by_sp, source_type, source_id, status,
                            review_state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING id, decided_at`,
    [
      input.organizationId,
      input.spaceId,
      payload.missionId ?? null,
      payload.title,
      payload.statement,
      payload.rationale ?? null,
      input.actor.type === 'user' ? input.actor.id : null,
      input.actor.type === 'service_principal' ? input.actor.id : null,
      input.actor.type === 'service_principal' ? 'model' : 'user',
      input.actor.id,
      // An agent may propose a decision. Only a person's is "decided": the context pack lists
      // decided decisions as settled, which an agent obeying a poisoned document must not be
      // able to write (§3.4, ADR 0023).
      input.actor.type === 'user' ? 'decided' : 'proposed',
      input.actor.type === 'user' ? 'accepted' : 'proposed',
    ],
  );
  const decision = rows[0];
  if (!decision) throw new Error('Failed to record decision');

  // The rejected options are the part worth keeping: a decision without them cannot teach
  // anything to whoever revisits it (§9.5).
  let ordinal = 0;
  for (const option of payload.options ?? []) {
    await client.query(
      `INSERT INTO decision_options (decision_id, label, description, chosen, rejected_because,
                                     ordinal)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [
        decision.id,
        option.label,
        option.description ?? null,
        option.chosen ?? false,
        option.rejectedBecause ?? null,
        ordinal++,
      ],
    );
  }

  if (payload.supersedesDecisionId && input.actor.type === 'user') {
    await client.query(
      `UPDATE decisions SET status = 'superseded', superseded_by = $1, updated_at = now()
       WHERE id = $2`,
      [decision.id, payload.supersedesDecisionId],
    );
  }

  return {
    aggregateType: 'decision',
    aggregateId: decision.id,
    events: [
      {
        type: 'decision.recorded',
        payload: {
          decision_id: decision.id,
          mission_id: payload.missionId ?? null,
          title: payload.title,
          option_count: payload.options?.length ?? 0,
          supersedes: payload.supersedesDecisionId ?? null,
        },
      },
    ],
    audit: {
      action: 'decision.record',
      resourceType: 'decision',
      resourceId: decision.id,
      detail: { title: payload.title, mission_id: payload.missionId ?? null },
    },
    result: { decisionId: decision.id, decidedAt: decision.decided_at },
    ...(payload.missionId ? { missionId: payload.missionId } : {}),
  };
}

// ---------------------------------------------------------------------------
// open_loop.create / open_loop.answer
// ---------------------------------------------------------------------------

export interface CreateOpenLoopPayload {
  missionId?: string;
  question: string;
  loopType?: string;
  blockedOn?: string;
  dueAt?: string;
}

export async function createOpenLoopHandler(
  client: TenantClient,
  input: CommandInput<CreateOpenLoopPayload>,
): Promise<HandlerOutcome<{ openLoopId: string }>> {
  const { payload } = input;

  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO open_loops (organization_id, space_id, mission_id, question, loop_type,
                             blocked_on, due_at, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING id`,
    [
      input.organizationId,
      input.spaceId,
      payload.missionId ?? null,
      payload.question,
      payload.loopType ?? 'question',
      payload.blockedOn ?? null,
      payload.dueAt ?? null,
      input.actor.type === 'user' ? input.actor.id : null,
    ],
  );
  const loop = rows[0];
  if (!loop) throw new Error('Failed to create open loop');

  return {
    aggregateType: 'open_loop',
    aggregateId: loop.id,
    events: [
      {
        type: 'open_loop.created',
        payload: {
          open_loop_id: loop.id,
          mission_id: payload.missionId ?? null,
          loop_type: payload.loopType ?? 'question',
        },
      },
    ],
    audit: {
      action: 'open_loop.create',
      resourceType: 'open_loop',
      resourceId: loop.id,
      detail: { mission_id: payload.missionId ?? null },
    },
    result: { openLoopId: loop.id },
    ...(payload.missionId ? { missionId: payload.missionId } : {}),
  };
}

export interface AnswerOpenLoopPayload {
  openLoopId: string;
  answer: string;
}

export async function answerOpenLoopHandler(
  client: TenantClient,
  input: CommandInput<AnswerOpenLoopPayload>,
): Promise<HandlerOutcome<{ openLoopId: string }>> {
  const { payload } = input;

  const { rows } = await client.query<{ mission_id: string | null; status: string }>(
    'SELECT mission_id, status FROM open_loops WHERE id = $1 AND deleted_at IS NULL',
    [payload.openLoopId],
  );
  const loop = rows[0];
  if (!loop) throw notFound();
  if (loop.status !== 'open') {
    throw badRequest(`This open loop is already '${loop.status}'.`);
  }

  await client.query(
    `UPDATE open_loops
     SET status = 'answered', answer = $2, answered_at = now(), answered_by = $3,
         updated_at = now()
     WHERE id = $1`,
    [payload.openLoopId, payload.answer, input.actor.type === 'user' ? input.actor.id : null],
  );

  return {
    aggregateType: 'open_loop',
    aggregateId: payload.openLoopId,
    events: [
      {
        type: 'open_loop.answered',
        payload: { open_loop_id: payload.openLoopId, mission_id: loop.mission_id },
      },
    ],
    audit: {
      action: 'open_loop.answer',
      resourceType: 'open_loop',
      resourceId: payload.openLoopId,
      detail: {},
    },
    result: { openLoopId: payload.openLoopId },
    ...(loop.mission_id ? { missionId: loop.mission_id } : {}),
  };
}

// ---------------------------------------------------------------------------
// outcome.record
// ---------------------------------------------------------------------------

export interface RecordOutcomePayload {
  missionId?: string;
  decisionId?: string;
  statement: string;
  result: 'success' | 'partial' | 'failure' | 'inconclusive';
  verifiedBy?: string;
  verificationNote?: string;
}

export async function recordOutcomeHandler(
  client: TenantClient,
  input: CommandInput<RecordOutcomePayload>,
): Promise<HandlerOutcome<{ outcomeId: string }>> {
  const { payload } = input;

  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO outcomes (organization_id, space_id, mission_id, decision_id, statement,
                           result, verified_by, verification_note, created_by, created_by_sp,
                           source_type)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING id`,
    [
      input.organizationId,
      input.spaceId,
      payload.missionId ?? null,
      payload.decisionId ?? null,
      payload.statement,
      payload.result,
      payload.verifiedBy ?? 'user_assertion',
      payload.verificationNote ?? null,
      input.actor.type === 'service_principal' ? null : input.actor.id,
      input.actor.type === 'service_principal' ? input.actor.id : null,
      input.actor.type === 'service_principal' ? 'model' : 'user',
    ],
  );
  const outcome = rows[0];
  if (!outcome) throw new Error('Failed to record outcome');

  return {
    aggregateType: 'outcome',
    aggregateId: outcome.id,
    events: [
      {
        type: 'outcome.recorded',
        payload: {
          outcome_id: outcome.id,
          mission_id: payload.missionId ?? null,
          result: payload.result,
          verified_by: payload.verifiedBy ?? 'user_assertion',
        },
      },
    ],
    audit: {
      action: 'outcome.record',
      resourceType: 'outcome',
      resourceId: outcome.id,
      detail: { result: payload.result, mission_id: payload.missionId ?? null },
    },
    result: { outcomeId: outcome.id },
    ...(payload.missionId ? { missionId: payload.missionId } : {}),
  };
}
