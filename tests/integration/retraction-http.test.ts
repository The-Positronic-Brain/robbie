import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_ISSUER, SEED, withTenantTransaction } from '@robbie-brain/db';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  acceptClaimHandler,
  proposeClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * What the cascade decides is only useful if the HTTP response says it. The route declares a
 * response schema, and Fastify serialises through it — a field the handler returns but the
 * schema omits is silently dropped, which is how `spared_grounded` once vanished.
 */

const SECRET = 'integration-test-secret-at-least-16';
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const human = { type: 'user' as const, id: SEED.alice.userId, deviceId: SEED.alice.deviceId };

let db: TestDatabase;
let app: FastifyInstance;
let token: string;

const run = <P, R>(
  commandType: string,
  payload: P,
  handler: Parameters<typeof executeCommand<P, R>>[2],
) =>
  executeCommand<P, R>(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType,
      organizationId: ORG,
      spaceId: SPACE,
      actor: human,
      payload,
    },
    handler,
  );

async function claim(statement: string, extra: Record<string, unknown> = {}): Promise<string> {
  const proposed = await run('claim.propose', { statement, ...extra }, proposeClaimHandler);
  const claimId = (proposed.result as { claimId: string }).claimId;
  await run('claim.accept', { claimId, userAssertion: true }, acceptClaimHandler);
  return claimId;
}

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
  token = await new DevIssuerProvider({
    issuer: DEV_ISSUER,
    audience: 'robbie-brain-api',
    secret: SECRET,
  }).issue({ subject: 'alice', email: SEED.alice.email, deviceId: SEED.alice.deviceId });
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

describe('POST /v1/claims/:id/retract — the response carries the whole cascade', () => {
  it('lists dependents it flagged and the grounded ones it spared', async () => {
    const premise = await claim('Premise.');
    const doubtful = await claim('Derived, no evidence of its own.', { dependsOn: [premise] });

    const evidenceId = await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
           VALUES ($1,$2,'text','own evidence','available') RETURNING id`,
          [ORG, SPACE],
        );
        return rows[0]!.id;
      },
    );
    const grounded = await claim('Derived, but with its own evidence.', {
      dependsOn: [premise],
      support: [{ evidenceId }],
    });

    const commandId = crypto.randomUUID();
    const retract = () =>
      app.inject({
        method: 'POST',
        url: `/v1/claims/${premise}/retract`,
        headers: {
          authorization: `Bearer ${token}`,
          'x-robbie-organization': ORG,
          'content-type': 'application/json',
        },
        payload: { client_command_id: commandId, reason: 'It was wrong.' },
      });
    const response = await retract();

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.flagged_dependents.map((d: { claim_id: string }) => d.claim_id)).toEqual([
      doubtful,
    ]);
    expect(body.spared_grounded).toEqual([grounded]);
    expect(body.truncated).toBe(false);
  });

  it('replays a command stored before the field existed without failing to serialise', async () => {
    // A phone retrying yesterday's retraction gets the stored result, which predates
    // `spared_grounded`. The response schema requires it, so the route must default it rather
    // than 500 on a command that already succeeded.
    const premise = await claim('Old premise.');
    const commandId = crypto.randomUUID();
    const send = () =>
      app.inject({
        method: 'POST',
        url: `/v1/claims/${premise}/retract`,
        headers: {
          authorization: `Bearer ${token}`,
          'x-robbie-organization': ORG,
          'content-type': 'application/json',
        },
        payload: { client_command_id: commandId, reason: 'Old retraction.' },
      });
    expect((await send()).statusCode).toBe(200);

    await db.migratorPool.query(
      `UPDATE idempotency_keys
       SET result = jsonb_set(result, '{result}', (result->'result') - 'sparedGrounded')
       WHERE result->'result'->>'claimId' = $1`,
      [premise],
    );

    const replayed = await send();
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json().spared_grounded).toEqual([]);
  });
});
