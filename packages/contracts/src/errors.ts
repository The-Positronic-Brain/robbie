import { Type, type Static } from '@sinclair/typebox';
import { Uuid } from './primitives.js';

/**
 * RFC 9457 Problem Details (spec §20.3).
 *
 * Error bodies are a tenancy leak surface (§8.4: "errores y métricas no revelan existencia de
 * objetos ajenos"). `detail` must never confirm that an object exists in a space the caller
 * cannot read — a forbidden read and a nonexistent ID return the same shape.
 */
export const ProblemDetails = Type.Object({
  type: Type.String({ format: 'uri-reference', default: 'about:blank' }),
  title: Type.String(),
  status: Type.Integer({ minimum: 100, maximum: 599 }),
  detail: Type.Optional(Type.String()),
  instance: Type.Optional(Type.String({ format: 'uri-reference' })),
  /** Echoed for support correlation; safe because it identifies the request, not the data. */
  request_id: Type.Optional(Uuid),
  /**
   * How long to wait, on a 429. In the body as well as the `Retry-After` header because a
   * mobile client deciding when to try again should not have to read headers to find out —
   * and because the outbox that schedules the retry only ever sees the parsed problem.
   */
  retry_after_seconds: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type ProblemDetails = Static<typeof ProblemDetails>;

export const PROBLEM_BASE = 'https://docs.thepositronicbrain.org/problems';

export const ProblemType = {
  VALIDATION: `${PROBLEM_BASE}/validation-failed`,
  UNAUTHENTICATED: `${PROBLEM_BASE}/unauthenticated`,
  FORBIDDEN: `${PROBLEM_BASE}/forbidden`,
  NOT_FOUND: `${PROBLEM_BASE}/not-found`,
  CONFLICT: `${PROBLEM_BASE}/conflict`,
  VERSION_CONFLICT: `${PROBLEM_BASE}/version-conflict`,
  IDEMPOTENCY_MISMATCH: `${PROBLEM_BASE}/idempotency-key-reused`,
  SCOPE_REQUIRED: `${PROBLEM_BASE}/explicit-scope-required`,
  RATE_LIMITED: `${PROBLEM_BASE}/rate-limited`,
} as const;

/**
 * Spec §10.3 — a rejected write returns the current state alongside the patch that failed, so
 * the client can offer retry / discard / rebuild rather than guessing.
 */
export const VersionConflict = Type.Composite([
  ProblemDetails,
  Type.Object({
    expected_version: Type.Integer(),
    actual_version: Type.Integer(),
    current_state: Type.Unknown(),
    rejected_patch: Type.Unknown(),
  }),
]);
export type VersionConflict = Static<typeof VersionConflict>;
