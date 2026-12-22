import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';
import { SEED } from '@robbie-brain/db';
import type { BuiltApp } from '../../services/brain-api/src/app.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { addPerson, createHousehold, type Household, type Person } from '../helpers/household.js';
import { productionApp, sender, type Send } from '../helpers/production-app.js';

/**
 * ADR 0030. Ines owns the installation and shares one space with Lucia and another with Mariana.
 * Nothing either of those two can ask may tell them the other exists.
 */

let db: TestDatabase;
let built: BuiltApp;
let home: Household;
let send: Send;
/** Shares nothing with anybody. */
let halcyon: Person;
/** Ines's spaces: one with Lucia in it, one with Mariana. */
let withLucia: string;
let withMariana: string;

async function newSpace(owner: Person, name = 'Porto'): Promise<string> {
  const made = await send(owner, 'POST', '/v1/spaces', { name, kind: 'project' });
  expect(made.statusCode, made.body).toBe(201);
  return made.json().id;
}

const add = (who: Person, space: string, body: object) =>
  send(who, 'POST', `/v1/spaces/${space}/members`, { role: 'editor', ...body });

async function added(who: Person, space: string, body: object): Promise<void> {
  const response = await add(who, space, body);
  expect(response.statusCode, response.body).toBe(204);
}

const known = async (who: Person): Promise<string[]> => {
  const response = await send(who, 'GET', '/v1/people');
  expect(response.statusCode, response.body).toBe(200);
  return response
    .json()
    .items.map((person: { username: string }) => person.username)
    .sort();
};

/** What a caller can tell apart: everything but the id of the request. */
const answer = (response: LightMyRequestResponse) => {
  const { request_id: _, ...problem } = response.json();
  return { status: response.statusCode, ...problem };
};

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
  halcyon = await addPerson(db, home.organizationId, 'Halcyon', 'member');
  built = await productionApp(db);
  send = sender(built.app, home.organizationId);
  withLucia = await newSpace(home.ines);
  withMariana = await newSpace(home.ines);
  await added(home.ines, withLucia, { username: 'lucia' });
  await added(home.ines, withMariana, { username: '  MARIANA ' });
}, 240_000);

afterAll(async () => {
  await built?.app.close();
  await db?.stop();
});

describe('the list of people', () => {
  it('is the caller and whoever shares a space with them', async () => {
    expect(await known(home.ines)).toEqual(['ines', 'lucia', 'mariana']);
    expect(await known(home.lucia)).toEqual(['ines', 'lucia']);
    expect(await known(home.mariana)).toEqual(['ines', 'mariana']);
    expect(await known(halcyon)).toEqual(['halcyon']);
  });

  it('forgets a disabled account, a member who left and a deleted space', async () => {
    const porto = await addPerson(db, home.organizationId, 'Porto', 'member');
    const space = await newSpace(home.lucia);
    await added(home.lucia, space, { username: 'porto' });
    expect(await known(home.lucia)).toEqual(['ines', 'lucia', 'porto']);

    const disable = (disabled: boolean) =>
      send(home.ines, 'PATCH', `/v1/admin/people/${porto.userId}`, { disabled });
    await disable(true);
    expect(await known(home.lucia)).toEqual(['ines', 'lucia']);
    await disable(false);

    await db.migratorPool.query('UPDATE spaces SET deleted_at = now() WHERE id = $1', [space]);
    expect(await known(home.lucia)).toEqual(['ines', 'lucia']);
    await db.migratorPool.query('UPDATE spaces SET deleted_at = NULL WHERE id = $1', [space]);

    await send(home.lucia, 'DELETE', `/v1/spaces/${space}/members/${porto.userId}`);
    expect(await known(home.lucia)).toEqual(['ines', 'lucia']);
  });

  it('keeps two people who share nothing out of everything either can read', async () => {
    for (const [who, other, space] of [
      [home.lucia, home.mariana, withLucia],
      [home.mariana, home.lucia, withMariana],
    ] as const) {
      const listed = [who.personalSpaceId, space].join(',');
      for (const url of [
        '/v1/me',
        '/v1/organizations',
        '/v1/spaces',
        '/v1/people',
        '/v1/agents',
        '/v1/devices',
        `/v1/spaces/${space}/members`,
        `/v1/audit?limit=200&space_ids=${listed}`,
        `/v1/changes?space_ids=${listed}`,
      ]) {
        const response = await send(who, 'GET', url);
        expect(response.statusCode, `${url} ${response.body}`).toBe(200);
        expect(response.body, url).not.toContain(other.userId);
        expect(response.body.toLowerCase(), url).not.toContain(other.username);
      }
    }
  });

  it('answers about a stranger as about nobody, whoever asks by id', async () => {
    const mine = await newSpace(home.lucia);
    const nobody = randomUUID();
    const calls = [
      (id: string) => add(home.lucia, mine, { user_id: id }),
      (id: string) =>
        send(home.lucia, 'PATCH', `/v1/spaces/${mine}/members/${id}`, { role: 'reader' }),
      (id: string) => send(home.lucia, 'DELETE', `/v1/spaces/${mine}/members/${id}`),
      (id: string) => send(home.lucia, 'PATCH', `/v1/admin/people/${id}`, { disabled: true }),
      (id: string) => send(home.lucia, 'POST', `/v1/admin/people/${id}/setup-code`),
    ];
    for (const ask of calls) {
      const stranger = answer(await ask(home.mariana.userId));
      expect(stranger.status).toBeGreaterThanOrEqual(400);
      expect(stranger).toEqual(answer(await ask(nobody)));
    }
    // The owner of the installation is nobody special here.
    const own = await newSpace(home.ines);
    expect(answer(await add(home.ines, own, { user_id: halcyon.userId }))).toEqual(
      answer(await add(home.ines, own, { user_id: nobody })),
    );
    expect((await add(home.ines, own, { user_id: halcyon.userId })).statusCode).toBe(404);
    // Somebody already known from another space is taken by id.
    await added(home.ines, own, { user_id: home.lucia.userId });
  });
});

describe('adding by username', () => {
  it('has one answer for unknown, disabled and another installation', async () => {
    const gone = await addPerson(db, home.organizationId, 'Meridian', 'member');
    await send(home.ines, 'PATCH', `/v1/admin/people/${gone.userId}`, { disabled: true });
    // The seed's Bob belongs to another organization.
    await db.migratorPool.query(`UPDATE users SET username = 'elsewhere' WHERE id = $1`, [
      SEED.bob.userId,
    ]);
    const space = await newSpace(home.mariana);
    const unknown = answer(await add(home.mariana, space, { username: 'nobody-here' }));
    expect(unknown).toMatchObject({ status: 404, detail: 'No such person.' });
    for (const body of [
      { username: 'meridian' },
      { username: 'elsewhere' },
      { username: '   ' },
      { user_id: gone.userId },
      { user_id: SEED.bob.userId },
      { user_id: home.lucia.userId },
    ]) {
      expect(answer(await add(home.mariana, space, body)), JSON.stringify(body)).toEqual(unknown);
    }
  });

  it('takes exactly one of the two', async () => {
    for (const body of [{}, { username: 'lucia', user_id: home.lucia.userId }]) {
      const response = await add(home.ines, withMariana, body);
      expect(response.statusCode, response.body).toBe(400);
    }
    expect(await known(home.mariana)).not.toContain('lucia');
  });

  it('tells whoever may not add nothing about the name', async () => {
    const same = async (who: Person, space: string, status: number) => {
      const real = answer(await add(who, space, { username: 'halcyon' }));
      expect(real.status).toBe(status);
      expect(real).toEqual(answer(await add(who, space, { username: 'nobody-here' })));
    };
    // An editor, somebody outside the space, and the only member of a personal one.
    await same(home.lucia, withLucia, 403);
    await same(halcyon, withLucia, 404);
    await same(home.lucia, home.lucia.personalSpaceId, 409);
  });

  it('is limited for each caller, hit or miss, and by id is not', async () => {
    const guesser = await addPerson(db, home.organizationId, 'Guesser', 'member');
    const space = await newSpace(guesser);
    await added(guesser, space, { username: 'halcyon' });
    for (let i = 1; i < 10; i++) {
      expect((await add(guesser, space, { username: `guess${i}` })).statusCode).toBe(404);
    }
    const refused = await add(guesser, space, { username: 'lucia' });
    expect(refused.statusCode, refused.body).toBe(429);
    expect(refused.json().retry_after_seconds).toBeGreaterThan(0);
    expect(refused.headers['retry-after']).toBe(String(refused.json().retry_after_seconds));

    await added(guesser, await newSpace(guesser), { user_id: halcyon.userId });
    await added(halcyon, await newSpace(halcyon), { username: 'guesser' });
  });
});
