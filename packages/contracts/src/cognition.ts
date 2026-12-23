import { Type, type Static } from '@sinclair/typebox';
import { AgentAuthor } from './agents.js';
import { ReviewState, Sensitivity, Timestamp, Uuid } from './primitives.js';

/**
 * Claims and truth maintenance (spec §9.4, §11.3, Epic E).
 *
 * The vocabulary distinction that matters: an OBSERVATION records what a source said; a CLAIM
 * is something the system holds to be true. Observations cannot be wrong — they only report
 * that something was stated. Claims carry truth value, and truth value can be withdrawn.
 */

export const ClaimType = Type.Union([
  Type.Literal('fact'),
  Type.Literal('preference'),
  Type.Literal('constraint'),
  Type.Literal('assumption'),
  Type.Literal('definition'),
  Type.Literal('procedure'),
]);
export type ClaimType = Static<typeof ClaimType>;

/** Another claim, named with its words so a client can show it without a second request. */
export const ClaimReference = Type.Object({ claim_id: Uuid, statement: Type.String() });
export type ClaimReference = Static<typeof ClaimReference>;

/**
 * What a corrected source means for a claim (ADR 0028). Optional: a server from before it sends
 * none of these.
 */
const CorrectedSource = {
  /** What a command on this claim names as `expected_version`. */
  version: Type.Optional(Type.Integer({ minimum: 0 })),
  /**
   * The note was corrected after this claim was made from it, and neither a new reading nor a
   * person has settled the claim since.
   */
  source_corrected: Type.Optional(Type.Boolean()),
  source_corrected_at: Type.Optional(Type.Union([Timestamp, Type.Null()])),
  /**
   * Accepting this claim is a 409 without `expected_version`. True while `source_corrected` is,
   * and after: a new reading lifts the warning, not this.
   */
  version_required: Type.Optional(Type.Boolean()),
  /** Earlier claims this one took the place of. */
  replaces: Type.Optional(Type.Array(ClaimReference)),
  /**
   * The accepted claim this proposal is a new wording of. Accepting the proposal takes that
   * claim's place only when the command names it (`replaces_claim_id`).
   */
  correction_of: Type.Optional(Type.Union([ClaimReference, Type.Null()])),
};

/** The agent that proposed the claim and for whom (ADR 0029). Null when it was not an agent. */
const ProposedByAgent = { agent: Type.Optional(Type.Union([AgentAuthor, Type.Null()])) };

export const Claim = Type.Object({
  id: Uuid,
  organization_id: Uuid,
  space_id: Uuid,
  mission_id: Type.Union([Uuid, Type.Null()]),
  statement: Type.String(),
  claim_type: ClaimType,
  review_state: ReviewState,
  confidence: Type.Union([Type.Number(), Type.Null()]),
  sensitivity: Sensitivity,
  superseded_by: Type.Union([Uuid, Type.Null()]),
  retracted_at: Type.Union([Timestamp, Type.Null()]),
  retraction_reason: Type.Union([Type.String(), Type.Null()]),
  needs_review_reason: Type.Union([Type.String(), Type.Null()]),
  needs_review_since: Type.Union([Timestamp, Type.Null()]),
  source_type: Type.String(),
  model_id: Type.Union([Type.String(), Type.Null()]),
  created_at: Timestamp,
  updated_at: Timestamp,
  ...CorrectedSource,
  ...ProposedByAgent,
});
export type Claim = Static<typeof Claim>;

/** One entry of `GET /v1/claims/review-queue`. */
export const ReviewQueueItem = Type.Object(
  {
    id: Uuid,
    space_id: Uuid,
    mission_id: Type.Union([Uuid, Type.Null()]),
    statement: Type.String(),
    claim_type: ClaimType,
    review_state: ReviewState,
    confidence: Type.Union([Type.Number(), Type.Null()]),
    source_type: Type.String(),
    model_id: Type.Union([Type.String(), Type.Null()]),
    needs_review_reason: Type.Union([Type.String(), Type.Null()]),
    needs_review_since: Type.Union([Timestamp, Type.Null()]),
    created_at: Timestamp,
    /** A decimal string, as it has always been sent. */
    support_count: Type.String(),
    evidence_id: Type.Optional(
      Type.Union([Uuid, Type.Null()], {
        description:
          'The note its first supporting citation is in; null when the caller sees none.',
      }),
    ),
    ...CorrectedSource,
    ...ProposedByAgent,
  },
  // A field this schema does not list yet is sent, not silently dropped by the serializer.
  { additionalProperties: true },
);
export type ReviewQueueItem = Static<typeof ReviewQueueItem>;

/** Notes corrected without their claims following, to be read again (ADR 0028). */
export const RereadCorrectedBody = Type.Object({ client_command_id: Uuid, space_id: Uuid });
export type RereadCorrectedBody = Static<typeof RereadCorrectedBody>;

export const RereadCorrectedResult = Type.Object({
  notes: Type.Integer({ description: 'Notes queued to be read again.' }),
  marked: Type.Integer({ description: 'Proposals now marked as made from corrected words.' }),
  doubted: Type.Integer({ description: 'Accepted claims whose quoted passage is gone.' }),
  more: Type.Boolean({
    description: 'Notes nobody asked for in the last ten minutes remain; call again.',
  }),
});
export type RereadCorrectedResult = Static<typeof RereadCorrectedResult>;

/**
 * A proposal, never an acceptance (spec §3.4). This is the only way a model puts a claim into
 * the system, and what it produces lands in `proposed` regardless of how confident it was.
 */
export const ProposeClaimBody = Type.Object({
  client_command_id: Uuid,
  space_id: Uuid,
  mission_id: Type.Optional(Uuid),
  statement: Type.String({ minLength: 1 }),
  claim_type: Type.Optional(ClaimType),
  confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  sensitivity: Type.Optional(Sensitivity),
  /** Provenance of the model run, required when a model proposed this (§11.3). */
  model_id: Type.Optional(Type.String()),
  prompt_version: Type.Optional(Type.String()),
  job_id: Type.Optional(Uuid),
  /** Evidence backing the claim. Without it, §11.3 blocks acceptance later. */
  support: Type.Optional(
    Type.Array(
      Type.Object({
        evidence_id: Type.Optional(Uuid),
        segment_id: Type.Optional(Uuid),
        excerpt: Type.Optional(Type.String()),
        support_type: Type.Optional(
          Type.Union([Type.Literal('supports'), Type.Literal('refutes')]),
        ),
      }),
    ),
  ),
  /** Claims this one rests on. These edges are what a later retraction walks. */
  depends_on: Type.Optional(Type.Array(Uuid)),
});
export type ProposeClaimBody = Static<typeof ProposeClaimBody>;

export const AcceptClaimBody = Type.Object({
  client_command_id: Uuid,
  /**
   * The caller taking personal responsibility for a claim with no evidence (§11.3). Honoured
   * only for a human actor — a model setting this would be exactly the bypass the rule exists
   * to prevent, and the handler ignores it for non-user principals.
   */
  user_assertion: Type.Optional(Type.Boolean()),
  note: Type.Optional(Type.String()),
  /**
   * The `version` of the claim the person saw. Required (409 without it) once the claim's note
   * has been corrected (`version_required`), whatever a later reading says: a tap aimed at the claim before that does not count (ADR 0028).
   */
  expected_version: Type.Optional(Type.Integer({ minimum: 0 })),
  /**
   * For a proposal with `correction_of`: that claim's id, to put this one in its place. Without
   * it both stand, and the older one is put in doubt.
   */
  replaces_claim_id: Type.Optional(Uuid),
});
export type AcceptClaimBody = Static<typeof AcceptClaimBody>;

/**
 * Correction: supersede a claim with a new statement.
 *
 * The original is kept and marked superseded rather than edited — §1 requires history to
 * survive correction, and an edited row silently rewrites what the system believed when past
 * decisions were made.
 */
export const CorrectClaimBody = Type.Object({
  client_command_id: Uuid,
  statement: Type.String({ minLength: 1 }),
  reason: Type.String({ minLength: 1 }),
  confidence: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  support: Type.Optional(
    Type.Array(
      Type.Object({
        evidence_id: Type.Optional(Uuid),
        segment_id: Type.Optional(Uuid),
        excerpt: Type.Optional(Type.String()),
      }),
    ),
  ),
});
export type CorrectClaimBody = Static<typeof CorrectClaimBody>;

export const RetractClaimBody = Type.Object({
  client_command_id: Uuid,
  /** Required by a CHECK constraint: a retraction with no reason is unauditable. */
  reason: Type.String({ minLength: 1 }),
});
export type RetractClaimBody = Static<typeof RetractClaimBody>;

/**
 * What a retraction or correction did.
 *
 * `flagged_dependents` is the Fase 2 gate made observable: dependents are MARKED for review,
 * never auto-retracted. A retraction propagates doubt, not falsehood — see ADR 0012.
 */
export const RetractionResult = Type.Object({
  claim_id: Uuid,
  /** Present for a correction: the replacement claim. */
  superseded_by: Type.Union([Uuid, Type.Null()]),
  flagged_dependents: Type.Array(
    Type.Object({
      claim_id: Uuid,
      statement: Type.String(),
      depth: Type.Integer({ description: '1 is a direct dependent, 2 depends on one, …' }),
    }),
  ),
  /** True when traversal hit its depth limit with dependents still unvisited (§12.3). */
  truncated: Type.Boolean(),
  /**
   * Dependents the cascade reached and deliberately did not flag, because each has evidence of
   * its own (ADR 0012 addendum). Listed so "not flagged" is never confused with "not reached".
   */
  spared_grounded: Type.Array(Uuid),
  /**
   * Dependents a person has accepted, left as they are because it was an agent that withdrew or
   * reworded its own proposal (ADR 0029). Empty when a person did.
   */
  spared_settled: Type.Optional(Type.Array(Uuid)),
});
export type RetractionResult = Static<typeof RetractionResult>;

/** Recorded, not auto-resolved: choosing which claim survives is a human judgement (§3.4). */
export const FlagContradictionBody = Type.Object({
  client_command_id: Uuid,
  claim_a_id: Uuid,
  claim_b_id: Uuid,
  note: Type.Optional(Type.String()),
});
export type FlagContradictionBody = Static<typeof FlagContradictionBody>;

export const ResolveContradictionBody = Type.Object({
  client_command_id: Uuid,
  resolution: Type.String({ minLength: 1 }),
  /** Which claim survives. Omit to dismiss the contradiction without retracting either. */
  resolved_claim_id: Type.Optional(Uuid),
});
export type ResolveContradictionBody = Static<typeof ResolveContradictionBody>;

/** Provenance for one claim (§20.2 `/v1/objects/{id}/provenance`). */
export const ClaimProvenance = Type.Object({
  claim: Claim,
  support: Type.Array(
    Type.Object({
      evidence_id: Type.Union([Uuid, Type.Null()]),
      segment_id: Type.Union([Uuid, Type.Null()]),
      support_type: Type.String(),
      excerpt: Type.Union([Type.String(), Type.Null()]),
      /** This citation points at words corrected since the claim was made. */
      source_corrected: Type.Optional(Type.Boolean()),
    }),
  ),
  depends_on: Type.Array(Type.Object({ claim_id: Uuid, statement: Type.String() })),
  dependents: Type.Array(Type.Object({ claim_id: Uuid, statement: Type.String() })),
  contradictions: Type.Array(
    Type.Object({ id: Uuid, other_claim_id: Uuid, status: Type.String() }),
  ),
  history: Type.Array(
    Type.Object({ sequence: Type.Integer(), event_type: Type.String(), occurred_at: Timestamp }),
  ),
});
export type ClaimProvenance = Static<typeof ClaimProvenance>;
