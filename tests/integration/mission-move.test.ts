import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { migrateDown, migrateUp } from '@robbie-brain/db';
import { hashPayload } from '@robbie-brain/domain';
import { captureIndexHandler } from '../../services/brain-worker/src/handlers/capture-index.js';
import { leaseJobs, runJob, type JobHandler } from '../../services/brain-worker/src/queue.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { createHousehold, type Household, type Person } from '../helpers/household.js';
import { productionApp, sender, type Send } from '../helpers/production-app.js';

/** ADR 0032 — moving a mission to another space, over HTTP. */

/** One invented word in what stays behind, another in what the person wrote on the mission. */
const STAYS = 'xqzanfora';
const GOES = 'qvzbrujula';

const HANDLERS: Record<string, JobHandler> = { 'capture.index': captureIndexHandler };

let db: TestDatabase;
let app: FastifyInstance;
let home: Household;
let ines: Person;
let lucia: Person;
let mariana: Person;
let otherOrg: string;
/** Requests made in the source's organization, and in the target's. */
let here: Send;
let there: Send;
let source: string;
let target: string;

const sql = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.migratorPool.query<T>(text, values)).rows;

async function ok(response: ReturnType<Send>, status = 200) {
  const done = await response;
  expect(done.statusCode, done.body).toBe(status);
  return done.body ? done.json() : undefined;
}

async function brainWorker() {
  for (;;) {
    const jobs = await leaseJobs(db.workerPool, Object.keys(HANDLERS), {
      workerId: 'test',
      batchSize: 20,
    });
    if (jobs.length === 0) return;
    for (const job of jobs) await runJob(db.workerPool, job, HANDLERS[job.jobType]!, () => {});
  }
}

const id = () => randomUUID();
const command = (space: string, extra: object) => ({
  client_command_id: id(),
  space_id: space,
  ...extra,
});

async function space(send: Send, who: Person, name: string) {
  return (await ok(send(who, 'POST', '/v1/spaces', { name, kind: 'project' }), 201)).id as string;
}
const member = (spaceId: string, who: Person, role: string) =>
  sql(
    `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, $3)
     ON CONFLICT (space_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [spaceId, who.userId, role],
  );

async function mission(who: Person, title: string, spaceId = source, send = here) {
  const created = await ok(
    send(who, 'POST', '/v1/missions', command(spaceId, { title, objective: 'Get it done' })),
    201,
  );
  return created.mission_id as string;
}
async function note(who: Person, text: string, spaceId = source) {
  const response = await here(who, 'POST', '/v1/captures', {
    ...command(spaceId, { device_id: '00000000-0000-4000-8000-000000000000' }),
    kind: 'text',
    text,
  });
  expect(response.statusCode, response.body).toBeLessThan(300);
  await brainWorker();
  return response.json().evidence_id as string;
}
const link = (who: Person, missionId: string, evidenceId: string) =>
  here(who, 'POST', `/v1/missions/${missionId}/notes`, {
    client_command_id: id(),
    evidence_id: evidenceId,
  });
async function claim(who: Person, missionId: string, statement: string, noteId: string) {
  const made = await ok(
    here(
      who,
      'POST',
      '/v1/claims/proposals',
      command(source, {
        mission_id: missionId,
        statement,
        claim_type: 'fact',
        support: [{ evidence_id: noteId }],
      }),
    ),
    201,
  );
  await ok(here(who, 'POST', `/v1/claims/${made.claim_id}/accept`, { client_command_id: id() }));
  return made.claim_id as string;
}
const question = (who: Person, missionId: string, text: string, spaceId = source) =>
  here(who, 'POST', '/v1/open-loops', command(spaceId, { mission_id: missionId, question: text }));
const decision = (who: Person, missionId: string, statement: string) =>
  here(
    who,
    'POST',
    '/v1/decisions',
    command(source, { mission_id: missionId, title: statement, statement }),
  );

const versionOf = async (missionId: string) =>
  (
    await sql<{ version: number }>(
      `SELECT version FROM aggregate_versions
        WHERE aggregate_type = 'mission' AND aggregate_id = $1`,
      [missionId],
    )
  )[0]!.version;
const move = async (who: Person, missionId: string, to = target, send = here) =>
  send(who, 'POST', `/v1/missions/${missionId}/move`, {
    to_space_id: to,
    expected_version: await versionOf(missionId),
  });
const preview = (who: Person, missionId: string, to?: string) =>
  here(who, 'GET', `/v1/missions/${missionId}/move${to ? `?to=${to}` : ''}`);
const spaceOf = async (missionId: string) =>
  (await sql<{ space_id: string }>('SELECT space_id FROM missions WHERE id = $1', [missionId]))[0]!
    .space_id;

/** Everything a person can read in a space, through every route that lists or describes. */
async function everything(send: Send, who: Person, spaceId: string, missionId: string) {
  const read = async (url: string) => (await send(who, 'GET', url)).body;
  const post = async (url: string, body: object) => (await send(who, 'POST', url, body)).body;
  return [
    await read(`/v1/missions?space_ids=${spaceId}`),
    await read(`/v1/missions/${missionId}?space_ids=${spaceId}`),
    await read(`/v1/missions/${missionId}/timeline?space_ids=${spaceId}`),
    await read(`/v1/open-loops?space_ids=${spaceId}`),
    await read(`/v1/graph?space_ids=${spaceId}`),
    await read(`/v1/entities?space_ids=${spaceId}`),
    await read(`/v1/claims/review-queue?space_ids=${spaceId}`),
    await read(`/v1/claims/as-of?space_ids=${spaceId}`),
    await read(`/v1/notes?space_ids=${spaceId}`),
    await read(`/v1/mission-suggestions?space_ids=${spaceId}`),
    await read(`/v1/notifications?status=all`),
    await read(`/v1/audit?space_ids=${spaceId}`),
    await post('/v1/search', { query: `${STAYS} ${GOES}`, space_ids: [spaceId] }),
    await post('/v1/context/compile', {
      mission_id: missionId,
      space_ids: [spaceId],
      consumer: { type: 'human' },
    }),
  ].join('\n');
}

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
  ({ ines, lucia, mariana } = home);
  const [org] = await sql<{ id: string }>(
    `INSERT INTO organizations (slug, name, kind) VALUES ('halcyon', 'Halcyon', 'shared')
     RETURNING id`,
  );
  otherOrg = org!.id;
  await sql(
    `INSERT INTO organization_memberships (organization_id, user_id, role)
     VALUES ($1, $2, 'owner'), ($1, $3, 'member')`,
    [otherOrg, lucia.userId, mariana.userId],
  );
  app = (await productionApp(db)).app;
  here = sender(app, home.organizationId);
  there = sender(app, otherOrg);
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

beforeEach(async () => {
  source = await space(here, lucia, 'Porto');
  target = await space(there, lucia, 'Halcyon');
});

describe('who may move a mission', () => {
  it('is its creator who can write, or an owner of its space, into a space they can write', async () => {
    await member(source, mariana, 'editor');
    const missionId = await mission(mariana, 'Paint the hull');

    // Not readable and not visible are one answer.
    await ok(preview(ines, missionId), 404);
    await ok(preview(mariana, missionId, target), 404);
    await ok(move(mariana, missionId), 404);
    await ok(preview(lucia, missionId, randomUUID()), 404);
    await ok(here(null, 'GET', `/v1/missions/${missionId}/move`), 401);

    await member(target, mariana, 'reader');
    await ok(move(mariana, missionId), 403);
    await member(target, mariana, 'editor');
    expect(await ok(preview(mariana, missionId))).toEqual({ can_move: true });

    await member(source, mariana, 'reader');
    expect(await ok(preview(mariana, missionId))).toEqual({ can_move: false });
    await ok(move(mariana, missionId), 403);

    // A writer who did not create it.
    const other = await mission(lucia, 'Varnish');
    await member(source, mariana, 'editor');
    expect(await ok(preview(mariana, other))).toEqual({ can_move: false });
    await ok(move(mariana, other), 403);

    // An owner of the space, who did not create it.
    await ok(move(lucia, missionId));
    expect(await spaceOf(missionId)).toBe(target);
  });

  it('is never an agent, and an administrator only as a member of the space', async () => {
    const missionId = await mission(lucia, 'Paint the keel');
    await ok(preview(ines, missionId), 404);
    const agent = await ok(
      here(lucia, 'POST', '/v1/agents', {
        name: 'Planner',
        spaces: [{ space_id: source, permission: 'write' }],
      }),
      201,
    );
    await ok(
      here({ token: agent.token }, 'POST', `/v1/missions/${missionId}/move`, {
        to_space_id: target,
        expected_version: 1,
      }),
      403,
    );
    await ok(here({ token: agent.token }, 'GET', `/v1/missions/${missionId}/move`), 403);
    expect(await spaceOf(missionId)).toBe(source);
  });

  it('refuses a stale version and the space it is already in', async () => {
    const missionId = await mission(lucia, 'Paint the mast');
    await ok(move(lucia, missionId, source), 409);
    await ok(
      here(lucia, 'POST', `/v1/missions/${missionId}/move`, {
        to_space_id: target,
        expected_version: 7,
      }),
      409,
    );
    expect(await spaceOf(missionId)).toBe(source);
  });
});

describe('what goes and what stays', () => {
  async function scene() {
    await member(source, ines, 'editor');
    await member(target, mariana, 'reader');
    const missionId = await mission(lucia, `Sail ${GOES}`);
    const noteId = await note(lucia, `The ${STAYS} rope is in the Meridian shed.`);
    const dismissed = await note(lucia, `Sail: the ${STAYS} paint.`);
    await ok(link(lucia, missionId, noteId));
    await ok(
      here(lucia, 'POST', `/v1/missions/${missionId}/notes/${dismissed}/dismiss`, {
        client_command_id: id(),
      }),
    );
    const claimId = await claim(lucia, missionId, `The rope ${STAYS} is dry.`, noteId);
    const [entity] = await sql<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
       VALUES ($1, $2, 'project', $3, $3) RETURNING id`,
      [home.organizationId, source, STAYS],
    );
    await ok(
      here(lucia, 'POST', `/v1/missions/${missionId}/entities`, {
        client_command_id: id(),
        entity_ids: [entity!.id],
      }),
    );
    await ok(question(lucia, missionId, `Which ${GOES} harbour?`), 201);
    await ok(decision(lucia, missionId, `Leave by ${GOES} at dawn`), 201);
    await ok(
      here(
        lucia,
        'POST',
        '/v1/outcomes',
        command(source, { mission_id: missionId, statement: `${GOES} done`, result: 'success' }),
      ),
      201,
    );

    const agent = await ok(
      here(lucia, 'POST', '/v1/agents', {
        name: 'Planner',
        spaces: [{ space_id: source, permission: 'write' }],
      }),
      201,
    );
    const robot = { token: agent.token as string };
    // What agents left before they lost these two routes (ADR 0029).
    const [planner] = await sql<{ id: string }>(
      `SELECT id FROM service_principals WHERE name = 'Planner' ORDER BY created_at DESC LIMIT 1`,
    );
    await sql(
      `UPDATE open_loops SET proposed_answer = $2, proposed_by_sp = $3, proposed_at = now()
        WHERE mission_id = $1`,
      [missionId, `The note says ${STAYS}.`, planner!.id],
    );
    await sql(
      `INSERT INTO open_loops (organization_id, space_id, mission_id, question)
       VALUES ($1, $2, $3, $4)`,
      [home.organizationId, source, missionId, `Is the ${STAYS} rope long enough?`],
    );
    await ok(
      here(
        robot,
        'POST',
        '/v1/decisions',
        command(source, {
          mission_id: missionId,
          title: `Use ${STAYS}`,
          statement: `Use ${STAYS}`,
        }),
      ),
      201,
    );
    await ok(
      here(lucia, 'POST', '/v1/context/compile', {
        mission_id: missionId,
        space_ids: [source],
        consumer: { type: 'human' },
      }),
    );
    return { missionId, noteId, claimId, entityId: entity!.id };
  }

  it('is what the preview said', async () => {
    const { missionId, noteId, claimId } = await scene();
    const before = await ok(preview(lucia, missionId, target));
    expect(before).toEqual({
      can_move: true,
      notes_unlinked: 1,
      claims_unlinked: 1,
      entities_unlinked: 1,
      questions: 1,
      decisions: 1,
      artifacts_unlinked: 0,
    });
    const version = await versionOf(missionId);
    expect(await ok(move(lucia, missionId))).toEqual({
      mission_id: missionId,
      space_id: target,
      version: version + 1,
      notes_unlinked: 1,
      claims_unlinked: 1,
    });

    const snapshot = await ok(there(lucia, 'GET', `/v1/missions/${missionId}?space_ids=${target}`));
    expect(snapshot.version).toBe(version + 1);
    expect(snapshot.open_loops).toHaveLength(1);
    expect(snapshot.open_loops[0].proposed_answer).toBeNull();
    expect(snapshot.recent_decisions).toHaveLength(1);
    expect(snapshot.verified_claims).toEqual([]);
    expect(snapshot.linked_notes).toEqual([]);
    expect(snapshot.entities).toEqual([]);

    // The claim and the note keep everything else, where they were.
    expect(
      await sql('SELECT space_id, mission_id, review_state FROM claims WHERE id = $1', [claimId]),
    ).toEqual([{ space_id: source, mission_id: null, review_state: 'accepted' }]);
    await ok(here(lucia, 'GET', `/v1/notes/${noteId}`));

    const feed = async (send: Send, spaceId: string) =>
      (await ok(send(lucia, 'GET', `/v1/changes?space_ids=${spaceId}&limit=500`))).items
        .filter((e: { event_type: string }) => /moved_away|arrived/.test(e.event_type))
        .map((e: { event_type: string; payload: unknown }) => [e.event_type, e.payload]);
    expect(await feed(here, source)).toEqual([['mission.moved_away', { mission_id: missionId }]]);
    expect(await feed(there, target)).toEqual([['mission.arrived', { mission_id: missionId }]]);
  });

  it('leaves behind what came from a note, and no notification of the mission', async () => {
    const { missionId, noteId } = await scene();
    await sql(
      `INSERT INTO artifacts (organization_id, space_id, mission_id, name, artifact_type, uri,
                              evidence_id, produced_by)
       VALUES ($1, $2, $3, $4, 'file', 'file:///' || $4, $5, $6),
              ($1, $2, $3, $7, 'link', 'http://example.test', NULL, $6)`,
      [home.organizationId, source, missionId, STAYS, noteId, lucia.userId, `Chart ${GOES}`],
    );
    await sql(
      `SELECT notify_user($1, $2, $3, 'mission.blocked', 'normal', $4, $4, 'mission', $5::uuid,
                          'mission.blocked:' || $5::text, false, NULL)`,
      [home.organizationId, source, mariana.userId, `Stuck on ${STAYS}`, missionId],
    );
    expect(await ok(preview(lucia, missionId, target))).toMatchObject({ artifacts_unlinked: 1 });
    await ok(move(lucia, missionId));

    expect(
      await sql(
        `SELECT space_id, mission_id, evidence_id, deleted_at FROM artifacts WHERE name = $1`,
        [STAYS],
      ),
    ).toEqual([{ space_id: source, mission_id: null, evidence_id: noteId, deleted_at: null }]);
    expect(await sql('SELECT space_id FROM artifacts WHERE mission_id = $1', [missionId])).toEqual([
      { space_id: target },
    ]);
    expect(await sql('SELECT 1 FROM notifications WHERE subject_id = $1', [missionId])).toEqual([]);
    expect(await everything(there, mariana, target, missionId)).not.toContain(STAYS);
  });

  it('counts the claims a person can see, as they are when it moves', async () => {
    const { missionId, noteId } = await scene();
    const replaced = await claim(lucia, missionId, 'Replaced.', noteId);
    const expired = await claim(lucia, missionId, 'Expired.', noteId);
    const newer = await claim(lucia, missionId, 'Newer.', noteId);
    const early = await claim(lucia, missionId, 'Not yet.', noteId);
    await sql(`UPDATE claims SET valid_from = now() + interval '1 day' WHERE id = $1`, [early]);
    await sql('UPDATE claims SET superseded_by = $2 WHERE id = $1', [replaced, newer]);
    await sql(`UPDATE claims SET valid_to = now() - interval '1 day' WHERE id = $1`, [expired]);
    expect(await ok(preview(lucia, missionId, target))).toMatchObject({
      notes_unlinked: 1,
      claims_unlinked: 2,
    });

    // Linked and claimed after the preview: the answer says what was really unlinked.
    const late = await note(lucia, 'One more.');
    await ok(link(lucia, missionId, late));
    await claim(lucia, missionId, 'Later still.', late);
    expect(await ok(move(lucia, missionId))).toMatchObject({
      notes_unlinked: 2,
      claims_unlinked: 3,
    });
    expect(await sql('SELECT 1 FROM claims WHERE mission_id = $1', [missionId])).toEqual([]);
  });

  it('leaves no word of what stayed with somebody who only sees the target', async () => {
    const { missionId } = await scene();
    await ok(move(lucia, missionId));
    const seen = await everything(there, mariana, target, missionId);
    expect(seen).toContain(GOES);
    expect(seen).not.toContain(STAYS);
    const feed = await ok(there(mariana, 'GET', `/v1/changes?space_ids=${target}&limit=500`));
    expect(JSON.stringify(feed)).not.toContain(STAYS);
  });

  it('leaves nothing of the mission with somebody who only sees the source', async () => {
    const { missionId } = await scene();
    expect(await everything(here, ines, source, missionId)).toContain(GOES);
    await ok(move(lucia, missionId));
    await ok(here(ines, 'GET', `/v1/missions/${missionId}?space_ids=${source}`), 404);
    await ok(here(ines, 'GET', `/v1/missions/${missionId}/timeline?space_ids=${source}`), 404);
    // The audit keeps what happened in the space it happened in.
    const seen = (await everything(here, ines, source, missionId))
      .split('\n')
      .filter((body) => !body.includes('"action":'));
    expect(seen.join('\n')).not.toContain(GOES);
    expect(seen.join('\n')).not.toContain(missionId);
  });

  it('can be moved back, without the links', async () => {
    const { missionId } = await scene();
    await ok(move(lucia, missionId));
    await ok(move(lucia, missionId, source, there));
    const snapshot = await ok(here(lucia, 'GET', `/v1/missions/${missionId}?space_ids=${source}`));
    expect(snapshot.open_loops).toHaveLength(1);
    expect(snapshot.recent_decisions).toHaveLength(1);
    expect(snapshot.linked_notes).toEqual([]);
    await ok(move(lucia, missionId));
    expect(await spaceOf(missionId)).toBe(target);
  });
});

describe('what was on its way when it moved', () => {
  it('is refused when a phone sends it later, and nothing is applied', async () => {
    const missionId = await mission(lucia, 'Scrub the deck');
    const noteId = await note(lucia, 'A brush.');
    const version = await versionOf(missionId);
    await ok(move(lucia, missionId));
    const queued = (command_type: string, payload: object, extra: object = {}) => ({
      client_command_id: id(),
      device_id: '00000000-0000-4000-8000-000000000000',
      issued_at: new Date().toISOString(),
      command_type,
      space_id: source,
      payload_hash: hashPayload(payload),
      payload,
      ...extra,
    });
    const sent = await ok(
      here(lucia, 'POST', '/v1/client-commands/batch', {
        commands: [
          queued(
            'mission.transition',
            { mission_id: missionId, to_state: 'active' },
            { expected_version: version },
          ),
          queued('mission.link_note', { mission_id: missionId, evidence_id: noteId }),
          queued('capture.create', { kind: 'text', text: 'Late.', mission_id: missionId }),
        ],
      }),
    );
    expect(sent.results.map((r: { status: string }) => r.status)).toEqual([
      'rejected',
      'rejected',
      'rejected',
    ]);
    expect(await sql('SELECT state, space_id FROM missions WHERE id = $1', [missionId])).toEqual([
      { state: 'draft', space_id: target },
    ]);
    expect(await sql('SELECT 1 FROM mission_evidence WHERE mission_id = $1', [missionId])).toEqual(
      [],
    );
  });

  it('waits for whoever is writing, and then takes what they wrote into account', async () => {
    const missionId = await mission(lucia, 'Mend the net');
    const holder = await db.migratorPool.connect();
    await holder.query('BEGIN');
    await holder.query(`SELECT pg_advisory_xact_lock_shared(hashtextextended('erase:' || $1, 0))`, [
      target,
    ]);
    let done = false;
    const moving = move(lucia, missionId).then(async (r) => {
      done = true;
      return r;
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(done).toBe(false);
    await holder.query('COMMIT');
    holder.release();
    await ok(moving);
  });

  it('never splits from a note link, a decision or a deletion made at the same time', async () => {
    for (let round = 0; round < 4; round += 1) {
      const missionId = await mission(lucia, `Round ${round}`);
      const linked = await note(lucia, `First ${round}.`);
      const fresh = await note(lucia, `Second ${round}.`);
      await ok(link(lucia, missionId, linked));
      const results = await Promise.all([
        move(lucia, missionId),
        link(lucia, missionId, fresh),
        decision(lucia, missionId, `Agreed ${round}`),
        here(lucia, 'DELETE', `/v1/evidence/${linked}`),
      ]);
      // Deleting a linked note changes the mission: a move that read it before is told to look again.
      expect([200, 409]).toContain(results[0].statusCode);
      if (results[0].statusCode === 409) await ok(move(lucia, missionId));
      expect([200, 404]).toContain(results[1].statusCode);
      expect([201, 404]).toContain(results[2].statusCode);
      expect(results[3].statusCode, results[3].body).toBe(200);
      expect(
        await sql('SELECT 1 FROM mission_evidence WHERE mission_id = $1', [missionId]),
      ).toEqual([]);
      expect(
        await sql('SELECT 1 FROM decisions WHERE mission_id = $1 AND space_id <> $2', [
          missionId,
          target,
        ]),
      ).toEqual([]);
    }
  });

  it('does not deadlock with a move the other way', async () => {
    for (let round = 0; round < 6; round += 1) {
      const out = await mission(lucia, `Out ${round}`);
      const back = await mission(lucia, `Back ${round}`, target, there);
      const [a, b] = await Promise.all([
        move(lucia, out, target),
        move(lucia, back, source, there),
      ]);
      expect([a.statusCode, b.statusCode], `${a.body}\n${b.body}`).toEqual([200, 200]);
    }
  });
});

describe('the migration', () => {
  it('goes down and up again', async () => {
    const functions = async () =>
      (
        await sql(`SELECT 1 FROM pg_proc WHERE proname LIKE 'app%mission_move%'
                     OR proname IN ('app_move_mission', 'app_can_move_mission')`)
      ).length;
    expect(await functions()).toBe(4);
    await migrateDown(db.migratorPool, 1);
    expect(await functions()).toBe(0);
    await migrateUp(db.migratorPool);
    expect(await functions()).toBe(4);
  });
});
