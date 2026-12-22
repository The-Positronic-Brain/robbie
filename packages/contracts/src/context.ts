import { Type, type Static } from '@sinclair/typebox';
import { Sensitivity, SourceType, Timestamp, Uuid } from './primitives.js';

/**
 * The Context Compiler's contract (spec §13).
 *
 * This is the piece that makes the whole system worth building. Everything before it —
 * evidence, claims, missions, retrieval — produces state. The compiler turns that state into
 * something a *specific* consumer can act on within a *specific* budget, and records exactly
 * what it handed over.
 *
 * The shape below is §13.2's ContextIR, unchanged. It is deliberately not "a prompt": it is a
 * typed intermediate representation that can be rendered as JSON for an API, Markdown for an
 * AGENTS.md file, or MCP resources — §13.4. Formats are projections; this is the source.
 */

// ---------------------------------------------------------------------------
// Request (§13.1)
// ---------------------------------------------------------------------------

export const ConsumerProfile = Type.Object({
  /** `codex`, `claude`, `gemini`, `opencode`, `human`, … — routes formatting, not authority. */
  type: Type.String({ minLength: 1 }),
  model: Type.Optional(Type.String()),
  capabilities: Type.Optional(Type.Array(Type.String())),
});
export type ConsumerProfile = Static<typeof ConsumerProfile>;

export const ContextBudgets = Type.Object({
  /**
   * The hard ceiling. §13.3 requires per-section budgeting, so exceeding this is not an
   * option — sections are dropped, and which ones is recorded (§25 budgets a model-free pack
   * at p95 < 2 s).
   */
  max_tokens: Type.Optional(Type.Integer({ minimum: 500, maximum: 500_000, default: 12_000 })),
  max_latency_ms: Type.Optional(Type.Integer({ minimum: 100, maximum: 60_000 })),
});
export type ContextBudgets = Static<typeof ContextBudgets>;

export const ContextRequest = Type.Object({
  mission_id: Type.Optional(Uuid),
  /** §3.6 — explicit, required, never inferred. */
  space_ids: Type.Array(Uuid, { minItems: 1 }),
  consumer: ConsumerProfile,
  task: Type.Optional(Type.String({ maxLength: 4000 })),
  /**
   * The revision this consumer already has. Supplying it asks for a delta (§13.3) — the
   * mechanism that lets an agent resume without re-reading everything, which is the point of
   * the whole design (§26: "handoff de una misión entre dos agentes").
   */
  known_revision: Type.Optional(Type.Integer({ minimum: 0 })),
  budgets: Type.Optional(ContextBudgets),
  /** Ceiling on what may be included. A pack never exceeds what the consumer may see (§15.2). */
  allowed_sensitivity: Type.Optional(Type.Array(Sensitivity)),
  /** Empty means every section. Naming sections narrows the pack. */
  requested_sections: Type.Optional(Type.Array(Type.String())),
  format: Type.Optional(
    Type.Union([
      Type.Literal('json'),
      Type.Literal('markdown'),
      Type.Literal('mcp'),
      Type.Literal('view_model'),
      Type.Literal('mobile'),
    ]),
  ),
});
export type ContextRequest = Static<typeof ContextRequest>;

// ---------------------------------------------------------------------------
// ContextIR (§13.2)
// ---------------------------------------------------------------------------

/** Every item carries its provenance. A statement an agent cannot trace is not evidence. */
export const ContextItemRef = Type.Object({
  object_type: Type.String(),
  object_id: Uuid,
  /** Citations back to evidence, where the object has any. */
  citations: Type.Optional(
    Type.Array(Type.Object({ evidence_id: Uuid, segment_id: Type.Optional(Uuid) })),
  ),
});
export type ContextItemRef = Static<typeof ContextItemRef>;

export const ContextClaim = Type.Object({
  id: Uuid,
  statement: Type.String(),
  claim_type: Type.String(),
  confidence: Type.Union([Type.Number(), Type.Null()]),
  /**
   * Present when a premise this claim rests on was retracted or corrected and nobody has
   * re-examined it (ADR 0012). Surfaced rather than filtered: the claim is still the best
   * current answer, and hiding the doubt would be worse than showing it.
   */
  needs_review_reason: Type.Union([Type.String(), Type.Null()]),
  citations: Type.Array(
    Type.Object({
      evidence_id: Uuid,
      segment_id: Type.Union([Uuid, Type.Null()]),
      /**
       * Where the cited evidence came from (ADR 0024). A claim resting only on text an agent
       * captured is the shape a poisoning chain leaves, and the next agent should see it.
       * Optional only because packs cached before it existed do not carry it.
       */
      source_type: Type.Optional(SourceType),
    }),
  ),
});
export type ContextClaim = Static<typeof ContextClaim>;

/** A claim that reached the pack through a note linked to the mission (ADR 0027). */
export const LinkedNoteContextClaim = Type.Composite([
  ContextClaim,
  Type.Object({ from_linked_notes: Type.Array(Uuid, { minItems: 1 }) }),
]);
export type LinkedNoteContextClaim = Static<typeof LinkedNoteContextClaim>;

/**
 * A constraint or procedure that is still accepted but carries a review flag (ADR 0012): a
 * premise beneath it was corrected or retracted and nobody has re-examined it. Kept apart from
 * the settled `constraints` / `relevant_procedures` so that a consumer which ignores this field
 * does not read a doubtful instruction as a settled one (ADR 0014 addendum, 2026-12-21).
 */
export const ContextInDoubtItem = Type.Object({
  id: Uuid,
  statement: Type.String(),
  needs_review_reason: Type.String(),
});
export type ContextInDoubtItem = Static<typeof ContextInDoubtItem>;

export const ContextContradiction = Type.Object({
  id: Uuid,
  claim_a: Type.Object({ id: Uuid, statement: Type.String() }),
  claim_b: Type.Object({ id: Uuid, statement: Type.String() }),
  note: Type.Union([Type.String(), Type.Null()]),
});
export type ContextContradiction = Static<typeof ContextContradiction>;

/**
 * The ContextIR (§13.2), section for section.
 *
 * Section order is not cosmetic. It is the priority order the budget allocator drops from:
 * the objective and the definition of done survive every truncation, artifacts and procedures
 * are cut first. An agent that loses its objective is useless; one that loses a list of past
 * artifacts is merely less informed.
 */
export const ContextIR = Type.Object({
  objective: Type.Union([Type.String(), Type.Null()]),
  definition_of_done: Type.Union([Type.String(), Type.Null()]),
  /** Settled constraints only. Flagged ones are in `constraints_in_doubt`. */
  constraints: Type.Array(Type.String()),
  /** Accepted constraints with a review flag — recheck before following. Optional: older packs lack it. */
  constraints_in_doubt: Type.Optional(Type.Array(ContextInDoubtItem)),
  current_state: Type.Object({
    mission_id: Type.Union([Uuid, Type.Null()]),
    title: Type.Union([Type.String(), Type.Null()]),
    state: Type.Union([Type.String(), Type.Null()]),
    updated_at: Type.Union([Timestamp, Type.Null()]),
  }),
  verified_claims: Type.Array(ContextClaim),
  /** Proposed or tentative — present, but never presented as settled (§3.4). */
  uncertain_claims: Type.Array(ContextClaim),
  contradictions: Type.Array(ContextContradiction),
  /**
   * Accepted claims that belong to no part of the mission itself but to notes a person linked to
   * it (ADR 0027), each with the notes it comes from. The mission's own claims are never repeated
   * here. It is filled with what the budget has left after everything else, so linking notes
   * cannot push anything out of a pack; when some did not fit, `truncated_sections` names it.
   * A flagged claim carries `needs_review_reason`, like any other. Optional: older packs lack it.
   */
  linked_note_claims: Type.Optional(Type.Array(LinkedNoteContextClaim)),
  decisions: Type.Array(
    Type.Object({
      id: Uuid,
      title: Type.String(),
      statement: Type.String(),
      rationale: Type.Union([Type.String(), Type.Null()]),
      decided_at: Timestamp,
      rejected_options: Type.Array(
        Type.Object({
          label: Type.String(),
          rejected_because: Type.Union([Type.String(), Type.Null()]),
        }),
      ),
    }),
  ),
  open_loops: Type.Array(
    Type.Object({
      id: Uuid,
      question: Type.String(),
      loop_type: Type.String(),
      blocked_on: Type.Union([Type.String(), Type.Null()]),
    }),
  ),
  /** Settled procedures only. Flagged ones are in `procedures_in_doubt`. */
  relevant_procedures: Type.Array(Type.Object({ id: Uuid, statement: Type.String() })),
  /** Accepted procedures with a review flag — recheck before following. Optional: older packs lack it. */
  procedures_in_doubt: Type.Optional(Type.Array(ContextInDoubtItem)),
  artifacts: Type.Array(
    Type.Object({
      id: Uuid,
      name: Type.String(),
      artifact_type: Type.String(),
      uri: Type.Union([Type.String(), Type.Null()]),
    }),
  ),
  /**
   * What this consumer may do, and what it may not (§13.2, §16.3).
   *
   * `forbidden_actions` is stated explicitly rather than left as "anything not listed". An
   * agent reasons about what it was told; an absent capability is invisible, a stated
   * prohibition is not.
   */
  allowed_actions: Type.Array(Type.String()),
  forbidden_actions: Type.Array(Type.String()),
  questions: Type.Array(Type.String()),
  /** Every object that went into this pack, for provenance (§13.3). */
  source_manifest: Type.Array(ContextItemRef),
  revision: Type.Integer(),
});
export type ContextIR = Static<typeof ContextIR>;

// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------

export const ContextPack = Type.Object({
  compilation_id: Uuid,
  mission_id: Type.Union([Uuid, Type.Null()]),
  revision: Type.Integer(),
  /** Stable across compilations that drew on identical state (§13.3). */
  manifest_hash: Type.String(),
  format: Type.String(),
  /** Present for `json`, `mcp` and `view_model`. */
  context: Type.Optional(ContextIR),
  /** Present for `markdown` and `mobile` — the rendered projection (§13.4). */
  rendered: Type.Optional(Type.String()),
  /** Measured on what is actually returned — the rendered text for `markdown` and `mobile`. */
  token_estimate: Type.Integer(),
  /** Sections dropped to fit the budget. Empty when everything fitted. */
  truncated_sections: Type.Array(Type.String()),
  /**
   * How many contested (review-flagged) items each dropped section held, for sections that held
   * any. Absent or empty means no contested item was omitted; it lets a consumer tell "nothing
   * is in doubt" from "the doubtful items were cut for budget".
   */
  omitted_contested: Type.Optional(Type.Record(Type.String(), Type.Integer())),
  /**
   * True when the pack exceeds `max_tokens` even after every droppable section was dropped,
   * because required sections (objective, definition of done, current state) are never dropped.
   * The consumer asked for a ceiling and did not get one; this says so rather than leaving it
   * to be noticed by comparing `token_estimate` to the request.
   */
  over_budget: Type.Boolean(),
  /**
   * True when the consumer supplied a `known_revision` and `changed_sections` was computed
   * against it. **The full pack is still returned** — this is a change report, not a changed-only
   * payload. A report with no changes is the cheap answer to "anything new?" (§13.3). A true
   * changed-only payload is not built; the December review found the old wording promised it.
   */
  is_delta: Type.Boolean(),
  base_revision: Type.Union([Type.Integer(), Type.Null()]),
  /** Sections that changed since `base_revision`. Only meaningful on a delta. */
  changed_sections: Type.Optional(Type.Array(Type.String())),
  compile_ms: Type.Integer(),
  cache_hit: Type.Boolean(),
});
export type ContextPack = Static<typeof ContextPack>;

/** The canonical section list, in priority order. Index 0 survives every truncation. */
export const CONTEXT_SECTIONS = [
  'objective',
  'definition_of_done',
  'current_state',
  'constraints',
  'open_loops',
  'contradictions',
  'verified_claims',
  'decisions',
  'uncertain_claims',
  'questions',
  'artifacts',
  'relevant_procedures',
  'linked_note_claims',
] as const;
export type ContextSection = (typeof CONTEXT_SECTIONS)[number];
