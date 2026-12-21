import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEV_ISSUER, SEED, withTenantTransaction } from '@robbie-brain/db';
import { hashPayload } from '@robbie-brain/domain';
import { buildApp } from '../../services/brain-api/src/app.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * `POST /v1/client-commands/batch` — the offline half of §17.3.
 *
 * The endpoint carries no new authority: every command runs through the same handler and the
 * same twelve steps (§10.2) as its single-command route. So this file does not re-test what
 * those commands do. It tests the properties that only exist because they arrived together
 * after a week in someone's pocket:
 *
 *   - order is preserved, because queued commands depend on each other;
 *   - one refusal does not hold the rest hostage;
 *   - a replay is a replay, not a second capture;
 *   - a payload that changed in transit is caught rather than applied;
 *   - and nothing reachable from here was not deliberately put there.
 */

const SECRET = 'integration-test-secret-at-least-16';
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;

let db: TestDatabase;
let app: FastifyInstance;
let storeRoot: string;
let aliceToken: string;
let bobToken: string;

const asUser = (token: string, organizationId = ORG) => ({
  authorization: `Bearer ${token}`,
  'x-robbie-organization': organizationId,
  'content-type': 'application/json',
});

/** A well-formed envelope (§10.4), with the digest computed the way the server computes it. */
function envelope(commandType: string, payload: unknown, overrides: Record<string, unknown> = {}) {
  return {
    client_command_id: crypto.randomUUID(),
    device_id: SEED.alice.deviceId,
    issued_at: new Date().toISOString(),
    space_id: SPACE,
    command_type: commandType,
    payload_hash: hashPayload(payload),
    payload,
    ...overrides,
  };
}

const submit = (commands: unknown[], token = aliceToken, organizationId = ORG) =>
  app.inject({
    method: 'POST',
    url: '/v1/client-commands/batch',
    headers: asUser(token, organizationId),
    payload: { commands },
  });

beforeAll(async () => {
  db = await startTestDatabase();
  storeRoot = await mkdtemp(join(tmpdir(), 'robbie-objects-'));

  const built = await buildApp({
    config: {
      host: '127.0.0.1',
      port: 0,
      oidcIssuer: DEV_ISSUER,
      oidcAudience: 'robbie-brain-api',
      devIssuerSecret: SECRET,
      deviceTokenSecret: SECRET,
      deviceTokenTtlSeconds: 3600,
      objectStoreRoot: storeRoot,
      logLevel: 'silent',
    },
    pool: db.appPool,
  });
  app = built.app;
  await app.ready();

  const issuer = new DevIssuerProvider({
    issuer: DEV_ISSUER,
    audience: 'robbie-brain-api',
    secret: SECRET,
  });
  aliceToken = await issuer.issue({
    subject: 'alice',
    email: SEED.alice.email,
    deviceId: SEED.alice.deviceId,
  });
  bobToken = await issuer.issue({
    subject: 'bob',
    email: SEED.bob.email,
    deviceId: SEED.bob.deviceId,
  });
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
  if (storeRoot) await rm(storeRoot, { recursive: true, force: true });
});

describe('§17.3 — draining an outbox', () => {
  it('applies a queue of captures and reports each one', async () => {
    const response = await submit([
      envelope('capture.create', { kind: 'text', text: 'said on the train', title: 'one' }),
      envelope('capture.create', { kind: 'text', text: 'said in the tunnel', title: 'two' }),
    ]);

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.accepted).toBe(2);
    expect(body.rejected).toBe(0);
    expect(body.results).toHaveLength(2);
    for (const result of body.results) {
      expect(result.status).toBe('accepted');
      expect(result.command_id).not.toBeNull();
      expect(result.result.evidence_id ?? result.result.evidenceId).toBeTruthy();
    }
  });

  it('applies commands in the order they were queued', async () => {
    /**
     * The reason this is sequential rather than concurrent. A claim proposed and then accepted
     * is two commands, and the second one is meaningless first — a client that recorded them in
     * that order recorded an intention, not a set.
     */
    const propose = envelope('claim.propose', {
      statement: 'The pilot ships in March.',
      claim_type: 'fact',
    });
    const first = await submit([propose]);
    const claimId = first.json().results[0].result.claimId;

    const response = await submit([
      envelope('claim.accept', { claim_id: claimId, user_assertion: true }),
      envelope('claim.retract', { claim_id: claimId, reason: 'The date moved.' }),
    ]);

    const body = response.json();
    expect(body.results.map((r: { status: string }) => r.status)).toEqual(['accepted', 'accepted']);

    const state = await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      async (client) => {
        const { rows } = await client.query<{ review_state: string }>(
          'SELECT review_state FROM claims WHERE id = $1',
          [claimId],
        );
        return rows[0];
      },
    );
    // Accepted then retracted, not the other way around.
    expect(state?.review_state).toBe('retracted');
  });

  it('a refusal in the middle does not stop the rest', async () => {
    const response = await submit([
      envelope('capture.create', { kind: 'text', text: 'before the bad one' }),
      // A claim id that was never issued. Under RLS this is indistinguishable from one in
      // another tenant, which is the point (§8.4).
      envelope('claim.accept', { claim_id: crypto.randomUUID() }),
      envelope('capture.create', { kind: 'text', text: 'after the bad one' }),
    ]);

    const body = response.json();
    // 200: the batch was understood and answered. A 4xx would tell the client to send the
    // whole queue again, including the command it has just been told to give up on.
    expect(response.statusCode).toBe(200);
    expect(body.accepted).toBe(2);
    expect(body.rejected).toBe(1);
    expect(body.results.map((r: { status: string }) => r.status)).toEqual([
      'accepted',
      'rejected',
      'accepted',
    ]);
    expect(body.results[1].problem.status).toBe(404);
    // The client needs this to decide between "try later" and "stop trying".
    expect(body.results[1].retryable).toBe(false);
  });

  it('a replayed command returns the first result rather than capturing twice', async () => {
    const queued = envelope('capture.create', { kind: 'text', text: 'sent twice, meant once' });

    const first = await submit([queued]);
    const second = await submit([queued]);

    expect(first.json().results[0].status).toBe('accepted');
    // §10.4 — the property a phone flushing its outbox after a lost response depends on.
    expect(second.json().results[0].status).toBe('replayed');
    expect(second.json().replayed).toBe(1);

    const evidenceId = first.json().results[0].result.evidenceId;
    expect(second.json().results[0].result.evidenceId).toBe(evidenceId);
  });

  it('refuses a payload whose digest does not match', async () => {
    const queued = envelope('capture.create', { kind: 'text', text: 'as recorded' });
    queued.payload = { kind: 'text', text: 'as altered' };

    const body = (await submit([queued])).json();
    expect(body.results[0].status).toBe('rejected');
    expect(body.results[0].problem.detail).toMatch(/payload_hash/);
    // Not worth retrying: the queue row itself is wrong, and sending it again sends the same
    // wrong row.
    expect(body.results[0].retryable).toBe(false);
  });

  it('is insensitive to the key order a client happened to serialize with', async () => {
    // The digest is over canonical JSON, so a client whose map iterates differently from run to
    // run is still sending the same command (§10.4).
    const payload = { text: 'order should not matter', kind: 'text' as const, title: 'x' };
    const queued = envelope('capture.create', payload);
    queued.payload = { title: 'x', kind: 'text', text: 'order should not matter' };

    const body = (await submit([queued])).json();
    expect(body.results[0].status).toBe('accepted');
  });

  it('refuses a command type that was not deliberately made queueable', async () => {
    // `decision.record` has a handler and a route. It is not on the allowlist, and this endpoint
    // is not a way to reach every handler in the process.
    const body = (
      await submit([envelope('decision.record', { title: 'x', statement: 'y' })])
    ).json();
    expect(body.results[0].status).toBe('rejected');
    expect(body.results[0].problem.detail).toMatch(/cannot be queued/);
    expect(body.results[0].retryable).toBe(false);
  });

  it('refuses a payload that does not match its command type', async () => {
    const body = (await submit([envelope('claim.propose', { statement: '' })])).json();
    expect(body.results[0].status).toBe('rejected');
    expect(body.results[0].problem.status).toBe(400);
  });

  it('refuses the whole batch when one id is used twice in it', async () => {
    const id = crypto.randomUUID();
    const response = await submit([
      envelope('capture.create', { kind: 'text', text: 'a' }, { client_command_id: id }),
      envelope('capture.create', { kind: 'text', text: 'b' }, { client_command_id: id }),
    ]);
    // The second would come back as a replay of the first, which looks like success and is
    // not — the client would drop a command that was never applied.
    expect(response.statusCode).toBe(400);
    expect(response.json().detail).toMatch(/twice/);
  });

  it('cannot write into another tenant by naming its space', async () => {
    const queued = envelope(
      'capture.create',
      { kind: 'text', text: 'bob writing into alice' },
      { space_id: SPACE },
    );
    const response = await submit([queued], bobToken, SEED.bob.organizationId);

    // A 404, and the same 404 a space that never existed would produce (§8.4). Not a 403,
    // which would confirm that Alice's space is there to be refused — and not a 500, which is
    // what leaving this to RLS produces: a policy violation reaches the route as a raw
    // database error it can only report as "try again later".
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.results[0].status).toBe('rejected');
    expect(body.results[0].problem.status).toBe(404);
    expect(body.results[0].retryable).toBe(false);

    const leaked = await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      async (client) => {
        const { rows } = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM evidence
            WHERE title IS NULL AND created_by = $1`,
          [SEED.bob.userId],
        );
        return rows[0]!.count;
      },
    );
    expect(leaked).toBe('0');
  });

  it('refuses an agent, whatever it is carrying', async () => {
    // §3.4 — an agent proposes synchronously, as itself. An outbox belongs to a device somebody
    // carries, and a service principal does not go through tunnels.
    const response = await app.inject({
      method: 'POST',
      url: '/v1/client-commands/batch',
      headers: { 'content-type': 'application/json' },
      payload: { commands: [envelope('capture.create', { kind: 'text', text: 'x' })] },
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(401);
  });

  it('drains a transcript correction queued while offline', async () => {
    /**
     * The asymmetry this endpoint exists to remove. Recording a voice note offline always
     * worked — it carries a file, and files had a resumable protocol. Correcting the transcript
     * of one did not, and it is the same person on the same train.
     */
    const evidenceId = await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      async (client) => {
        const evidence = await client.query<{ id: string }>(
          `INSERT INTO evidence (organization_id, space_id, kind, ingest_state, created_by,
                                 source_type, source_id, sensitivity, media_type)
           VALUES ($1,$2,'audio','segmented',$3,'user',$3,'internal','audio/ogg')
           RETURNING id`,
          [ORG, SPACE, SEED.alice.userId],
        );
        const id = evidence.rows[0]!.id;
        const document = await client.query<{ id: string }>(
          `INSERT INTO documents (evidence_id, organization_id, space_id, parser,
                                  parser_version, language)
           VALUES ($1,$2,$3,'transcript','test','en') RETURNING id`,
          [id, ORG, SPACE],
        );
        await client.query(
          `INSERT INTO document_segments (organization_id, space_id, evidence_id, document_id,
                                          ordinal, content, start_offset, end_offset, start_ms,
                                          end_ms)
           VALUES ($1,$2,$3,$4,0,'rob easy will need the column',0,29,0,2000)`,
          [ORG, SPACE, id, document.rows[0]!.id],
        );
        return id;
      },
    );

    const segmentId = await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      async (client) => {
        const { rows } = await client.query<{ id: string }>(
          'SELECT id FROM document_segments WHERE evidence_id = $1',
          [evidenceId],
        );
        return rows[0]!.id;
      },
    );

    const body = (
      await submit([
        envelope('transcript.correct', {
          evidence_id: evidenceId,
          segments: [{ id: segmentId, content: 'Robbie will need the column' }],
        }),
      ])
    ).json();

    expect(body.results[0].status).toBe('accepted');
    expect(body.results[0].result.corrected).toBe(1);

    const line = await withTenantTransaction(
      db.appPool,
      { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] },
      async (client) => {
        const { rows } = await client.query<{ content: string; original_content: string }>(
          'SELECT content, original_content FROM document_segments WHERE id = $1',
          [segmentId],
        );
        return rows[0]!;
      },
    );
    expect(line.content).toBe('Robbie will need the column');
    // Queued or not, a correction keeps what the model produced (§3.9).
    expect(line.original_content).toBe('rob easy will need the column');
  });
});
