import type { Pool } from 'pg';
import { withSystemTransaction } from '@robbie-brain/db';
import { hashSessionToken } from '@robbie-brain/domain';
import type { PrincipalResolver, VerifiedToken } from '../application/identity-provider.js';
import type { Principal } from '../domain/principal.js';

/**
 * Maps a verified token to a local user via `resolve_auth_identity` (migration 0006).
 *
 * That function is SECURITY DEFINER and takes (issuer, subject) as arguments, so it answers
 * only "who is this exact token holder" and cannot be turned into a user directory. See the
 * header of 0006 for why the bootstrap path needs it at all.
 */
export class SqlPrincipalResolver implements PrincipalResolver {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async resolve(token: VerifiedToken): Promise<Principal | null> {
    return withSystemTransaction(this.#pool, async (client) => {
      const { rows } = await client.query<{ user_id: string }>(
        'SELECT user_id FROM resolve_auth_identity($1, $2)',
        [token.issuer, token.subject],
      );
      const row = rows[0];
      if (!row) return null;

      // A token may name a device; we confirm the device belongs to this user before
      // trusting it, so a stolen token cannot claim another user's device identity (§19.1).
      //
      // Via the bootstrap resolver, not a direct SELECT: at this point no app.user_id is set,
      // so the devices_own policy would filter every row away and every session would look
      // deviceless.
      let deviceId: string | null = null;
      if (token.deviceId) {
        const device = await client.query<{ id: string }>(
          'SELECT id FROM resolve_user_device($1, $2)',
          [row.user_id, token.deviceId],
        );
        deviceId = device.rows[0]?.id ?? null;
      }

      return {
        kind: 'user',
        userId: row.user_id,
        deviceId,
        issuer: token.issuer,
        subject: token.subject,
      };
    });
  }

  /**
   * Resolve a device session via `resolve_device_session` (migration 0020).
   *
   * The user id in the token is checked against the device's owner rather than trusted. They
   * can only disagree if a token was minted for one device and presented with another's claim,
   * which a valid signature makes impossible — but "impossible given the signature" is the
   * kind of reasoning that stops being true when a second token issuer is added, and the check
   * is one comparison.
   */
  async resolveDevice(session: { userId: string; deviceId: string }): Promise<Principal | null> {
    return withSystemTransaction(this.#pool, async (client) => {
      const { rows } = await client.query<{
        user_id: string;
        issuer: string;
        subject: string;
      }>('SELECT user_id, issuer, subject FROM resolve_device_session($1)', [session.deviceId]);

      const row = rows[0];
      if (!row || row.user_id !== session.userId) return null;

      return {
        kind: 'user',
        userId: row.user_id,
        deviceId: session.deviceId,
        issuer: row.issuer,
        subject: row.subject,
      };
    });
  }

  /** Resolve a local session via `resolve_local_session` (migration 0032). */
  async resolveLocalSession(
    token: string,
  ): Promise<{ principal: Principal; sessionId: string } | null> {
    return withSystemTransaction(this.#pool, async (client) => {
      const { rows } = await client.query<{
        user_id: string;
        session_id: string;
        issuer: string;
        subject: string;
      }>('SELECT * FROM resolve_local_session($1)', [hashSessionToken(token)]);
      const row = rows[0];
      if (!row) return null;
      return {
        sessionId: row.session_id,
        principal: {
          kind: 'user',
          userId: row.user_id,
          deviceId: null,
          issuer: row.issuer,
          subject: row.subject,
        },
      };
    });
  }

  /** Resolve an agent's token via `resolve_agent_token` (migration 0035). */
  async resolveAgent(token: string): Promise<Principal | null> {
    return withSystemTransaction(this.#pool, async (client) => {
      const { rows } = await client.query<{ agent_id: string; organization_id: string }>(
        'SELECT * FROM resolve_agent_token($1)',
        [hashSessionToken(token)],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        kind: 'service_principal',
        servicePrincipalId: row.agent_id,
        organizationId: row.organization_id,
        capabilities: [],
      };
    });
  }
}
