import { Type, type Static } from '@sinclair/typebox';
import { Sensitivity, SourceType, Timestamp, Uuid } from './primitives.js';

/**
 * Spec §3.6 — "Toda consulta requiere scopes explícitos. No existe 'buscar en todo' implícito."
 *
 * `space_ids` has minItems 1 and no default. A caller who omits it gets a 400, not a silently
 * narrowed search over whatever the server guessed. This is the cheapest possible place to
 * enforce the rule, and the schema makes it impossible to forget at a call site.
 */
export const SearchRequest = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 4000 }),
  space_ids: Type.Array(Uuid, {
    minItems: 1,
    description: 'Explicit scope. Required — there is no implicit search-everything (spec §3.6).',
  }),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, default: 20 })),
  /** Spec §12.1 step 3 — temporal validity filter. */
  as_of: Type.Optional(Timestamp),
  max_sensitivity: Type.Optional(Sensitivity),
  /**
   * Which arms to run (spec §12.1). `hybrid` is the default and the one meant for real use;
   * `lexical` and `vector` exist so the evaluation suite can measure each arm against the
   * others through the same code path production uses — a benchmark that bypasses the API
   * measures something nobody runs (§12.4).
   */
  /**
   * Also return evidence one hop away through the claim graph (§12.1 step 6): documents that
   * support a claim the hits support, or one that depends on or is depended on by it. Off by
   * default — it answers a different question than "what matches", and costs a second query.
   */
  expand: Type.Optional(Type.Boolean({ default: false })),
  /**
   * Only evidence from these sources (ADR 0024). Omitted: every source. `["user","device"]`
   * keeps to what the person wrote or said themselves, which is the defence against a
   * passage planted through an import or an agent: it cannot be served if it cannot be found.
   */
  source_types: Type.Optional(Type.Array(SourceType, { minItems: 1, uniqueItems: true })),
  strategy: Type.Optional(
    Type.Union([Type.Literal('lexical'), Type.Literal('vector'), Type.Literal('hybrid')], {
      default: 'hybrid',
    }),
  ),
});
export type SearchRequest = Static<typeof SearchRequest>;

/**
 * Spec §12.1 step 12 and §13.3 — results carry citations back to the segment they came from.
 * A result the user cannot trace to evidence is not a result; it is a claim without support.
 */
export const Citation = Type.Object({
  segment_id: Uuid,
  evidence_id: Uuid,
  /** Character offsets within the segment, for exact quoting (spec §11.3). */
  start_offset: Type.Integer({ minimum: 0 }),
  end_offset: Type.Integer({ minimum: 0 }),
  snippet: Type.String(),
});
export type Citation = Static<typeof Citation>;

export const SearchHit = Type.Object({
  evidence_id: Uuid,
  space_id: Uuid,
  title: Type.Union([Type.String(), Type.Null()]),
  /**
   * True when `title` is one the system derived because the note has none of its own. A person's
   * title always wins; a client may show a derived one differently (for example in italics).
   */
  title_is_auto: Type.Optional(Type.Boolean()),
  score: Type.Number(),
  /** Which retrieval arms produced this hit — for debugging RRF (spec §12.1 step 9). */
  matched_by: Type.Array(Type.Union([Type.Literal('lexical'), Type.Literal('vector')])),
  citations: Type.Array(Citation),
  created_at: Timestamp,
  /** Where the evidence came from (ADR 0024), so a reader can weigh it before trusting it. */
  source_type: SourceType,
});
export type SearchHit = Static<typeof SearchHit>;

export const RelatedEvidence = Type.Object({
  evidence_id: Uuid,
  space_id: Uuid,
  title: Type.Union([Type.String(), Type.Null()]),
  /**
   * True when `title` is one the system derived because the note has none of its own. A person's
   * title always wins; a client may show a derived one differently (for example in italics).
   */
  title_is_auto: Type.Optional(Type.Boolean()),
  source_type: SourceType,
  /** The hit this was reached from. */
  from_evidence_id: Uuid,
  /** The claim that connects them — a relation a person cannot inspect is not shown. */
  via: Type.Object({
    claim_id: Uuid,
    statement: Type.String(),
    relation: Type.Union([
      Type.Literal('shares_claim'),
      Type.Literal('dependency'),
      Type.Literal('dependent'),
    ]),
  }),
});
export type RelatedEvidence = Static<typeof RelatedEvidence>;

export const SearchResponse = Type.Object({
  hits: Type.Array(SearchHit),
  /** Present when `expand` was requested: evidence one claim-hop from the hits. */
  related: Type.Optional(Type.Array(RelatedEvidence)),
  /** Echoed so a benchmark run records which arms actually produced its numbers. */
  strategy: Type.Optional(Type.String()),
  /** Echoed so a caller can prove which scopes were actually searched. */
  searched_space_ids: Type.Array(Uuid),
  total_candidates: Type.Integer(),
  took_ms: Type.Integer(),
  /**
   * Present when the search did not get everything it asked for — the vector arm was skipped,
   * documents are embedded with another model, or segments are still waiting to be embedded.
   * Absent means nothing was degraded, which is different from "found little".
   */
  degraded: Type.Optional(Type.Array(Type.String())),
});
export type SearchResponse = Static<typeof SearchResponse>;
