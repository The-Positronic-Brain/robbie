import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { withSystemTransaction } from '@robbie-brain/db';
import { isAgentToken, isSessionToken } from '@robbie-brain/domain';
import type {
  IdentityProvider,
  PrincipalResolver,
} from '../modules/identity/application/identity-provider.js';
import type { DeviceSessions } from '../modules/identity/application/device-sessions.js';
import { AGENT_ROUTES } from './agent-routes.js';
import { badRequest, forbidden, unauthenticated } from './problem.js';

/**
 * Authentication and tenant resolution (spec §10.2 steps 1–2).
 *
 * Order matters and is not negotiable:
 *   1. verify the token signature and expiry  → who
 *   2. resolve to a local user                → which principal
 *   3. resolve the requested organization     → which tenant
 *   4. verify membership in that organization → may they
 *
 * Step 4 is what stops a valid token for user A being used with organization B's id in the
 * header. Without it, every RLS policy would still hold (they key off app.user_id too), but
 * the API would return empty results instead of 403, which reads as a bug rather than a
 * denial and is far harder to detect in an audit.
 */
export function createAuthHook(options: {
  /** Absent when only local accounts and devices sign in (ADR 0026). */
  identityProvider?: IdentityProvider;
  principalResolver: PrincipalResolver;
  pool: Pool;
  /**
   * Device-key sessions (§7.5). Absent when no signing secret is configured, in which case
   * every token takes the OIDC path — a device token then simply fails to verify, which is
   * the correct answer for an installation that has not enabled device credentials.
   */
  deviceSessions?: DeviceSessions;
}) {
  return async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      throw unauthenticated('Expected an `Authorization: Bearer <token>` header.');
    }

    const raw = header.slice('Bearer '.length).trim();

    /*
     * Four credentials reach step 1. A local session's token and an agent's say what they are by
     * their prefix and are not JWTs; which of the other two this is, is decided by the token's own
     * issuer.
     *
     * The unverified issuer is safe to read here because nothing is trusted on the strength of
     * it: it only chooses which verifier gets to reject the token. Both paths end at the same
     * principal — a device session acts for its owner (§7.5) — and the only trace of the
     * difference is `viaDeviceSession` on the request, which a handful of operations consult.
     */
    const viaDevice = options.deviceSessions?.owns(raw) === true;

    let principal;
    if (isSessionToken(raw)) {
      const session = await options.principalResolver.resolveLocalSession(raw);
      if (!session) throw unauthenticated('This session has ended. Sign in again.');
      principal = session.principal;
      request.ctx.localSessionId = session.sessionId;
    } else if (isAgentToken(raw)) {
      principal = await options.principalResolver.resolveAgent(raw);
      if (!principal) throw unauthenticated('This agent token is not valid.');
    } else if (viaDevice) {
      let session;
      try {
        session = await options.deviceSessions!.verify(raw);
      } catch {
        throw unauthenticated('Token is not valid.');
      }
      // Resolved on every request, not cached with the token: this is what makes revoking a
      // device take effect now rather than when its current token happens to expire.
      principal = await options.principalResolver.resolveDevice(session);
      if (!principal) {
        throw unauthenticated('This device is no longer able to authenticate.');
      }
    } else {
      if (!options.identityProvider) throw unauthenticated('Token is not valid.');
      let verified;
      try {
        verified = await options.identityProvider.verify(raw);
      } catch {
        // The specific reason (bad signature, expired, wrong audience) is deliberately not
        // echoed: it tells an attacker which half of a guess was correct.
        throw unauthenticated('Token is not valid.');
      }

      principal = await options.principalResolver.resolve(verified);
      if (!principal) {
        throw unauthenticated('Token is valid but is not linked to a user on this installation.');
      }
    }

    request.ctx.principal = principal;
    request.ctx.viaDeviceSession = viaDevice;

    // Default deny (ADR 0029). The handlers were written when only people reached them.
    if (
      principal.kind !== 'user' &&
      !AGENT_ROUTES.has(`${request.method} ${request.routeOptions.url}`)
    ) {
      throw forbidden('An agent cannot do this. It needs a person.');
    }

    // Organization selection is explicit. A user in several organizations (§7.1 — everyone is,
    // since everyone has a personal one) has no "current" organization server-side, because a
    // server-chosen default is how work lands in the wrong tenant.
    const orgHeader = request.headers['x-robbie-organization'];
    const organizationId = Array.isArray(orgHeader) ? orgHeader[0] : orgHeader;
    if (!organizationId) {
      throw badRequest('An `X-Robbie-Organization` header is required on every scoped request.');
    }

    if (principal.kind !== 'user') {
      request.ctx.organizationId = principal.organizationId;
      if (principal.organizationId !== organizationId) {
        throw forbidden('This service principal does not belong to the requested organization.');
      }
      return;
    }

    const member = await withSystemTransaction(options.pool, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        'SELECT id FROM list_user_organizations($1) WHERE id = $2',
        [principal.userId, organizationId],
      );
      return rows[0] ?? null;
    });

    if (!member) {
      throw forbidden('You are not a member of the requested organization.');
    }
    request.ctx.organizationId = organizationId;
  };
}
