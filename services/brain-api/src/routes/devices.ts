import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import type { Pool } from 'pg';
import { withSystemTransaction, withTenantTransaction } from '@robbie-brain/db';
import {
  Challenge,
  ChallengeBody,
  CreateEnrollmentBody,
  DeviceList,
  DeviceSession,
  DeviceTokenBody,
  EnrollDeviceBody,
  Enrollment,
  ProblemDetails,
} from '@robbie-brain/contracts';
import {
  generateEnrollmentCode,
  generateNonce,
  hashEnrollmentCode,
  hashNonce,
  type DeviceSessions,
} from '../modules/identity/application/device-sessions.js';
import {
  InvalidDeviceKey,
  parseDevicePublicKey,
  verifyDeviceSignature,
} from '../modules/identity/infrastructure/device-keys.js';
import { isUser } from '../modules/identity/domain/principal.js';
import type { Broadcaster } from '../modules/journal/infrastructure/broadcaster.js';
import {
  badRequest,
  forbidden,
  notFound,
  rateLimited,
  unauthenticated,
} from '../platform/problem.js';
import { RateLimiter } from '../platform/rate-limit.js';

/**
 * Device credentials (spec §7.5).
 *
 * Split into two registrations on purpose, and the split is the security boundary:
 *
 *   `registerDeviceRoutes`      runs inside the authenticated scope. Creating a pairing code,
 *                               listing devices and revoking one are things a *person* does.
 *
 *   `registerDeviceAuthRoutes`  runs outside it, next to /v1/workers/*. Enrolling and minting
 *                               a token happen before any session exists — that is what they
 *                               are for — and what stands in for a bearer token is a private
 *                               key the server has never seen plus a nonce the server chose.
 *
 * Everything the unauthenticated half touches goes through a SECURITY DEFINER function
 * constrained to one exact id or one exact hash (migration 0020), so none of it enumerates.
 */

const DEVICE_TTL_MINUTES_DEFAULT = 10;
const CHALLENGE_TTL_SECONDS = 120;

interface AuthedDeps {
  pool: Pool;
  /** To close what a revoked device still has open. */
  broadcaster: Broadcaster;
}

interface UnauthedDeps {
  pool: Pool;
  deviceSessions: DeviceSessions;
}

function requireUser(request: FastifyRequest) {
  const principal = request.ctx.principal;
  if (!principal || !isUser(principal)) {
    throw forbidden('This endpoint requires a user session.');
  }
  const organizationId = request.ctx.organizationId;
  if (!organizationId) throw badRequest('No organization resolved for this request.');
  return { user: principal, organizationId };
}

export async function registerDeviceRoutes(app: FastifyInstance, deps: AuthedDeps): Promise<void> {
  const { pool, broadcaster } = deps;

  app.post(
    '/v1/devices/enrollments',
    {
      schema: {
        operationId: 'createDeviceEnrollment',
        description:
          'Mint a single-use pairing code for a new device (spec §7.5). The code is shown ' +
          'once and only its digest is stored.',
        body: CreateEnrollmentBody,
        response: { 201: Enrollment, 403: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { user, organizationId } = requireUser(request);
      const body = request.body as CreateEnrollmentBody;

      /*
       * A device token cannot mint another device's pairing code.
       *
       * Otherwise a single stolen phone enrolls an attacker's own device and survives the
       * phone being revoked — the credential would have become self-renewing, which is the
       * property that makes long-lived tokens dangerous in the first place. Pairing is an act
       * of a person at a keyboard, and asking them to perform it from somewhere they are
       * already signed in is the whole cost.
       */
      if (user.deviceId && request.ctx.viaDeviceSession) {
        throw forbidden(
          'A device session cannot enroll another device. Create the pairing code from a ' +
            'signed-in browser or the CLI.',
        );
      }

      const code = generateEnrollmentCode();
      const minutes = body.expires_in_minutes ?? DEVICE_TTL_MINUTES_DEFAULT;

      const row = await withTenantTransaction(
        pool,
        { userId: user.userId, organizationId, spaceIds: [] },
        async (client) => {
          const { rows } = await client.query<{ id: string; expires_at: Date }>(
            `INSERT INTO device_enrollments (organization_id, user_id, code_hash, label,
                                             expires_at)
             VALUES ($1,$2,$3,$4, now() + make_interval(mins => $5))
             RETURNING id, expires_at`,
            [organizationId, user.userId, hashEnrollmentCode(code), body.label ?? null, minutes],
          );
          return rows[0]!;
        },
      );

      reply.code(201);
      return {
        enrollment_id: row.id,
        code,
        organization_id: organizationId,
        expires_at: row.expires_at.toISOString(),
      };
    },
  );

  app.get(
    '/v1/devices',
    {
      schema: {
        operationId: 'listDevices',
        description: 'Devices enrolled to the authenticated user.',
        response: { 200: DeviceList },
      },
    },
    async (request) => {
      const { user, organizationId } = requireUser(request);

      return withTenantTransaction(
        pool,
        { userId: user.userId, organizationId, spaceIds: [] },
        async (client) => {
          // `devices_own` (migration 0005) is the scope: this returns the caller's devices
          // because RLS cannot return anyone else's, not because the query says user_id.
          const { rows } = await client.query<{
            id: string;
            name: string;
            platform: string;
            key_algorithm: string | null;
            created_at: Date;
            enrolled_at: Date | null;
            last_seen_at: Date | null;
            revoked_at: Date | null;
          }>(
            `SELECT id, name, platform, key_algorithm, created_at, enrolled_at, last_seen_at,
                    revoked_at
               FROM devices
              ORDER BY created_at DESC
              LIMIT 200`,
          );
          return {
            items: rows.map((row) => ({
              ...row,
              created_at: row.created_at.toISOString(),
              enrolled_at: row.enrolled_at?.toISOString() ?? null,
              last_seen_at: row.last_seen_at?.toISOString() ?? null,
              revoked_at: row.revoked_at?.toISOString() ?? null,
              current: row.id === user.deviceId,
            })),
            next_cursor: null,
          };
        },
      );
    },
  );

  app.delete(
    '/v1/devices/:deviceId',
    {
      schema: {
        operationId: 'revokeDevice',
        description:
          'Revoke a device. Its key stops being accepted immediately; any token already ' +
          'issued to it expires within the session lifetime.',
        params: Type.Object({ deviceId: Type.String({ format: 'uuid' }) }),
        response: { 204: Type.Null(), 404: ProblemDetails },
      },
    },
    async (request, reply) => {
      const { user, organizationId } = requireUser(request);
      const { deviceId } = request.params as { deviceId: string };

      const revoked = await withTenantTransaction(
        pool,
        { userId: user.userId, organizationId, spaceIds: [] },
        async (client) => {
          const { rowCount } = await client.query(
            'UPDATE devices SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
            [deviceId],
          );
          return (rowCount ?? 0) > 0;
        },
      );

      // Someone else's device id and one that never existed give the same answer (§8.4).
      if (!revoked) throw notFound();
      await broadcaster.recheck(user.userId);
      reply.code(204);
      return null;
    },
  );
}

export async function registerDeviceAuthRoutes(
  app: FastifyInstance,
  deps: UnauthedDeps,
): Promise<void> {
  const { pool, deviceSessions } = deps;

  /*
   * Deliberately different budgets, and both looser than they first look.
   *
   * What actually stops an attacker enrolling a device is the pairing code: single-use,
   * ten-minute, ninety-odd bits. The limiter is here to bound writes and to keep this endpoint
   * from being a cheap way to make the server do work — not to be the security control. Set
   * too tight, it punishes the ordinary case instead: someone setting up three devices, or
   * fumbling a code twice, behind one NAT address.
   */
  const enrollLimiter = new RateLimiter({ limit: 30, windowSeconds: 900 });
  const tokenLimiter = new RateLimiter({ limit: 60, windowSeconds: 300 });

  const limit = (
    limiter: RateLimiter,
    key: string,
    reply: { header: (k: string, v: string) => unknown },
  ) => {
    const retryAfter = limiter.check(key);
    if (retryAfter !== null) {
      reply.header('retry-after', String(retryAfter));
      throw rateLimited('Too many attempts. Try again shortly.', retryAfter);
    }
  };

  app.post(
    '/v1/devices/enroll',
    {
      schema: {
        operationId: 'enrollDevice',
        description:
          'Redeem a pairing code and register a device public key (spec §7.5). ' +
          'Unauthenticated: the code is the proof, and it is single-use.',
        body: EnrollDeviceBody,
        response: { 201: DeviceSession, 401: ProblemDetails, 429: ProblemDetails },
      },
    },
    async (request, reply) => {
      const body = request.body as EnrollDeviceBody;
      limit(enrollLimiter, request.ip, reply);

      // Parsed before anything is written. A key that cannot be read is a device that can
      // never sign in, and the only moment anyone can fix that is now, during pairing.
      try {
        parseDevicePublicKey(body.public_key, body.key_algorithm);
      } catch (error) {
        if (error instanceof InvalidDeviceKey) throw badRequest(error.message);
        throw error;
      }

      const enrolled = await withSystemTransaction(pool, async (client) => {
        const { rows } = await client.query<{
          device_id: string;
          user_id: string;
          organization_id: string;
        }>('SELECT * FROM enroll_device($1,$2,$3,$4,$5)', [
          hashEnrollmentCode(body.code),
          body.name,
          body.platform,
          body.public_key,
          body.key_algorithm,
        ]);
        return rows[0] ?? null;
      });

      // Expired, already used and never issued are one answer: distinguishing them tells a
      // caller which half of a guess was right.
      if (!enrolled) {
        throw unauthenticated('That pairing code is not valid. Ask for a new one.');
      }

      const token = await deviceSessions.issue({
        deviceId: enrolled.device_id,
        userId: enrolled.user_id,
      });

      reply.code(201);
      return {
        device_id: enrolled.device_id,
        organization_id: enrolled.organization_id,
        access_token: token,
        expires_in: deviceSessions.ttlSeconds,
        token_type: 'Bearer' as const,
      };
    },
  );

  app.post(
    '/v1/devices/challenges',
    {
      schema: {
        operationId: 'createDeviceChallenge',
        description:
          'Ask for a nonce to sign. Single-use and short-lived; see spec §7.5 and ' +
          'migration 0020 for why this is a challenge rather than a self-signed assertion.',
        body: ChallengeBody,
        response: { 201: Challenge, 401: ProblemDetails, 429: ProblemDetails },
      },
    },
    async (request, reply) => {
      const body = request.body as ChallengeBody;
      limit(tokenLimiter, request.ip, reply);

      const { nonce, hash } = generateNonce();
      const issued = await withSystemTransaction(pool, async (client) => {
        const { rows } = await client.query<{ issue_device_challenge: boolean }>(
          'SELECT issue_device_challenge($1,$2,$3)',
          [body.device_id, hash, CHALLENGE_TTL_SECONDS],
        );
        return rows[0]?.issue_device_challenge === true;
      });

      // A revoked device, an unknown id and a device that never enrolled a key get the same
      // 401 — otherwise this endpoint is a device-id oracle.
      if (!issued) throw unauthenticated('This device cannot authenticate.');

      reply.code(201);
      return { nonce, expires_in: CHALLENGE_TTL_SECONDS };
    },
  );

  app.post(
    '/v1/devices/tokens',
    {
      schema: {
        operationId: 'createDeviceToken',
        description: 'Exchange a signed challenge for a short-lived access token (spec §7.5).',
        body: DeviceTokenBody,
        response: { 201: DeviceSession, 401: ProblemDetails, 429: ProblemDetails },
      },
    },
    async (request, reply) => {
      const body = request.body as DeviceTokenBody;
      limit(tokenLimiter, request.ip, reply);

      // The nonce is burnt here, before the signature is checked. One attempt per challenge is
      // the property worth having; the cost of a wrong guess is one more round trip.
      const redeemed = await withSystemTransaction(pool, async (client) => {
        const { rows } = await client.query<{
          user_id: string;
          public_key: string;
          key_algorithm: string;
        }>('SELECT * FROM redeem_device_challenge($1,$2)', [body.device_id, hashNonce(body.nonce)]);
        return rows[0] ?? null;
      });

      if (!redeemed) throw unauthenticated('That challenge is not valid.');

      const ok = verifyDeviceSignature({
        publicKeyBase64: redeemed.public_key,
        algorithm: redeemed.key_algorithm,
        // The bytes signed are the nonce string as sent, in UTF-8 — stated here because a
        // client that signs the base64url-decoded bytes instead produces a signature that is
        // valid and rejected, and nothing in the failure says which of the two happened.
        message: Buffer.from(body.nonce, 'utf8'),
        signatureBase64: body.signature,
      });
      if (!ok) throw unauthenticated('That signature does not match this device’s key.');

      const token = await deviceSessions.issue({
        deviceId: body.device_id,
        userId: redeemed.user_id,
      });

      await withSystemTransaction(pool, async (client) => {
        await client.query('SELECT touch_device_token($1)', [body.device_id]);
      });

      // No organization here on purpose: a device belongs to a person, and a person belongs to
      // several organizations (§7.1). Which one a request is for stays an explicit header.
      reply.code(201);
      return {
        device_id: body.device_id,
        organization_id: await organizationForDevice(pool, body.device_id),
        access_token: token,
        expires_in: deviceSessions.ttlSeconds,
        token_type: 'Bearer' as const,
      };
    },
  );
}

/**
 * The organization this device was paired into — the enrollment's, not a "current" one.
 *
 * Returned as a convenience for a client re-establishing a session: it has to put something in
 * `X-Robbie-Organization` and would otherwise need a second call. A client that already knows
 * which organization it wants ignores this field, and nothing server-side treats it as a
 * default (§7.1).
 */
async function organizationForDevice(pool: Pool, deviceId: string): Promise<string> {
  return withSystemTransaction(pool, async (client) => {
    const { rows } = await client.query<{ organization_id: string | null }>(
      'SELECT organization_id FROM resolve_device_session($1)',
      [deviceId],
    );
    const id = rows[0]?.organization_id;
    if (!id) throw unauthenticated('This device is not paired to an organization.');
    return id;
  });
}
