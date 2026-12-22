import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { ContextPack, MissionSnapshot, NoteMissions } from '@robbie-brain/contracts';
import { hashPayload } from '@robbie-brain/domain';
import { compileContext } from '../../services/brain-api/src/modules/context/application/compiler.js';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  linkNoteHandler,
  setMissionEntitiesHandler,
} from '../../services/brain-api/src/modules/missions/application/note-handlers.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { createHousehold, type Household, type Person } from '../helpers/household.js';
import { productionApp, sender, type Send } from '../helpers/production-app.js';
import { addSpace } from '../helpers/spaces.js';

/**
 * Notes that belong to missions (ADR 0027), over HTTP and through the offline batch, by two people
 * of one organization who share a space and each have one of their own.
 */

let db: TestDatabase;
let app: FastifyInstance;
let home: Household;
let send: Send;
let lucia: Person;
let mariana: Person;
/** A space of its own for each test: what is rare in one says nothing about another. */
let shared: string;

const NO_DEVICE = '00000000-0000-4000-8000-000000000000';
const STATEMENT =
  'Todo lo relacionado a impresión 3D, trabajo con icopor o EPP, tubos de fibra de carbono es de mi proyecto Halcyon';

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
  ({ lucia, mariana } = home);
  ({ app } = await productionApp(db));
  await app.ready();
  send = sender(app, home.organizationId);
}, 180_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

beforeEach(async () => {
  shared = await addSpace(db.migratorPool, {
    organizationId: home.organizationId,
    ownerId: lucia.userId,
    slug: `porto-${randomUUID()}`,
  });
  await db.migratorPool.query(
    `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, 'editor')`,
    [shared, mariana.userId],
  );
});

const one = async <T extends object>(sql: string, params: unknown[]): Promise<T> =>
  (await db.migratorPool.query<T>(sql, params)).rows[0]!;

async function mission(over: Record<string, unknown> = {}, who = lucia, space = shared) {
  const response = await send(who, 'POST', '/v1/missions', {
    client_command_id: randomUUID(),
    space_id: space,
    title: 'Construir el drone Halcyon',
    objective: 'Construir y volar un drone de ala fija llamado Halcyon',
    ...over,
  });
  expect(response.statusCode, response.body).toBe(201);
  return response.json().mission_id as string;
}

const capture = (body: Record<string, unknown>, who = lucia, space = shared) =>
  send(who, 'POST', '/v1/captures', {
    client_command_id: randomUUID(),
    device_id: NO_DEVICE,
    space_id: space,
    kind: 'text',
    ...body,
  });

/** A note, indexed as the background worker would have. */
async function note(
  text: string,
  over: Record<string, unknown> = {},
  who = lucia,
  space = shared,
): Promise<string> {
  const response = await capture({ text, ...over }, who, space);
  expect(response.statusCode, response.body).toBe(201);
  const id = response.json().evidence_id as string;
  await index(id, text);
  return id;
}

const index = (id: string, text: string) =>
  db.migratorPool.query(
    `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
     SELECT organization_id, space_id, id, 0, $2 FROM evidence WHERE id = $1`,
    [id, text],
  );

async function claim(
  statement: string,
  notes: string[],
  over: Record<string, unknown> = {},
  accept = true,
): Promise<string> {
  const proposed = await send(lucia, 'POST', '/v1/claims/proposals', {
    client_command_id: randomUUID(),
    space_id: shared,
    statement,
    support: notes.map((evidence_id) => ({ evidence_id })),
    ...over,
  });
  expect(proposed.statusCode, proposed.body).toBeLessThan(300);
  const id = proposed.json().claim_id as string;
  if (accept) {
    const accepted = await send(lucia, 'POST', `/v1/claims/${id}/accept`, {
      client_command_id: randomUUID(),
      user_assertion: notes.length === 0,
    });
    expect(accepted.statusCode, accepted.body).toBe(200);
  }
  return id;
}

const entity = async (name: string, kind = 'project', space = shared) =>
  (
    await one<{ id: string }>(
      `INSERT INTO entities (organization_id, space_id, entity_type, canonical_name, name_key)
       VALUES ($1,$2,$3,$4,lower($4)) RETURNING id`,
      [home.organizationId, space, kind, name],
    )
  ).id;

const names = (claimId: string, entityId: string) =>
  db.migratorPool.query(
    `INSERT INTO claim_entities (organization_id, space_id, claim_id, entity_id)
     SELECT organization_id, space_id, id, $2 FROM claims WHERE id = $1`,
    [claimId, entityId],
  );

const link = (missionId: string, evidenceId: string, who = lucia, id = randomUUID()) =>
  send(who, 'POST', `/v1/missions/${missionId}/notes`, {
    client_command_id: id,
    evidence_id: evidenceId,
  });
const decide = (verb: 'unlink' | 'dismiss', missionId: string, evidenceId: string, who = lucia) =>
  send(who, 'POST', `/v1/missions/${missionId}/notes/${evidenceId}/${verb}`, {
    client_command_id: randomUUID(),
  });
const setEntities = (missionId: string, entityIds: string[], who = lucia) =>
  send(who, 'POST', `/v1/missions/${missionId}/entities`, {
    client_command_id: randomUUID(),
    entity_ids: entityIds,
  });

const snapshot = async (missionId: string, who = lucia): Promise<MissionSnapshot> => {
  const response = await send(who, 'GET', `/v1/missions/${missionId}?space_ids=${shared}`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const missionsOf = async (evidenceId: string, who = lucia): Promise<NoteMissions> => {
  const response = await send(who, 'GET', `/v1/evidence/${evidenceId}/missions`);
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const linkedIds = (s: MissionSnapshot) => s.linked_notes.map((n) => n.evidence_id).sort();
const suggestedIds = (s: MissionSnapshot) => s.suggested_notes.map((n) => n.evidence_id).sort();

const compile = (missionId: string, over: Record<string, unknown> = {}): Promise<ContextPack> =>
  compileContext(db.appPool, { userId: lucia.userId, organizationId: home.organizationId }, {
    mission_id: missionId,
    space_ids: [shared],
    consumer: { type: 'codex' },
    ...over,
  } as never);
const linkedClaims = (pack: ContextPack) => pack.context!.linked_note_claims!.map((c) => c.id);

const envelope = (commandType: string, payload: object, space = shared) => ({
  client_command_id: randomUUID(),
  device_id: NO_DEVICE,
  issued_at: new Date().toISOString(),
  space_id: space,
  command_type: commandType,
  payload_hash: hashPayload(payload),
  payload,
});
const batch = async (commands: object[], who = lucia) => {
  const response = await send(who, 'POST', '/v1/client-commands/batch', { commands });
  expect(response.statusCode, response.body).toBe(200);
  return response.json().results as {
    status: string;
    retryable: boolean;
    result: { evidenceId: string };
    problem: { status: number } | null;
  }[];
};

const NOWHERE = randomUUID();

describe('linking', () => {
  it('is one decision however often, and by whomever, it is said', async () => {
    const id = await mission();
    const evidence = await note('El ala quedó torcida');
    const commandId = randomUUID();
    const first = await link(id, evidence, lucia, commandId);
    expect(first.json()).toEqual({
      mission_id: id,
      evidence_id: evidence,
      linked: true,
      decision_version: 1,
      status: 'accepted',
    });
    const { revision } = await snapshot(id);
    expect((await link(id, evidence, lucia, commandId)).json().status).toBe('replayed');
    expect((await link(id, evidence, mariana)).json()).toMatchObject({
      linked: true,
      status: 'accepted',
    });

    // Both of them see it, and it is Lucia who said so.
    const seen = await snapshot(id, mariana);
    expect(seen.linked_note_count).toBe(1);
    expect(seen.linked_notes[0]).toMatchObject({ evidence_id: evidence, linked_by: lucia.userId });
    expect(seen.revision).toBe(revision);
    expect((await missionsOf(evidence, mariana)).confirmed.map((m) => m.mission_id)).toEqual([id]);
  });

  it('puts a note in two missions, and takes it out of one', async () => {
    const [a, b] = [await mission(), await mission({ title: 'Otra' })];
    const evidence = await note('El ala quedó torcida');
    await link(a, evidence);
    await link(b, evidence);
    expect((await missionsOf(evidence)).confirmed.map((m) => m.mission_id).sort()).toEqual(
      [a, b].sort(),
    );
    expect((await decide('unlink', a, evidence)).json()).toMatchObject({ linked: false });
    expect((await missionsOf(evidence)).confirmed.map((m) => m.mission_id)).toEqual([b]);
  });

  it('moves the revision and leaves the version a queued transition names', async () => {
    const id = await mission();
    const evidence = await note('El ala quedó torcida');
    const before = await snapshot(id);
    let { revision } = before;
    for (const act of [
      () => link(id, evidence),
      () => decide('unlink', id, evidence),
      async () => setEntities(id, [await entity('Halcyon')]),
    ]) {
      expect((await act()).statusCode).toBe(200);
      const now = await snapshot(id);
      expect(now.revision).toBeGreaterThan(revision);
      expect(now.version).toBe(before.version);
      ({ revision } = now);
    }
    const moved = await send(lucia, 'POST', `/v1/missions/${id}/transitions`, {
      client_command_id: randomUUID(),
      to_state: 'active',
      expected_version: before.version,
    });
    expect(moved.statusCode, moved.body).toBe(200);

    const timeline = await send(
      lucia,
      'GET',
      `/v1/missions/${id}/timeline?space_ids=${shared}&limit=50`,
    );
    expect(timeline.json().items.map((e: { event_type: string }) => e.event_type)).toEqual([
      'mission.created',
      'mission.note_linked',
      'mission.note_unlinked',
      'mission.entities_set',
      'mission.transitioned',
    ]);
  });

  it('refuses a private note, somebody else’s, and one that does not exist in the same words', async () => {
    const id = await mission();
    const privately = async (who: Person) =>
      note(`Una nota privada de ${who.username}`, {}, who, who.personalSpaceId);
    const answers = [];
    for (const evidence of [await privately(lucia), await privately(mariana), NOWHERE]) {
      for (const response of [
        await link(id, evidence),
        await decide('dismiss', id, evidence),
        await decide('unlink', id, evidence),
      ]) {
        const { request_id: _request, instance: _instance, ...problem } = response.json();
        answers.push(problem);
      }
    }
    expect(answers[0]).toMatchObject({ status: 404 });
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    const stored = await one<{ n: number }>(
      'SELECT count(*)::int AS n FROM mission_evidence WHERE mission_id = $1',
      [id],
    );
    expect(stored.n).toBe(0);
  });

  it('shows nothing of a private mission or note to the other person', async () => {
    const id = await mission({}, lucia, lucia.personalSpaceId);
    const evidence = await note('Halcyon en privado', {}, lucia, lucia.personalSpaceId);
    expect((await link(id, evidence)).statusCode).toBe(200);
    for (const who of [mariana, home.ines]) {
      expect((await link(id, evidence, who)).statusCode).toBe(404);
      expect((await setEntities(id, [], who)).statusCode).toBe(404);
      expect((await send(who, 'GET', `/v1/evidence/${evidence}/missions`)).statusCode).toBe(404);
      const pending = await send(
        who,
        'GET',
        `/v1/mission-suggestions?space_ids=${lucia.personalSpaceId}`,
      );
      expect(pending.json()).toEqual({ items: [], next_cursor: null });
    }
  });

  it('refuses somebody who may only read', async () => {
    const id = await mission();
    const evidence = await note('El ala quedó torcida');
    await db.migratorPool.query(
      `UPDATE space_memberships SET role = 'reader' WHERE space_id = $1 AND user_id = $2`,
      [shared, mariana.userId],
    );
    expect((await link(id, evidence, mariana)).statusCode).toBe(403);
    expect((await missionsOf(evidence, mariana)).confirmed).toEqual([]);
  });

  it('refuses an agent, even one that may write in the space', async () => {
    const id = await mission();
    const evidence = await note('El ala quedó torcida');
    const agent = await one<{ id: string }>(
      `INSERT INTO service_principals (organization_id, name, kind, client_id, secret_hash)
       VALUES ($1, 'Agent', 'integration', $2, 'x') RETURNING id`,
      [home.organizationId, randomUUID()],
    );
    await db.migratorPool.query(
      `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission)
       VALUES ($1, $2, 'service_principal', $3, 'write')`,
      [home.organizationId, shared, agent.id],
    );
    const input = (evidenceId: string) => ({
      clientCommandId: randomUUID(),
      commandType: 'mission.link_note',
      organizationId: home.organizationId,
      spaceId: shared,
      actor: { type: 'service_principal' as const, id: agent.id },
      payload: { missionId: id, evidenceId, entityIds: [] },
    });
    // The same answer for a note that is there and one that is not.
    for (const evidenceId of [evidence, NOWHERE]) {
      await expect(
        executeCommand(db.appPool, input(evidenceId), linkNoteHandler),
      ).rejects.toMatchObject({ problem: { status: 403 } });
    }
    await expect(
      executeCommand(db.appPool, input(evidence), setMissionEntitiesHandler),
    ).rejects.toMatchObject({ problem: { status: 403 } });
  });

  it('forgets a deleted note, and answers 404 for a deleted mission', async () => {
    const id = await mission();
    const evidence = await note('El ala quedó torcida');
    await link(id, evidence);
    await db.migratorPool.query('UPDATE evidence SET deleted_at = now() WHERE id = $1', [evidence]);
    expect(await snapshot(id)).toMatchObject({ linked_notes: [], linked_note_count: 0 });
    expect((await link(id, evidence)).statusCode).toBe(404);

    const other = await note('El ala quedó recta');
    await link(id, other);
    await db.migratorPool.query('UPDATE missions SET deleted_at = now() WHERE id = $1', [id]);
    expect((await missionsOf(other)).confirmed).toEqual([]);
    expect((await link(id, other)).statusCode).toBe(404);
  });
});

describe('a decision that arrives late', () => {
  const version = (id: string, evidence: string) =>
    one<{ standing: string; version: number; decided_by: string }>(
      `SELECT standing, version, decided_by FROM mission_evidence
        WHERE mission_id = $1 AND evidence_id = $2`,
      [id, evidence],
    );
  const queued = (
    verb: string,
    id: string,
    evidence: string,
    { seen, minutesAgo = 0 }: { seen?: number; minutesAgo?: number } = {},
  ) => ({
    ...envelope(`mission.${verb}_note`, {
      mission_id: id,
      evidence_id: evidence,
      ...(seen !== undefined ? { expected_decision_version: seen } : {}),
    }),
    issued_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  });
  const refused = { status: 'rejected', retryable: false, problem: { status: 409 } };

  it('does not undo a newer one, in either direction', async () => {
    const id = await mission();
    const evidence = await note('Halcyon pesa 900');
    const [suggested] = (await missionsOf(evidence)).suggested;
    expect(suggested).toMatchObject({ mission_id: id, decision_version: 0 });

    // Lucia, without a signal, links what Mariana refuses meanwhile.
    await decide('dismiss', id, evidence, mariana);
    expect((await batch([queued('link', id, evidence, { seen: 0 })]))[0]).toMatchObject(refused);
    expect((await missionsOf(evidence)).dismissed).toMatchObject([
      { mission_id: id, decision_version: 1 },
    ]);
    expect((await batch([queued('link', id, evidence, { seen: 1 })]))[0]).toMatchObject({
      status: 'accepted',
    });
    expect((await snapshot(id)).linked_notes[0]!.decision_version).toBe(2);
    expect((await missionsOf(evidence)).confirmed[0]!.decision_version).toBe(2);

    // Out and in again by Mariana: it looks as Lucia saw it, and is not the same decision.
    await decide('unlink', id, evidence, mariana);
    await link(id, evidence, mariana);
    const { revision } = await snapshot(id);
    for (const verb of ['unlink', 'dismiss']) {
      const [late] = await batch([queued(verb, id, evidence, { seen: 2 })]);
      expect(late).toMatchObject(refused);
    }
    expect((await snapshot(id)).revision).toBe(revision);
    expect(await version(id, evidence)).toEqual({
      standing: 'confirmed',
      version: 4,
      decided_by: mariana.userId,
    });
    // The same on the single routes.
    const direct = await send(lucia, 'POST', `/v1/missions/${id}/notes/${evidence}/unlink`, {
      client_command_id: randomUUID(),
      expected_decision_version: 2,
    });
    expect(direct.statusCode).toBe(409);
  });

  it('is accepted when it says what already stands', async () => {
    const id = await mission();
    const evidence = await note('Halcyon pesa 900');
    await link(id, evidence, mariana);
    const [late] = await batch([queued('link', id, evidence, { seen: 0, minutesAgo: 5 })]);
    expect(late).toMatchObject({ status: 'accepted', result: { decisionVersion: 1 } });
    expect((await version(id, evidence)).decided_by).toBe(mariana.userId);
  });

  it('is judged by its time when the client does not say what it saw', async () => {
    const id = await mission();
    const evidence = await note('Halcyon pesa 900');
    await decide('dismiss', id, evidence, mariana);
    expect((await batch([queued('link', id, evidence, { minutesAgo: 5 })]))[0]).toMatchObject(
      refused,
    );
    expect((await batch([queued('link', id, evidence)]))[0]).toMatchObject({ status: 'accepted' });
    expect((await batch([queued('unlink', id, evidence, { minutesAgo: 5 })]))[0]).toMatchObject(
      refused,
    );
    // A queue of one's own drains in order, however late, with either way of saying it.
    const other = await note('Halcyon pesa 800');
    const drained = await batch([
      queued('link', id, other, { minutesAgo: 9 }),
      queued('unlink', id, other, { minutesAgo: 8 }),
      queued('link', id, other, { minutesAgo: 7, seen: 2 }),
      queued('unlink', id, other, { minutesAgo: 6, seen: 3 }),
    ]);
    expect(drained.map((r) => r.status)).toEqual(Array(4).fill('accepted'));
    expect(await version(id, other)).toMatchObject({ standing: 'dismissed', version: 4 });
    // A clock that runs ahead cannot make a decision that nobody can change.
    await batch([queued('link', id, other, { minutesAgo: -600 })]);
    expect((await batch([queued('unlink', id, other)]))[0]).toMatchObject({ status: 'accepted' });
  });

  it('does not cost a queued capture its words', async () => {
    const id = await mission();
    const evidence = await note('Halcyon pesa 900');
    await decide('dismiss', id, evidence, mariana);
    const again = {
      ...envelope('capture.create', { kind: 'text', text: 'Halcyon pesa 900', mission_id: id }),
      issued_at: new Date(Date.now() - 60_000).toISOString(),
    };
    expect((await batch([again]))[0]).toMatchObject({ status: 'accepted' });
    expect(linkedIds(await snapshot(id))).toEqual([]);
  });

  it('takes one of two that are given at once', async () => {
    const id = await mission();
    const evidence = await note('Halcyon pesa 900');
    const [a, b] = await Promise.all([
      batch([queued('link', id, evidence, { seen: 0 })]),
      batch([queued('dismiss', id, evidence, { seen: 0 })], mariana),
    ]);
    expect([a[0]!.status, b[0]!.status].sort()).toEqual(['accepted', 'rejected']);
  });
});

describe('the revision', () => {
  it('never hides a change that commits after a later one was read', async () => {
    const id = await mission();
    const [a, b] = [await note('Medidas del larguero'), await note('Medidas del ala')];
    await link(id, a);
    const proposed = await claim('El larguero mide 1200', [a], {}, false);

    // Hold the acceptance open after its event has its place in the journal: it waits to record
    // its idempotency key, which this transaction has written and not committed.
    const commandId = randomUUID();
    const hold = await db.migratorPool.connect();
    onTestFinished(() => hold.release(true));
    await hold.query('BEGIN');
    await hold.query(
      `INSERT INTO idempotency_keys (organization_id, client_command_id, space_id, payload_hash,
                                     command_id, result)
       SELECT organization_id, $2, space_id, payload_hash, command_id, result
         FROM idempotency_keys WHERE organization_id = $1 AND space_id = $3 LIMIT 1`,
      [home.organizationId, commandId, shared],
    );
    // An injected request starts when it is awaited, so `then` starts it.
    const accepting = send(lucia, 'POST', `/v1/claims/${proposed}/accept`, {
      client_command_id: commandId,
    }).then((r) => r);
    const waiting = async () =>
      (
        await one<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE wait_event_type = 'Lock' AND datname = current_database()`,
          [],
        )
      ).n;
    const until = async (n: number) => {
      for (let i = 0; i < 200 && (await waiting()) < n; i++) {
        await new Promise((done) => setTimeout(done, 10));
      }
      expect(await waiting()).toBe(n);
    };
    await until(1);
    // Another change to the mission does not get ahead of it.
    const linking = link(id, b).then((r) => r);
    await until(2);
    const before = await compile(id);
    expect(linkedClaims(before)).toEqual([]);
    await hold.query('ROLLBACK');
    expect((await accepting).statusCode).toBe(200);
    expect((await linking).statusCode).toBe(200);
    const after = await compile(id);
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(linkedClaims(after)).toEqual([proposed]);
    const order = await db.migratorPool.query<{ event_type: string }>(
      `SELECT event_type FROM events WHERE space_id = $1 ORDER BY sequence DESC LIMIT 2`,
      [shared],
    );
    expect(order.rows.map((r) => r.event_type)).toEqual(['mission.note_linked', 'claim.accepted']);
  });

  it('moves when a claim of the mission falls into doubt from outside it', async () => {
    const id = await mission();
    const evidence = await note('Medidas');
    const premise = await claim('El tubo es de 8', [evidence]);
    await claim('El larguero entra en el tubo', [evidence], {
      mission_id: id,
      depends_on: [premise],
    });
    const { revision } = await snapshot(id);
    await send(lucia, 'POST', `/v1/claims/${premise}/retract`, {
      client_command_id: randomUUID(),
      reason: 'Era de 10',
    });
    expect((await snapshot(id)).revision).toBeGreaterThan(revision);
  });

  it('moves when what the mission is about is merged, split or renamed', async () => {
    const [byName, byTarget, other] = [await mission(), await mission(), await mission()];
    const [halcion, halcyon] = [await entity('Halcion'), await entity('Halcyon')];
    await setEntities(byName, [halcion]);
    await setEntities(byTarget, [halcyon]);
    await setEntities(other, [await entity('Meridian')]);
    const untouched = (await snapshot(other)).revision;
    const act = (path: string, body: object = {}) =>
      send(lucia, 'POST', `/v1/entities/${path}`, {
        client_command_id: randomUUID(),
        space_id: shared,
        ...body,
      });
    for (const change of [
      () => act(`${halcion}/merge`, { target_id: halcyon }),
      () => act(`${halcyon}/rename`, { name: 'Halcyon Uno' }),
      () => act(`${halcion}/split`),
    ]) {
      const before = [await snapshot(byName), await snapshot(byTarget)];
      const done = await change();
      expect(done.statusCode, done.body).toBe(200);
      const after = [await snapshot(byName), await snapshot(byTarget)];
      expect(after[1]!.revision).toBeGreaterThan(before[1]!.revision);
      // Renaming the target is no longer about the first once they are apart; here they are one.
      expect(after[0]!.revision).toBeGreaterThan(before[0]!.revision);
      expect(after.map((s) => s.version)).toEqual(before.map((s) => s.version));
    }
    expect((await snapshot(byName)).entities.map((e) => e.name)).toEqual(['Halcion']);
    expect((await snapshot(other)).revision).toBe(untouched);
  });

  it('is written by many kinds of command at once without one waiting on another for ever', async () => {
    const id = await mission();
    const notes = await Promise.all([0, 1, 2, 3].map((i) => note(`Medida ${i} de Halcyon`)));
    const claims: string[] = [];
    for (const n of notes) claims.push(await claim(`Dato sobre ${n}`, [n], { mission_id: id }));
    const [x, y] = [await entity('Halcion'), await entity('Halcyon')];
    const answers = [];
    for (let round = 0; round < 6; round++) {
      const { version } = await snapshot(id);
      const to_state = round % 2 === 0 ? 'active' : 'blocked';
      answers.push(
        ...(await Promise.all([
          ...notes.map((n) => (round % 2 === 0 ? link(id, n) : decide('unlink', id, n, mariana))),
          send(lucia, 'POST', `/v1/missions/${id}/transitions`, {
            client_command_id: randomUUID(),
            to_state,
            reason: 'Falta el pegante',
            expected_version: version,
          }),
          setEntities(id, round % 2 === 0 ? [x] : [y]),
          send(mariana, 'POST', `/v1/entities/${x}/${round % 2 === 0 ? 'merge' : 'split'}`, {
            client_command_id: randomUUID(),
            space_id: shared,
            target_id: y,
          }),
          ...(claims[round]
            ? [
                send(lucia, 'POST', `/v1/claims/${claims[round]}/retract`, {
                  client_command_id: randomUUID(),
                  reason: 'No era así',
                }),
              ]
            : []),
          claim(`Otro dato ${round}`, [notes[0]!], { mission_id: id }).then(() => null),
          capture({ text: `Al vuelo ${round}`, mission_id: id }),
        ])),
      );
    }
    for (const answer of answers) {
      if (answer) expect(answer.statusCode, answer.body).toBeLessThan(300);
    }
  });
});

describe('capturing for a mission', () => {
  it('links a typed note, and one that was already there', async () => {
    const id = await mission();
    const { revision } = await snapshot(id);
    const evidence = await note('El ala quedó torcida', { mission_id: id });
    const seen = await snapshot(id);
    expect(linkedIds(seen)).toEqual([evidence]);
    expect(seen.revision).toBeGreaterThan(revision);

    const before = await note('El ala quedó recta');
    const again = await capture({ text: 'El ala quedó recta', mission_id: id });
    expect(again.json().evidence_id).toBe(before);
    expect(linkedIds(await snapshot(id))).toEqual([evidence, before].sort());
  });

  it('keeps an agent’s text without letting the agent choose the mission', async () => {
    const id = await mission();
    // The credential is Lucia's; `model` is what the MCP server declares (ADR 0024).
    const evidence = await note('Halcyon pesa 900', { source_type: 'model', mission_id: id });
    const seen = await snapshot(id);
    expect(linkedIds(seen)).toEqual([]);
    expect(suggestedIds(seen)).toEqual([evidence]);
  });

  it('refuses a mission of another space and keeps nothing', async () => {
    const elsewhere = await mission({}, lucia, lucia.personalSpaceId);
    for (const missionId of [elsewhere, NOWHERE]) {
      expect((await capture({ text: 'Perdida', mission_id: missionId })).statusCode).toBe(404);
      const upload = await send(lucia, 'POST', '/v1/uploads', {
        space_id: shared,
        kind: 'audio',
        media_type: 'audio/webm',
        byte_size: 4,
        mission_id: missionId,
      });
      expect(upload.statusCode).toBe(404);
    }
    const kept = await one<{ n: number }>(
      'SELECT count(*)::int AS n FROM evidence WHERE space_id = $1',
      [shared],
    );
    expect(kept.n).toBe(0);
  });

  it('links a recording, and lists it with the mission until it is taken out', async () => {
    const id = await mission();
    const bytes = Buffer.from(`recording ${id}`);
    const opened = await send(lucia, 'POST', '/v1/uploads', {
      space_id: shared,
      kind: 'audio',
      media_type: 'audio/webm',
      byte_size: bytes.length,
      mission_id: id,
    });
    const done = await send(
      lucia,
      'PATCH',
      `/v1/uploads/${opened.json().upload_id}?offset=0`,
      bytes,
    );
    const evidence = done.json().evidence_id as string;
    expect(linkedIds(await snapshot(id))).toEqual([evidence]);
    const recordings = async () =>
      (await send(mariana, 'GET', `/v1/evidence/audio?space_ids=${shared}&mission_id=${id}`))
        .json()
        .items.map((item: { id: string }) => item.id);
    expect(await recordings()).toEqual([evidence]);
    await decide('unlink', id, evidence);
    expect(await recordings()).toEqual([]);
  });
});

describe('a note with a secret in it', () => {
  const KEY = `sk-${'Vuelalto7'.repeat(4)}`;
  const PASSWORD = 'larguero-carbono-7';

  it('is never shown it, nor suggested because of it, in any list', async () => {
    // Everything a mission could match on is inside the secret.
    const id = await mission({ title: `Clave ${KEY}`, objective: `Usar ${PASSWORD}` });
    const other = await note(`Guardar password=${PASSWORD} del taller`);
    const secret = await note(`Halcyon abre con password=${PASSWORD} y ${KEY} desde hoy`);
    const pending = async () => {
      const response = await send(lucia, 'GET', `/v1/mission-suggestions?space_ids=${shared}`);
      expect(response.statusCode, response.body).toBe(200);
      return response.json() as { items: { evidence_id: string; excerpt: string }[] };
    };
    expect((await pending()).items).toEqual([]);
    expect(suggestedIds(await snapshot(id))).toEqual([]);

    // Two notes with a password have no subject in common, so linking one suggests no other.
    await link(id, other);
    expect((await pending()).items).toEqual([]);

    // Suggested for another reason, it is shown with the secret replaced.
    const glider = await mission();
    const listed = await pending();
    expect(listed.items.map((item) => item.evidence_id)).toEqual([secret]);
    expect(listed.items[0]!.excerpt).toContain('[REDACTED:password]');
    const claimed = await claim('Halcyon abre hoy', [secret]);

    const before = await snapshot(glider);
    expect(suggestedIds(before)).toEqual([secret]);
    const reasons = await missionsOf(secret);
    await link(glider, secret);
    const get = async (url: string) => {
      const response = await send(lucia, 'GET', url);
      expect(response.statusCode, response.body).toBe(200);
      return response.json() as unknown;
    };
    const outputs = {
      pending: listed,
      suggested: before,
      reasons,
      linked: await snapshot(glider),
      missionsOf: await missionsOf(secret),
      pack: await compile(glider),
      markdown: await compile(glider, { format: 'markdown' }),
      notes: await get(`/v1/notes?space_ids=${shared}`),
      review: await get(`/v1/claims/review-queue?space_ids=${shared}`),
      provenance: await get(`/v1/claims/${claimed}/provenance?space_ids=${shared}`),
      graph: await get(`/v1/graph?space_ids=${shared}&entities=true&include=proposed`),
      notifications: await get('/v1/notifications'),
    };
    for (const [name, output] of Object.entries(outputs)) {
      // The other mission's own title is what a person typed there; it is in none of these.
      const text = JSON.stringify(output).replaceAll(`Clave ${KEY}`, '');
      expect(text, name).not.toContain(KEY);
      expect(text, name).not.toContain(PASSWORD);
    }
  });
});

describe('suggestions', () => {
  /** Real use with the names changed; see mission-suggestions.test.ts in packages/domain. */
  async function realUse() {
    const about = await note(STATEMENT);
    const halcyon = await entity('Halcyon');
    await names(await claim(STATEMENT, [about]), halcyon);
    const yes = [
      await note('Para Halcion las partes grandes de las alas ya se están imprimiendo'),
      await note('falta comprar el pegante para unir las alas y las partes de EPP del drone'),
      await note('se necesitan 3 varillas de 3 milímetros de fibra de carbono para armar el drone'),
      await note(
        'apenas termine la siguiente impresión del drone hay que imprimir la base del ala derecha',
      ),
    ];
    const no = [
      await note('hoy hay un lanzamiento de Meridian a las 6 de la tarde'),
      await note('tenemos una reunión en la tarde con Lucia para revisar el diseño del front'),
      await note('hoy hay que enviar el pago de Mariana cuando ella envíe la cuenta de cobro'),
    ];
    return { about, halcyon, yes, no };
  }

  it('finds the notes of a project in a space with few of them, with a reason for each', async () => {
    const id = await mission();
    const { about, yes, no } = await realUse();
    const seen = await snapshot(id);
    expect(suggestedIds(seen)).toEqual([about, ...yes].sort());
    expect(seen.suggested_notes.find((n) => n.evidence_id === yes[2])!.reason).toMatchObject({
      kind: 'topic',
      terms: ['fibra', 'carbono', 'drone'],
      entity: { name: 'Halcyon' },
      claim: { statement: STATEMENT },
    });
    for (const evidence of no) expect((await missionsOf(evidence)).suggested).toEqual([]);
    expect((await missionsOf(yes[0]!, mariana)).suggested).toMatchObject([
      { mission_id: id, state: 'draft', reason: { kind: 'name', terms: ['Halcion'] } },
    ]);
  });

  it('are gone once decided, whichever way, and stay gone', async () => {
    const id = await mission();
    const { about, yes } = await realUse();
    await link(id, yes[0]!);
    expect((await decide('dismiss', id, yes[1]!)).json()).toMatchObject({ linked: false });
    await link(id, yes[2]!);
    await decide('unlink', id, yes[2]!);
    expect(suggestedIds(await snapshot(id, mariana))).toEqual([about, yes[3]!].sort());

    // A refusal that comes late does not undo what somebody has said since.
    const late = await decide('dismiss', id, yes[0]!, mariana);
    expect(late.statusCode).toBe(409);
    expect(linkedIds(await snapshot(id))).toEqual([yes[0]]);
    // By hand it can always be linked after all.
    expect((await link(id, yes[1]!)).statusCode).toBe(200);
    expect(linkedIds(await snapshot(id))).toEqual([yes[0]!, yes[1]!].sort());
  });

  it('stop when the mission is closed; linking by hand does not', async () => {
    const id = await mission();
    const { yes } = await realUse();
    await db.migratorPool.query(
      `UPDATE missions SET state = 'done', state_reason = 'Voló',
              closed_at = now() WHERE id = $1`,
      [id],
    );
    expect((await snapshot(id)).suggested_notes).toEqual([]);
    expect((await missionsOf(yes[0]!)).suggested).toEqual([]);
    expect((await link(id, yes[0]!)).statusCode).toBe(200);
  });

  it('follow what a person ties to the mission, through a later merge', async () => {
    const id = await mission({ title: 'Taller', objective: 'Dejarlo ordenado' });
    const evidence = await note('Pájaro Azul necesita otra hélice');
    const bird = await entity('Pájaro Azul');
    const halcyon = await entity('Halcyon');
    const proposal = await claim('Pájaro Azul necesita otra hélice', [evidence], {}, false);
    await names(proposal, bird);
    expect((await missionsOf(evidence)).suggested).toEqual([]);

    const set = await setEntities(id, [halcyon, halcyon]);
    expect(set.json()).toMatchObject({ entity_ids: [halcyon] });
    expect((await missionsOf(evidence)).suggested).toEqual([]);
    await send(lucia, 'POST', `/v1/entities/${bird}/merge`, {
      client_command_id: randomUUID(),
      space_id: shared,
      target_id: halcyon,
    });
    expect((await missionsOf(evidence)).suggested).toMatchObject([
      {
        mission_id: id,
        reason: { kind: 'entity', entity: { id: halcyon }, claim: { id: proposal } },
      },
    ]);
    // Another name for something is stored as the thing.
    expect((await setEntities(id, [bird])).json().entity_ids).toEqual([halcyon]);
    expect((await snapshot(id)).entities).toEqual([
      { id: halcyon, name: 'Halcyon', kind: 'project' },
    ]);
    expect((await setEntities(id, [])).json().entity_ids).toEqual([]);
    expect((await snapshot(id)).entities).toEqual([]);

    const elsewhere = await entity('Meridian', 'project', lucia.personalSpaceId);
    expect((await setEntities(id, [halcyon, elsewhere])).statusCode).toBe(404);
  });

  it('list what waits for a decision across spaces, page by page', async () => {
    const id = await mission();
    const { about, yes } = await realUse();
    const own = await mission({}, lucia, lucia.personalSpaceId);
    const privately = await note('Halcyon, a solas', {}, lucia, lucia.personalSpaceId);
    const spaces = `${shared},${lucia.personalSpaceId}`;
    const seen: { evidence_id: string; space_id: string; missions: { mission_id: string }[] }[] =
      [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const response = await send(
        lucia,
        'GET',
        `/v1/mission-suggestions?space_ids=${spaces}&limit=2${cursor ? `&cursor=${cursor}` : ''}`,
      );
      expect(response.statusCode, response.body).toBe(200);
      const page = response.json();
      expect(page.items.length).toBeLessThanOrEqual(2);
      seen.push(...page.items);
      cursor = page.next_cursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(cursor).toBeNull();
    const mine = seen.filter((item) => [...yes, about, privately].includes(item.evidence_id));
    // Newest first, each once.
    expect(mine.map((item) => item.evidence_id)).toEqual([privately, ...[...yes].reverse(), about]);
    expect(mine[0]!.missions.map((m) => m.mission_id)).toContain(own);
    expect(mine[1]!.missions.map((m) => m.mission_id)).toEqual([id]);

    // Mariana names both spaces and gets the one she is in.
    const hers = await send(mariana, 'GET', `/v1/mission-suggestions?space_ids=${spaces}`);
    expect(new Set(hers.json().items.map((i: { space_id: string }) => i.space_id))).toEqual(
      new Set([shared]),
    );
    const bad = await send(
      lucia,
      'GET',
      `/v1/mission-suggestions?space_ids=${shared}&cursor=nonsense`,
    );
    expect(bad.statusCode).toBe(400);

    // Bounded, whoever's the spaces are; the same one twice counts once.
    const naming = (ids: string[]) =>
      send(lucia, 'GET', `/v1/mission-suggestions?space_ids=${ids.join(',')}`);
    const many = Array.from({ length: 10 }, () => randomUUID());
    expect((await naming([...many, many[0]!])).statusCode).toBe(200);
    expect((await naming([...many, shared])).statusCode).toBe(400);
  });

  it('are written nowhere', async () => {
    const id = await mission();
    const { yes } = await realUse();
    await missionsOf(yes[0]!);
    await snapshot(id);
    const stored = await one<{ n: number }>(
      'SELECT count(*)::int AS n FROM mission_evidence WHERE mission_id = $1',
      [id],
    );
    expect(stored.n).toBe(0);
  });
});

describe('the context pack', () => {
  it('gives an agent the accepted claims of linked notes, marked, after the mission’s own', async () => {
    const id = await mission();
    const evidence = await note('El larguero mide 1200 y pesa 80');
    const accepted = await claim('El larguero mide 1200', [evidence]);
    const proposed = await claim('El larguero pesa 80', [evidence], {}, false);
    const own = await claim('El drone pesa 900', [evidence], { mission_id: id });
    expect(linkedClaims(await compile(id))).toEqual([]);

    await link(id, evidence);
    const pack = await compile(id);
    expect(pack.context!.verified_claims.map((c) => c.id)).toEqual([own]);
    expect(pack.context!.uncertain_claims).toEqual([]);
    expect(pack.context!.linked_note_claims).toMatchObject([
      { id: accepted, from_linked_notes: [evidence], citations: [{ evidence_id: evidence }] },
    ]);
    expect(pack.context!.source_manifest.map((m) => m.object_id)).toContain(accepted);
    expect(JSON.stringify(pack)).not.toContain(proposed);

    // The person sees both, each with its real standing.
    const [linked] = (await snapshot(id)).linked_notes;
    expect(Object.fromEntries(linked!.claims.map((c) => [c.id, c.review_state]))).toEqual({
      [accepted]: 'accepted',
      [proposed]: 'proposed',
      [own]: 'accepted',
    });

    const { rendered } = await compile(id, { format: 'markdown' });
    expect(rendered!.indexOf('El drone pesa 900')).toBeLessThan(
      rendered!.indexOf('## From notes linked to this mission'),
    );
    expect(rendered).toContain(`${evidence} (linked note)`);

    await decide('unlink', id, evidence);
    expect(linkedClaims(await compile(id))).toEqual([]);
  });

  it('says a thing once', async () => {
    const id = await mission();
    const [a, b] = [await note('Nota una del larguero'), await note('Nota dos del larguero')];
    await claim('El larguero mide 1200', [a], { mission_id: id });
    await claim('el larguero mide 1200.', [a]);
    const twice = await claim('El ala mide 600', [a, b]);
    await link(id, a);
    await link(id, b);
    const pack = await compile(id);
    expect(pack.context!.linked_note_claims).toHaveLength(1);
    expect(pack.context!.linked_note_claims![0]).toMatchObject({
      id: twice,
      from_linked_notes: [a, b].sort(),
    });
  });

  it('keeps the doubt, the contradictions and the ceiling on what may be seen', async () => {
    const id = await mission();
    const evidence = await note('Medidas del larguero');
    const premise = await claim('El tubo es de 8', [evidence]);
    const doubtful = await claim('El larguero entra en el tubo', [evidence], {
      depends_on: [premise],
    });
    const disputed = await claim('El larguero mide 1300', [evidence]);
    const other = await claim('El larguero mide 1400', []);
    const secret = await claim('El larguero es robado', [evidence], { sensitivity: 'secret' });
    const guarded = await note('El larguero, confidencial', { sensitivity: 'confidential' });
    const fromGuarded = await claim('El larguero es prestado', [guarded]);
    await link(id, evidence);
    await link(id, guarded);
    const { revision } = await compile(id);

    // None of these events carries the mission's id, and all of them change what it is told.
    const retracted = await send(lucia, 'POST', `/v1/claims/${premise}/retract`, {
      client_command_id: randomUUID(),
      reason: 'Era de 10',
    });
    expect(retracted.statusCode, retracted.body).toBe(200);
    const afterRetraction = await compile(id);
    expect(afterRetraction.revision).toBeGreaterThan(revision);
    const flagged = await send(lucia, 'POST', '/v1/contradictions', {
      client_command_id: randomUUID(),
      claim_a_id: disputed,
      claim_b_id: other,
    });
    expect(flagged.statusCode, flagged.body).toBe(201);

    // A claim with a note of its own survives the cascade; a person can still have doubted it.
    await db.migratorPool.query(
      `UPDATE claims SET needs_review_since = now(), needs_review_reason = 'El tubo era de 10'
        WHERE id = $1`,
      [doubtful],
    );

    const pack = await compile(id);
    expect(pack.revision).toBeGreaterThan(afterRetraction.revision);
    expect(pack.revision).toBe((await snapshot(id)).revision);
    expect(linkedClaims(pack).sort()).toEqual([doubtful, disputed].sort());
    const inDoubt = pack.context!.linked_note_claims!.find((c) => c.id === doubtful)!;
    expect(inDoubt.needs_review_reason).toBeTruthy();
    expect(pack.context!.contradictions).toHaveLength(1);
    for (const hidden of [secret, fromGuarded, premise]) {
      expect(JSON.stringify(pack)).not.toContain(hidden);
    }
    const { rendered } = await compile(id, { format: 'markdown' });
    expect(rendered).toMatch(/### Contested[\s\S]*El larguero entra en el tubo\n {2}> ⚠/);
  });

  it('fills what the budget has left and never costs the mission a section', async () => {
    const id = await mission();
    await claim('El drone pesa 900', [], { mission_id: id });
    const evidence = await note('Medidas');
    for (let i = 0; i < 30; i++) {
      await claim(`La costilla número ${i} mide ${i} y va pegada al larguero principal`, [
        evidence,
      ]);
    }
    const alone = await compile(id);
    const max_tokens = alone.token_estimate + 900;
    await link(id, evidence);
    for (const format of ['json', 'markdown']) {
      const pack = await compile(id, { format, budgets: { max_tokens } });
      expect(pack.token_estimate).toBeLessThanOrEqual(max_tokens);
      expect(pack.over_budget).toBe(false);
      if (format === 'json') {
        expect(pack.truncated_sections).toEqual(['linked_note_claims']);
        const kept = linkedClaims(pack).length;
        expect(kept).toBeGreaterThan(0);
        expect(kept).toBeLessThan(30);
        expect(pack.context!.verified_claims).toHaveLength(1);
        // What was left out is on record as left out.
        const items = await one<{ kept: number; cut: number }>(
          `SELECT count(*) FILTER (WHERE included)::int AS kept,
                  count(*) FILTER (WHERE excluded_reason = 'token_budget')::int AS cut
             FROM context_items WHERE compilation_id = $1 AND section = 'linked_note_claims'`,
          [pack.compilation_id],
        );
        expect(items).toEqual({ kept, cut: 30 - kept });
      }
    }
    // No room beyond the mission itself: none of them, and the mission keeps what it had.
    const tight = await compile(id, { budgets: { max_tokens: alone.token_estimate } });
    expect(linkedClaims(tight)).toEqual([]);
    expect(tight.truncated_sections).toEqual(['linked_note_claims']);
    expect(tight.context!.verified_claims).toHaveLength(1);
  });
});

describe('the offline batch', () => {
  it('takes all four, in order, with no expected_version, and replays them', async () => {
    const id = await mission();
    const [a, b] = [await note('Halcyon uno'), await note('Halcyon dos')];
    const halcyon = await entity('Halcyon');
    const { version } = await snapshot(id);
    const commands = [
      envelope('mission.link_note', { mission_id: id, evidence_id: a }),
      envelope('mission.dismiss_note', { mission_id: id, evidence_id: b }),
      envelope('mission.set_entities', { mission_id: id, entity_ids: [halcyon] }),
      envelope('mission.unlink_note', { mission_id: id, evidence_id: a }),
      envelope('capture.create', { kind: 'text', text: 'Halcyon tres', mission_id: id }),
      {
        ...envelope('mission.transition', { mission_id: id, to_state: 'active' }),
        expected_version: version,
      },
    ];
    const results = await batch(commands);
    expect(results.map((r) => r.status)).toEqual(Array(6).fill('accepted'));
    const seen = await snapshot(id);
    expect(linkedIds(seen)).toEqual([results[4]!.result.evidenceId]);
    expect(seen.suggested_notes).toEqual([]);
    expect(seen.entities.map((e) => e.id)).toEqual([halcyon]);
    expect(seen.mission.state).toBe('active');

    expect((await batch(commands)).map((r) => r.status)).toEqual(Array(6).fill('replayed'));
    expect((await snapshot(id)).revision).toBe(seen.revision);
  });

  it('gives up for good on a note that is gone or was never there', async () => {
    const id = await mission();
    const gone = await note('Halcyon se fue');
    await db.migratorPool.query('UPDATE evidence SET deleted_at = now() WHERE id = $1', [gone]);
    const results = await batch([
      envelope('mission.link_note', { mission_id: id, evidence_id: gone }),
      envelope('mission.link_note', { mission_id: id, evidence_id: NOWHERE }),
      envelope('capture.create', { kind: 'text', text: 'Halcyon', mission_id: NOWHERE }),
    ]);
    for (const result of results) {
      expect(result).toMatchObject({
        status: 'rejected',
        retryable: false,
        problem: { status: 404 },
      });
    }
  });
});

describe('graph and entities', () => {
  it('draws a line from a linked note to its mission, and from a mission to its subject', async () => {
    const id = await mission();
    const evidence = await note('Halcyon pesa 900');
    const halcyon = await entity('Halcyon');
    await names(await claim('Halcyon pesa 900', [evidence]), halcyon);
    await link(id, evidence);
    await setEntities(id, [halcyon]);
    const graph = async (query = '') =>
      (await send(mariana, 'GET', `/v1/graph?space_ids=${shared}${query}`)).json();
    const inMission = {
      source: evidence,
      target: id,
      kind: 'in_mission',
      detail: 'linked_note',
    };
    const plain = await graph();
    expect(plain.edges).toContainEqual(inMission);
    expect(plain.nodes.map((n: { id: string }) => n.id)).toContain(id);
    const full = await graph('&entities=true');
    expect(full.edges).toContainEqual({
      source: id,
      target: halcyon,
      kind: 'mentions',
      detail: 'mission_subject',
    });
    await decide('unlink', id, evidence);
    expect((await graph()).edges).not.toContainEqual(inMission);
  });

  it('points out names that are nearly the same, in one space only', async () => {
    const halcyon = await entity('Halcyon');
    const halcion = await entity('Halcion', 'organization');
    await entity('Meridian');
    await entity('Halcyon', 'project', mariana.personalSpaceId);
    const { items } = (
      await send(mariana, 'GET', `/v1/entities?space_ids=${shared},${mariana.personalSpaceId}`)
    ).json() as { items: { id: string; similar: { id: string; name: string }[] }[] };
    const similar = Object.fromEntries(items.map((item) => [item.id, item.similar]));
    expect(similar[halcyon]).toEqual([{ id: halcion, name: 'Halcion' }]);
    expect(similar[halcion]).toEqual([{ id: halcyon, name: 'Halcyon' }]);
    expect(Object.values(similar).flat()).toHaveLength(2);
  });
});
