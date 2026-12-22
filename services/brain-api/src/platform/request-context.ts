import { randomUUID } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Principal } from '../modules/identity/domain/principal.js';

/**
 * Per-request context (spec §24 — observability IDs threaded through every flow).
 *
 * The IDs travel with the request; the content does not. §24 is explicit: "Los IDs se
 * registran; el contenido sensible no." Every log line in this service carries these fields
 * and never a payload.
 */
export interface RequestContext {
  requestId: string;
  traceId: string;
  principal: Principal | null;
  /** Resolved from the X-Robbie-Organization header, then verified against membership. */
  organizationId: string | null;
  /** Explicitly requested scope for this request (§3.6). Never inferred. */
  spaceIds: string[];
  /**
   * True when the caller proved itself with a device key rather than an OIDC session (§7.5).
   *
   * The principal is the same person either way — that is the point of a device session — so
   * this is not an authorization level. It exists for the small number of operations that a
   * device deliberately may not perform on its own behalf, of which enrolling a second device
   * is the load-bearing one: a credential that can mint its own successors survives the
   * revocation of the device that holds it.
   */
  viaDeviceSession: boolean;
  /**
   * The local session that made this request (ADR 0026), or null for any other credential. What
   * signing out revokes, and what a password change leaves alone.
   */
  localSessionId: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    ctx: RequestContext;
  }
}

/**
 * W3C traceparent is `version-traceid-spanid-flags`; we adopt an inbound trace id so a trace
 * started in the desktop app or an agent stays correlated across the hop (§24 context
 * propagation), and mint one otherwise.
 */
function traceIdFrom(header: string | undefined): string {
  if (!header) return randomUUID().replaceAll('-', '');
  const parts = header.split('-');
  const candidate = parts[1];
  return candidate && /^[0-9a-f]{32}$/i.test(candidate)
    ? candidate
    : randomUUID().replaceAll('-', '');
}

export function initRequestContext(request: FastifyRequest, reply: FastifyReply): void {
  const requestId = randomUUID();
  const traceparent = request.headers['traceparent'];
  const traceId = traceIdFrom(Array.isArray(traceparent) ? traceparent[0] : traceparent);

  request.ctx = {
    requestId,
    traceId,
    principal: null,
    organizationId: null,
    spaceIds: [],
    viaDeviceSession: false,
    localSessionId: null,
  };

  // Echoed so a user reporting a problem can quote an ID that appears in the server logs.
  void reply.header('x-request-id', requestId);
}
