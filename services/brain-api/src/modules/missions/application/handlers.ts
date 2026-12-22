import type { TenantClient } from '@robbie-brain/db';
import type { CommandInput, HandlerOutcome } from '../../journal/application/command-bus.js';
import { requireInSpace } from '../../journal/application/require-in-space.js';
import { badRequest, conflict, forbidden, notFound } from '../../../platform/problem.js';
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
  await requireInSpace(client, input, 'intents', payload.intentId);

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
    'SELECT state FROM missions WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
    [payload.missionId],
  );
  const current = rows[0];
  // 404 rather than 403: an unreadable mission and a nonexistent one must be
  // indistinguishable (§8.4).
  if (!current) throw notFound();

  // Closing a mission, or reopening a closed one, is a person's decision (ADR 0023). The row is
  // locked above so a person closing it concurrently cannot be undone by a stale read here: the
  // agent waits, then sees the terminal state and is refused.
  if (input.actor.type !== 'user' && (isTerminal(payload.toState) || isTerminal(current.state))) {
    const terminal = isTerminal(payload.toState) ? payload.toState : current.state;
    throw forbidden(
      `An agent cannot move a mission into or out of '${terminal}'. ` +
        `Move it to 'review' and a person will close it (§3.4).`,
    );
  }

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
  await requireInSpace(client, input, 'missions', payload.missionId);
  await requireInSpace(client, input, 'decisions', payload.supersedesDecisionId);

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

  await requireInSpace(client, input, 'missions', payload.missionId);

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

export type AnswerOpenLoopResult = {
  openLoopId: string;
  /** 'answered' closed the loop (a person); 'proposed' left it open for a person (an agent). */
  answerState: 'answered' | 'proposed';
};

/**
 * A person's answer closes the loop. An agent's is stored as a proposal and the loop stays open,
 * because a closed loop leaves the context pack and an agent that obeys a poisoned document
 * could otherwise silence any question a person is waiting on (ADR 0023, addendum).
 *
 * The row is read FOR UPDATE: a person answering or dismissing between this check and the write
 * would otherwise be overwritten by a stale proposal.
 */
export async function answerOpenLoopHandler(
  client: TenantClient,
  input: CommandInput<AnswerOpenLoopPayload>,
): Promise<HandlerOutcome<AnswerOpenLoopResult>> {
  const { payload } = input;
  if (input.actor.type !== 'user' && input.actor.type !== 'service_principal') {
    throw forbidden('Only a person or an agent can answer an open loop.');
  }

  const { rows } = await client.query<{
    mission_id: string | null;
    status: string;
    proposed_by_sp: string | null;
  }>(
    `SELECT mission_id, status, proposed_by_sp FROM open_loops
     WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [payload.openLoopId],
  );
  const loop = rows[0];
  if (!loop) throw notFound();
  if (loop.status !== 'open') {
    throw badRequest(`This open loop is already '${loop.status}'.`);
  }

  const missionPart = loop.mission_id ? { missionId: loop.mission_id } : {};

  if (input.actor.type === 'user') {
    // Confirming a proposal and answering with other text are the same act; either way the
    // pending proposal is cleared with the status change (the table forbids keeping it).
    await client.query(
      `UPDATE open_loops
       SET status = 'answered', answer = $2, answered_at = now(), answered_by = $3,
           proposed_answer = NULL, proposed_by_sp = NULL, proposed_at = NULL,
           updated_at = now()
       WHERE id = $1`,
      [payload.openLoopId, payload.answer, input.actor.id],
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
      result: { openLoopId: payload.openLoopId, answerState: 'answered' },
      ...missionPart,
    };
  }

  // One pending proposal per loop. The same agent may replace its own; another may not, or it
  // could overwrite what the first agent proposed before a person has looked at it.
  if (loop.proposed_by_sp !== null && loop.proposed_by_sp !== input.actor.id) {
    throw conflict(
      'Another agent has already proposed an answer to this open loop. A person will confirm or ' +
        'discard it.',
    );
  }
  await client.query(
    `UPDATE open_loops
     SET proposed_answer = $2, proposed_by_sp = $3, proposed_at = now(), updated_at = now()
     WHERE id = $1`,
    [payload.openLoopId, payload.answer, input.actor.id],
  );
  return {
    aggregateType: 'open_loop',
    aggregateId: payload.openLoopId,
    events: [
      {
        type: 'open_loop.answer_proposed',
        payload: { open_loop_id: payload.openLoopId, mission_id: loop.mission_id },
      },
    ],
    audit: {
      action: 'open_loop.propose_answer',
      resourceType: 'open_loop',
      resourceId: payload.openLoopId,
      detail: {},
    },
    result: { openLoopId: payload.openLoopId, answerState: 'proposed' },
    ...missionPart,
  };
}

export interface DismissProposedAnswerPayload {
  openLoopId: string;
}

/** A person discards an agent's proposed answer; the loop stays open. */
export async function dismissProposedAnswerHandler(
  client: TenantClient,
  input: CommandInput<DismissProposedAnswerPayload>,
): Promise<HandlerOutcome<{ openLoopId: string }>> {
  const { payload } = input;
  if (input.actor.type !== 'user') {
    throw forbidden(
      'A proposed answer is discarded by a person. An agent may replace its own proposal by ' +
        'proposing again (§3.4).',
    );
  }

  const { rows } = await client.query<{
    mission_id: string | null;
    status: string;
    proposed_by_sp: string | null;
  }>(
    `SELECT mission_id, status, proposed_by_sp FROM open_loops
     WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`,
    [payload.openLoopId],
  );
  const loop = rows[0];
  if (!loop) throw notFound();
  if (loop.status !== 'open') {
    throw badRequest(`This open loop is already '${loop.status}'.`);
  }
  if (loop.proposed_by_sp === null) {
    throw badRequest('This open loop has no proposed answer to discard.');
  }

  await client.query(
    `UPDATE open_loops
     SET proposed_answer = NULL, proposed_by_sp = NULL, proposed_at = NULL, updated_at = now()
     WHERE id = $1`,
    [payload.openLoopId],
  );

  return {
    aggregateType: 'open_loop',
    aggregateId: payload.openLoopId,
    events: [
      {
        type: 'open_loop.answer_dismissed',
        payload: { open_loop_id: payload.openLoopId, mission_id: loop.mission_id },
      },
    ],
    audit: {
      action: 'open_loop.dismiss_answer',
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
  await requireInSpace(client, input, 'missions', payload.missionId);
  await requireInSpace(client, input, 'decisions', payload.decisionId);

  // Saying nothing about it means a person vouches for the result when a person sends it, and only
  // that the agent says so when an agent does (ADR 0029).
  const byAgent = input.actor.type === 'service_principal';
  if (byAgent && payload.verifiedBy === 'user_assertion') {
    throw badRequest(
      'An agent cannot say that a person verified this. Leave `verified_by` out, or name the ' +
        'check or the receipt.',
    );
  }
  const verifiedBy = payload.verifiedBy ?? (byAgent ? 'agent_report' : 'user_assertion');

  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO outcomes (organization_id, space_id, mission_id, decision_id, statement,
                           result, verified_by, verification_note, created_by, created_by_sp,
                           source_type, review_state)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING id`,
    [
      input.organizationId,
      input.spaceId,
      payload.missionId ?? null,
      payload.decisionId ?? null,
      payload.statement,
      payload.result,
      verifiedBy,
      payload.verificationNote ?? null,
      byAgent ? null : input.actor.id,
      byAgent ? input.actor.id : null,
      byAgent ? 'model' : 'user',
      byAgent ? 'proposed' : 'accepted',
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
          verified_by: verifiedBy,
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
