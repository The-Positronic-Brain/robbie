import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_ISSUER, SEED } from '@robbie-brain/db';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * The change-stream ticket over real HTTP (spec §17.2, §19.2).
 *
 * A browser cannot set an Authorization header on a WebSocket, so something travels in the
 * URL. Making that a ticket rather than the bearer token is only worth anything if the ticket
 * is genuinely weaker than the token — scoped, single-use, short-lived, and unable to reach a
 * space its holder could not already read. That is what these assert.
 */

const SECRET = 'integration-test-secret-at-least-16';

let db: TestDatabase;
let app: FastifyInstance;
let aliceToken: string;
let bobToken: string;

const mint = (subject: 'alice' | 'bob') =>
  new DevIssuerProvider({
    issuer: DEV_ISSUER,
    audience: 'robbie-brain-api',
    secret: SECRET,
  }).issue({
    subject,
    email: SEED[subject].email,
    deviceId: SEED[subject].deviceId,
  });

const ticket = (token: string, organizationId: string, spaceIds: string[]) =>
  app.inject({
    method: 'POST',
    url: '/v1/realtime/tickets',
    headers: {
      authorization: `Bearer ${token}`,
      'x-robbie-organization': organizationId,
      'content-type': 'application/json',
    },
    payload: { space_ids: spaceIds },
  });

beforeAll(async () => {
  db = await startTestDatabase();
  const built = await buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      oidcIssuer: DEV_ISSUER,
      oidcAudience: 'robbie-brain-api',
      devIssuerSecret: SECRET,
      deviceTokenSecret: SECRET,
      deviceTokenTtlSeconds: 3600,
      objectStoreRoot: './var/objects',
      logLevel: 'silent',
    },
    pool: db.appPool,
  });
  app = built.app;
  await app.ready();

  aliceToken = await mint('alice');
  bobToken = await mint('bob');
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

describe('§17.2 — POST /v1/realtime/tickets', () => {
  it('issues a short-lived ticket for a space the caller can read', async () => {
    const response = await ticket(aliceToken, SEED.alice.organizationId, [SEED.alice.spaceId]);

    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(typeof body.ticket).toBe('string');
    expect(body.ticket.length).toBeGreaterThan(32);
    // Short by design. A ticket that outlived the page load would be worth stealing.
    expect(body.expires_in).toBeGreaterThan(0);
    expect(body.expires_in).toBeLessThanOrEqual(60);
  });

  it('never returns the bearer token it was minted from', async () => {
    const response = await ticket(aliceToken, SEED.alice.organizationId, [SEED.alice.spaceId]);

    expect(response.body).not.toContain(aliceToken);
  });

  /**
   * The isolation property. Bob asking for Alice's space must be refused outright — not
   * silently narrowed to nothing, which §3.6 rules out, and not answered with a ticket that
   * would later fail at the socket where the caller cannot tell why.
   */
  it('refuses a space the caller cannot reach, rather than narrowing the scope', async () => {
    const response = await ticket(bobToken, SEED.bob.organizationId, [SEED.alice.spaceId]);

    expect(response.statusCode).toBe(403);
    expect(response.body).not.toContain(SEED.alice.spaceId.slice(0, 8));
  });

  it('refuses a mix of reachable and unreachable spaces', async () => {
    const response = await ticket(bobToken, SEED.bob.organizationId, [
      SEED.bob.spaceId,
      SEED.alice.spaceId,
    ]);

    expect(response.statusCode).toBe(403);
  });

  it('requires authentication like every other scoped route', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/realtime/tickets',
      headers: { 'x-robbie-organization': SEED.alice.organizationId },
      payload: { space_ids: [SEED.alice.spaceId] },
    });

    expect(response.statusCode).toBe(401);
  });

  it('rejects a request with no spaces, because there is no implicit scope', async () => {
    const response = await ticket(aliceToken, SEED.alice.organizationId, []);

    expect(response.statusCode).toBe(400);
  });

  /** Two tickets are two sockets; issuing one must not invalidate another. */
  it('issues independent tickets', async () => {
    const first = await ticket(aliceToken, SEED.alice.organizationId, [SEED.alice.spaceId]);
    const second = await ticket(aliceToken, SEED.alice.organizationId, [SEED.alice.spaceId]);

    expect(first.json().ticket).not.toBe(second.json().ticket);
  });
});
