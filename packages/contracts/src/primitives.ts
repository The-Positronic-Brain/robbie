import { Type, type Static } from '@sinclair/typebox';

// Imported for its side effect, and imported HERE specifically: every format-bearing type in
// this package is defined below, so registering formats alongside them makes it impossible to
// obtain a `Uuid` or `Timestamp` whose format is unregistered. Putting this only in index.ts
// left a gap — a module importing `./primitives.js` directly got schemas that reject valid
// input, which is exactly how the compute worker's correct results came to be rejected.
import './formats.js';

/**
 * Contract rules from spec §20.3:
 *   - UUIDv7 for sortable IDs
 *   - ISO-8601 UTC timestamps
 *   - Problem Details for errors
 *   - idempotency key on commands
 *   - ETag / If-Match on versioned state
 *   - cursor pagination
 */

export const Uuid = Type.String({
  format: 'uuid',
  description: 'UUIDv7 — time-ordered, so IDs sort by creation.',
});
export type Uuid = Static<typeof Uuid>;

export const Timestamp = Type.String({
  format: 'date-time',
  description: 'ISO-8601 instant in UTC.',
});
export type Timestamp = Static<typeof Timestamp>;

export const Sha256 = Type.String({
  pattern: '^[a-f0-9]{64}$',
  description: 'Lowercase hex SHA-256 digest.',
});
export type Sha256 = Static<typeof Sha256>;

/** Spec §9.7 — sensitivity drives model routing (§15.2) and egress policy (§11.4). */
export const Sensitivity = Type.Union(
  [
    Type.Literal('public'),
    Type.Literal('internal'),
    Type.Literal('confidential'),
    Type.Literal('secret'),
  ],
  { description: 'Ceiling that a compute target must satisfy before it may see this object.' },
);
export type Sensitivity = Static<typeof Sensitivity>;

/** Spec §11.2 step 10 — policy decides auto-accept, tentative, or human review. */
export const ReviewState = Type.Union([
  Type.Literal('proposed'),
  Type.Literal('tentative'),
  Type.Literal('accepted'),
  Type.Literal('rejected'),
  Type.Literal('retracted'),
  Type.Literal('superseded'),
]);
export type ReviewState = Static<typeof ReviewState>;

/**
 * Spec §9.7 — provenance: what kind of thing produced this row. For evidence (ADR 0024):
 *
 *   user, device  written or spoken by the person, through a session or a paired device
 *   import        files the person brought in (a notes folder, `brain import markdown`): kept by
 *                 them, not necessarily written by them
 *   model         captured by an agent (the MCP `brain_capture` tool)
 *   connector     pulled from another system (Fase 6)
 *   system        written by the Brain Server itself
 *
 * Every search hit carries it, and search can be restricted to some of them.
 */
export const SourceType = Type.Union([
  Type.Literal('user'),
  Type.Literal('device'),
  Type.Literal('connector'),
  Type.Literal('model'),
  Type.Literal('system'),
  Type.Literal('import'),
]);
export type SourceType = Static<typeof SourceType>;

/**
 * Spec §9.7 — the common envelope carried by every cognitive object.
 *
 * `organization_id` and `space_id` are non-null on every row without exception: §3.5 requires
 * each record to belong to exactly one space, and RLS policies (§8.3) are written against
 * these two columns. A nullable tenancy column is a hole in the isolation model.
 */
export const CommonEnvelope = Type.Object({
  id: Uuid,
  organization_id: Uuid,
  space_id: Uuid,
  created_by: Type.Union([Uuid, Type.Null()]),
  created_at: Timestamp,
  updated_at: Timestamp,
  /** Valid time — when the fact holds in the world. */
  valid_from: Type.Union([Timestamp, Type.Null()]),
  valid_to: Type.Union([Timestamp, Type.Null()]),
  /** Transaction time — when the system learned it. Distinct from valid_from by design. */
  recorded_at: Timestamp,
  source_type: SourceType,
  source_id: Type.Union([Uuid, Type.Null()]),
  confidence: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
  review_state: ReviewState,
  sensitivity: Sensitivity,
  retention_policy_id: Type.Union([Uuid, Type.Null()]),
  schema_version: Type.Integer({ minimum: 1 }),
  content_hash: Type.Union([Sha256, Type.Null()]),
  deleted_at: Type.Union([Timestamp, Type.Null()]),
});
export type CommonEnvelope = Static<typeof CommonEnvelope>;

/** Spec §20.3 — opaque, server-ordered, scoped cursor. Clients must not parse it. */
export const Cursor = Type.String({
  description: 'Opaque pagination cursor. Server-ordered and scoped; never parsed by clients.',
});

export const PageQuery = Type.Object({
  cursor: Type.Optional(Cursor),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, default: 50 })),
});
export type PageQuery = Static<typeof PageQuery>;

export const Page = <T extends ReturnType<typeof Type.Object>>(item: T) =>
  Type.Object({
    items: Type.Array(item),
    next_cursor: Type.Union([Cursor, Type.Null()]),
  });
