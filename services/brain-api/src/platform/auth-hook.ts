import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { withSystemTransaction } from '@robbie/db';
import type {
  IdentityProvider,
  PrincipalResolver,
} from '../modules/identity/application/identity-provider.js';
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
  identityProvider: IdentityProvider;
  principalResolver: PrincipalResolver;
  pool: Pool;
}) {
  return async function authenticate(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    const header = request.headers.authorization;
    if (!header?.startsWith('Bearer ')) {
      throw unauthenticated('Expected an `Authorization: Bearer <token>` header.');
    }

    let verified;
    try {
      verified = await options.identityProvider.verify(header.slice('Bearer '.length).trim());
    } catch {
      // The specific reason (bad signature, expired, wrong audience) is deliberately not
      // echoed: it tells an attacker which half of a guess was correct.
      throw unauthenticated('Token is not valid.');
    }

    const principal = await options.principalResolver.resolve(verified);
    if (!principal) {
      throw unauthenticated('Token is valid but is not linked to a user on this installation.');
    }
    request.ctx.principal = principal;

    // Organization selection is explicit. A user in several organizations (§7.1 — everyone is,
    // since everyone has a personal one) has no "current" organization server-side, because a
    // server-chosen default is how work lands in the wrong tenant.
    const raw = request.headers['x-robbie-organization'];
    const organizationId = Array.isArray(raw) ? raw[0] : raw;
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
