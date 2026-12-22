import { Type, type Static } from '@sinclair/typebox';
import { Sensitivity, Timestamp, Uuid } from './primitives.js';

/**
 * Missions (spec §9.5, §2.1).
 *
 * A mission is the unit of continuity — the thing an agent picks up mid-flight and a person
 * resumes weeks later. That is why `definition_of_done` exists: §26 requires a mission to
 * carry one, because without it "finished" is an opinion and an outcome has nothing to be
 * checked against.
 */

export const MissionState = Type.Union([
  Type.Literal('draft'),
  Type.Literal('active'),
  Type.Literal('blocked'),
  Type.Literal('review'),
  Type.Literal('done'),
  Type.Literal('abandoned'),
]);
export type MissionState = Static<typeof MissionState>;

export const Mission = Type.Object({
  id: Uuid,
  organization_id: Uuid,
  space_id: Uuid,
  intent_id: Type.Union([Uuid, Type.Null()]),
  title: Type.String({ minLength: 1, maxLength: 300 }),
  objective: Type.String({ minLength: 1 }),
  definition_of_done: Type.Union([Type.String(), Type.Null()]),
  state: MissionState,
  state_reason: Type.Union([Type.String(), Type.Null()]),
  priority: Type.Integer(),
  due_at: Type.Union([Timestamp, Type.Null()]),
  closed_at: Type.Union([Timestamp, Type.Null()]),
  created_by: Type.Union([Uuid, Type.Null()]),
  created_at: Timestamp,
  updated_at: Timestamp,
  sensitivity: Sensitivity,
});
export type Mission = Static<typeof Mission>;

export const CreateMissionBody = Type.Object({
  client_command_id: Uuid,
  space_id: Uuid,
  title: Type.String({ minLength: 1, maxLength: 300 }),
  objective: Type.String({ minLength: 1 }),
  definition_of_done: Type.Optional(Type.String()),
  intent_id: Type.Optional(Uuid),
  priority: Type.Optional(Type.Integer()),
  due_at: Type.Optional(Timestamp),
  sensitivity: Type.Optional(Sensitivity),
});
export type CreateMissionBody = Static<typeof CreateMissionBody>;

/**
 * Mission state transitions are commands, not PATCHes — §3.2, and because a transition means
 * something. Closing a mission requires a reason; the state alone does not record why.
 */
export const TransitionMissionBody = Type.Object({
  client_command_id: Uuid,
  to_state: MissionState,
  reason: Type.Optional(Type.String()),
  /** Optimistic concurrency (§10.3). Two agents on one mission is the expected case. */
  expected_version: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type TransitionMissionBody = Static<typeof TransitionMissionBody>;

/** Spec §9.5 — a decision keeps the options that lost, or it teaches nothing later. */
export const RecordDecisionBody = Type.Object({
  client_command_id: Uuid,
  space_id: Uuid,
  mission_id: Type.Optional(Uuid),
  title: Type.String({ minLength: 1, maxLength: 300 }),
  statement: Type.String({ minLength: 1 }),
  rationale: Type.Optional(Type.String()),
  options: Type.Optional(
    Type.Array(
      Type.Object({
        label: Type.String({ minLength: 1 }),
        description: Type.Optional(Type.String()),
        chosen: Type.Optional(Type.Boolean()),
        rejected_because: Type.Optional(Type.String()),
      }),
    ),
  ),
  supersedes_decision_id: Type.Optional(Uuid),
});
export type RecordDecisionBody = Static<typeof RecordDecisionBody>;

export const OpenLoopType = Type.Union([
  Type.Literal('question'),
  Type.Literal('waiting_on'),
  Type.Literal('risk'),
  Type.Literal('follow_up'),
]);

export const CreateOpenLoopBody = Type.Object({
  client_command_id: Uuid,
  space_id: Uuid,
  mission_id: Type.Optional(Uuid),
  question: Type.String({ minLength: 1 }),
  loop_type: Type.Optional(OpenLoopType),
  blocked_on: Type.Optional(Type.String()),
  due_at: Type.Optional(Timestamp),
});
export type CreateOpenLoopBody = Static<typeof CreateOpenLoopBody>;

export const AnswerOpenLoopBody = Type.Object({
  client_command_id: Uuid,
  answer: Type.String({ minLength: 1 }),
});
export type AnswerOpenLoopBody = Static<typeof AnswerOpenLoopBody>;

/** `status` is accepted or replayed; `answer_state` says whether the loop closed or still waits. */
export const AnswerOpenLoopResult = Type.Object({
  open_loop_id: Uuid,
  status: Type.String(),
  answer_state: Type.Union([Type.Literal('answered'), Type.Literal('proposed')]),
});
export type AnswerOpenLoopResult = Static<typeof AnswerOpenLoopResult>;

/**
 * One question in the open-loop list (`GET /v1/open-loops`).
 *
 * `answer` is a person's confirmed answer (only present once the loop is answered). A pending
 * agent suggestion is never in `answer`: it is `proposal`, which is non-null only while the loop
 * is open and always carries `is_proposal: true`, so a client cannot render it as settled (ADR 0023).
 */
export const OpenLoopListItem = Type.Object({
  id: Uuid,
  space_id: Uuid,
  /** The linked mission's id, or null when there is none or the caller cannot read it. */
  mission_id: Type.Union([Uuid, Type.Null()]),
  mission_title: Type.Union([Type.String(), Type.Null()]),
  question: Type.String(),
  loop_type: Type.String(),
  status: Type.String(),
  blocked_on: Type.Union([Type.String(), Type.Null()]),
  due_at: Type.Union([Timestamp, Type.Null()]),
  /** Only a person's confirmed answer (`answered_by` set); otherwise null. */
  answer: Type.Union([Type.String(), Type.Null()]),
  /**
   * Text of a loop an agent closed before person-only answers (migration 0030): answered, but
   * never confirmed by a person. Never render it as settled. Null for every other loop.
   */
  unconfirmed_answer: Type.Union([
    Type.Object({
      is_confirmed: Type.Literal(false),
      answer: Type.String(),
      answered_at: Type.Union([Timestamp, Type.Null()]),
    }),
    Type.Null(),
  ]),
  answered_at: Type.Union([Timestamp, Type.Null()]),
  proposal: Type.Union([
    Type.Object({
      is_proposal: Type.Literal(true),
      answer: Type.String(),
      proposed_at: Timestamp,
      proposed_by_agent_id: Uuid,
    }),
    Type.Null(),
  ]),
  created_at: Timestamp,
  updated_at: Timestamp,
});
export type OpenLoopListItem = Static<typeof OpenLoopListItem>;

export const OpenLoopList = Type.Object({
  items: Type.Array(OpenLoopListItem),
  next_cursor: Type.Union([Type.String(), Type.Null()]),
});
export type OpenLoopList = Static<typeof OpenLoopList>;

export const DismissProposedAnswerBody = Type.Object({ client_command_id: Uuid });
export type DismissProposedAnswerBody = Static<typeof DismissProposedAnswerBody>;

/** Spec §1 — "aprendizaje evaluado por resultados". How it was verified is the point. */
export const RecordOutcomeBody = Type.Object({
  client_command_id: Uuid,
  space_id: Uuid,
  mission_id: Type.Optional(Uuid),
  decision_id: Type.Optional(Uuid),
  statement: Type.String({ minLength: 1 }),
  result: Type.Union([
    Type.Literal('success'),
    Type.Literal('partial'),
    Type.Literal('failure'),
    Type.Literal('inconclusive'),
  ]),
  verified_by: Type.Optional(
    Type.Union([
      Type.Literal('user_assertion'),
      Type.Literal('automated_check'),
      Type.Literal('external_receipt'),
    ]),
  ),
  verification_note: Type.Optional(Type.String()),
});
export type RecordOutcomeBody = Static<typeof RecordOutcomeBody>;

/**
 * The mission timeline (§9.5 F08) — read straight from the journal, which already holds every
 * state change in order. The journal IS the timeline; `events.mission_id` just makes it
 * addressable in one indexed scan.
 */
export const TimelineEntry = Type.Object({
  sequence: Type.Integer(),
  event_type: Type.String(),
  aggregate_type: Type.String(),
  aggregate_id: Uuid,
  actor_id: Type.Union([Uuid, Type.Null()]),
  occurred_at: Timestamp,
  payload: Type.Unknown(),
});
export type TimelineEntry = Static<typeof TimelineEntry>;

/**
 * Everything needed to resume a mission, in one response.
 *
 * §26 measures the system partly by "tiempo de reanudación", so this shape is the product
 * requirement expressed as a contract: current state, what is believed, what is doubted, what
 * is unresolved, and what was decided — without rereading the whole history.
 */
export const MissionSnapshot = Type.Object({
  mission: Mission,
  version: Type.Integer({
    description: 'Aggregate version. Send it as `expected_version` in the next command.',
  }),
  revision: Type.Integer({
    description:
      'Journal position the mission was last touched at; the context-cache key, accepted as ' +
      '`known_revision`. Not an `expected_version`.',
  }),
  open_loops: Type.Array(
    Type.Object({
      id: Uuid,
      question: Type.String(),
      loop_type: OpenLoopType,
      blocked_on: Type.Union([Type.String(), Type.Null()]),
      due_at: Type.Union([Timestamp, Type.Null()]),
      /** An agent's unconfirmed answer; the loop is still open. Never placed in a context pack. */
      proposed_answer: Type.Optional(Type.Union([Type.String(), Type.Null()])),
      proposed_at: Type.Optional(Type.Union([Timestamp, Type.Null()])),
    }),
  ),
  recent_decisions: Type.Array(
    Type.Object({
      id: Uuid,
      title: Type.String(),
      statement: Type.String(),
      decided_at: Timestamp,
    }),
  ),
  verified_claims: Type.Array(
    Type.Object({
      id: Uuid,
      statement: Type.String(),
      confidence: Type.Union([Type.Number(), Type.Null()]),
    }),
  ),
  /** Claims flagged by a retraction upstream. Still believed — but no longer unexamined. */
  claims_needing_review: Type.Array(
    Type.Object({ id: Uuid, statement: Type.String(), reason: Type.String() }),
  ),
  open_contradictions: Type.Array(
    Type.Object({
      id: Uuid,
      claim_a_id: Uuid,
      claim_b_id: Uuid,
      claim_a_statement: Type.String(),
      claim_b_statement: Type.String(),
    }),
  ),
  artifacts: Type.Array(
    Type.Object({
      id: Uuid,
      name: Type.String(),
      artifact_type: Type.String(),
      uri: Type.Union([Type.String(), Type.Null()]),
    }),
  ),
});
export type MissionSnapshot = Static<typeof MissionSnapshot>;
