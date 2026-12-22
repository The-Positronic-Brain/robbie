import { ProblemType, type ProblemDetails } from '@robbie-brain/contracts';

/**
 * RFC 9457 error responses (spec §20.3).
 *
 * Spec §8.4 requires that "errores y métricas no revelan existencia de objetos ajenos". The
 * practical consequence is `notFound()`: a request for an object in another tenant's space and
 * a request for a UUID that was never issued must be indistinguishable. So there is no
 * `forbidden()` helper for object access — only for operations the caller may know exist.
 */
export class ProblemError extends Error {
  readonly problem: ProblemDetails;

  constructor(problem: ProblemDetails) {
    super(problem.title);
    this.name = 'ProblemError';
    this.problem = problem;
  }
}

export const badRequest = (detail: string, type: string = ProblemType.VALIDATION) =>
  new ProblemError({ type, title: 'Bad Request', status: 400, detail });

export const unauthenticated = (detail = 'Authentication required') =>
  new ProblemError({
    type: ProblemType.UNAUTHENTICATED,
    title: 'Unauthenticated',
    status: 401,
    detail,
  });

/** For operations, not objects. Denying access to a *known* capability is safe to state. */
export const forbidden = (detail: string) =>
  new ProblemError({ type: ProblemType.FORBIDDEN, title: 'Forbidden', status: 403, detail });

/**
 * The response for "does not exist" AND for "exists but you may not see it". Callers must not
 * be able to tell the two apart — that distinction is exactly the enumeration oracle §8.4
 * forbids. The detail string is deliberately generic for the same reason.
 */
export const notFound = () =>
  new ProblemError({
    type: ProblemType.NOT_FOUND,
    title: 'Not Found',
    status: 404,
    detail: 'No such resource in the requested scope.',
  });

/**
 * The resource exists and the caller may see it, but its state forbids the operation — an
 * upload session that already completed or expired. Distinct from `notFound()` on purpose:
 * there is no enumeration risk once the caller has been shown the object.
 */
export const conflict = (detail: string) =>
  new ProblemError({ type: ProblemType.CONFLICT, title: 'Conflict', status: 409, detail });

/**
 * ADR 0028 — the claim's source was corrected after the claim was made, and the caller did not
 * say which version of the claim it saw. A version conflict, so a client that already handles
 * one (§10.3: read again, then retry) does the right thing.
 */
export const sourceCorrected = (detail: string) =>
  new ProblemError({
    type: ProblemType.VERSION_CONFLICT,
    title: 'Version Conflict',
    status: 409,
    detail,
  });

/** Spec §3.6 — an unscoped query is refused, never silently narrowed. */
export const scopeRequired = (detail: string) =>
  new ProblemError({
    type: ProblemType.SCOPE_REQUIRED,
    title: 'Explicit Scope Required',
    status: 400,
    detail,
  });

export const idempotencyMismatch = () =>
  new ProblemError({
    type: ProblemType.IDEMPOTENCY_MISMATCH,
    title: 'Idempotency Key Reused',
    status: 409,
    detail:
      'This client_command_id was already used for something else: another payload, another kind ' +
      'of command, or by somebody else. Generate a new id for a new command. To replay a result, ' +
      'send the original command again as the same caller.',
  });

/**
 * Spec §19.2 — rate limiting on the unauthenticated surface.
 *
 * Carries `retry_after_seconds` in the body as well as the header: a mobile client that has to
 * decide how long to sleep should not have to parse response headers to find out.
 */
/** Nothing wrong with the request; the server is at the limit of something it bounds. */
export const busy = (detail: string, retryAfterSeconds: number) =>
  new ProblemError({
    type: 'about:blank',
    title: 'Service Unavailable',
    status: 503,
    detail,
    retry_after_seconds: retryAfterSeconds,
  });

export const rateLimited = (detail: string, retryAfterSeconds: number) =>
  new ProblemError({
    type: ProblemType.RATE_LIMITED,
    title: 'Too Many Requests',
    status: 429,
    detail,
    retry_after_seconds: retryAfterSeconds,
  });
