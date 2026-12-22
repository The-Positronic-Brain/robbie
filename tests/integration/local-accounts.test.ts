import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  DEV_ISSUER,
  AdminError,
  initializeInstallation,
  listAdministrators,
  recoverAdministrator,
  SEED,
} from '@robbie-brain/db';
import { RobbieClient, RobbieError, login, setupAccount } from '../../packages/sdk-ts/src/index.js';
import { DevIssuerProvider } from '../../services/brain-api/src/modules/identity/infrastructure/dev-issuer.js';
import { buildApp } from '../../services/brain-api/src/app.js';
import { loadConfig, parseTrustedProxies } from '../../services/brain-api/src/platform/config.js';
import { LocalAccounts } from '../../services/brain-api/src/modules/identity/application/local-accounts.js';
import { slowdownMs } from '../../services/brain-api/src/routes/accounts.js';
import { hashPassword, verifyPassword } from '@robbie-brain/domain';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { PASSWORD, addPerson, createHousehold, type Household } from '../helpers/household.js';
import { DEVICE_SECRET, productionApp, sender, type Send } from '../helpers/production-app.js';

/**
 * Local accounts over HTTP, with no identity provider and no dev issuer (ADR 0026). The rules
 * themselves are tested against the database in tests/rls/local-accounts.test.ts; this is what
 * the API adds: hashing, throttling, uniform refusals, and the command line.
 */

let db: TestDatabase;
let app: FastifyInstance;
let home: Household;
let send: Send;

/** A server of its own, so its rate limiters start empty. */
async function freshApp(): Promise<{ app: FastifyInstance; send: Send }> {
  const built = await productionApp(db);
  return { app: built.app, send: sender(built.app, home.organizationId) };
}

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
  ({ app, send } = await freshApp());
  await app.listen({ host: '127.0.0.1', port: 0 });
}, 240_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

const signIn = (username: string, password: string, using = send) =>
  using(null, 'POST', '/v1/auth/login', { username, password });
const baseUrl = () => {
  const address = app.server.address();
  return `http://127.0.0.1:${typeof address === 'object' ? address!.port : 0}`;
};

describe('signing in', () => {
  it('gives a client everything it needs, whatever the case of the name', async () => {
    const response = await signIn('LUCIA', PASSWORD);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const session = response.json();
    expect(session).toMatchObject({
      token_type: 'Bearer',
      user: { id: home.lucia.userId, username: 'lucia', display_name: 'Lucia' },
      organization_id: home.organizationId,
      organizations: [{ id: home.organizationId, role: 'member' }],
    });
    const me = await send({ token: session.access_token }, 'GET', '/v1/me');
    expect(me.statusCode).toBe(200);
    expect(me.json().spaces).toMatchObject([{ kind: 'personal', role: 'owner' }]);
    expect(response.body).not.toContain('scrypt');
  });

  it('refuses a wrong password, an unknown name and a disabled account in the same words', async () => {
    const gone = await addPerson(db, home.organizationId, 'Gone', 'member');
    await send(home.ines, 'PATCH', `/v1/admin/people/${gone.userId}`, { disabled: true });
    const answers = [];
    for (const [username, password] of [
      ['lucia', 'not her passphrase'],
      ['nobody-here', PASSWORD],
      ['gone', PASSWORD],
    ] as const) {
      const response = await signIn(username, password);
      expect(response.statusCode).toBe(401);
      const { request_id: _, ...problem } = response.json();
      answers.push(problem);
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[2]).toEqual(answers[0]);
  });

  it('does the same work whatever is wrong', async () => {
    const off = await addPerson(db, home.organizationId, 'Off', 'member');
    await send(home.ines, 'PATCH', `/v1/admin/people/${off.userId}`, { disabled: true });
    await send(home.ines, 'POST', '/v1/admin/people', { display_name: 'New', username: 'unset' });

    // Which hashes are computed and at what cost, and not how long a busy machine takes.
    const hashed: string[] = [];
    const verified: string[] = [];
    const cost = (stored: string) => stored.split('$').slice(0, 4).join('$');
    const accounts = new LocalAccounts(db.appPool, {
      hash: async (password) => {
        const stored = await hashPassword(password);
        hashed.push(cost(stored));
        return stored;
      },
      verify: (password, stored) => {
        verified.push(cost(stored));
        return verifyPassword(password, stored);
      },
    });
    const work = async (username: string, password: string) => {
      const before = [hashed.length, verified.length] as const;
      const session = await accounts.login(username, password);
      return {
        signedIn: session !== null,
        hashed: hashed.slice(before[0]),
        verified: verified.slice(before[1]),
      };
    };
    await work('warm-up', PASSWORD); // Makes the decoy, once.
    const one = { hashed: [], verified: [cost(await hashPassword('x'))] };
    expect(await work('lucia', PASSWORD)).toEqual({ signedIn: true, ...one });
    for (const [username, password] of [
      ['lucia', 'not her passphrase'],
      ['nobody-here', PASSWORD],
      ['off', PASSWORD],
      ['unset', PASSWORD],
    ] as const) {
      expect(await work(username, password), username).toEqual({ signedIn: false, ...one });
    }
  });

  /** From an address of its own, optionally through a proxy, as an inject. */
  const attemptOn =
    (own: FastifyInstance) =>
    (username: string, password: string, remoteAddress: string, forwardedFor?: string) =>
      own.inject({
        method: 'POST',
        url: '/v1/auth/login',
        remoteAddress,
        headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
        payload: { username, password },
      });

  it('is throttled for one name from one address, and its owner still gets in', async () => {
    const { app: own } = await freshApp();
    const attempt = attemptOn(own);
    for (let i = 0; i < 9; i++) {
      expect((await attempt('mariana', 'wrong', '10.0.0.1')).statusCode).toBe(401);
    }
    // A success clears it.
    expect((await attempt('mariana', PASSWORD, '10.0.0.1')).statusCode).toBe(200);
    for (let i = 0; i < 10; i++) {
      expect((await attempt('mariana', 'wrong', '10.0.0.1')).statusCode).toBe(401);
    }
    const refused = await attempt('mariana', PASSWORD, '10.0.0.1');
    expect(refused.statusCode).toBe(429);
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect((await attempt('lucia', PASSWORD, '10.0.0.1')).statusCode).toBe(200);
    expect((await attempt('mariana', PASSWORD, '10.0.0.2')).statusCode).toBe(200);
    await own.close();
  });

  it('is slowed, and not refused, once a name is guessed at from many addresses', async () => {
    expect([50, 51, 60, 61, 91, 5000].map(slowdownMs)).toEqual([0, 1000, 1000, 2000, 5000, 5000]);
    const { app: own } = await freshApp();
    const attempt = attemptOn(own);
    for (let i = 0; i < 50; i += 10) {
      await Promise.all(
        Array.from({ length: 10 }, (_, n) => attempt('mariana', 'wrong', `10.0.1.${i + n}`)),
      );
    }
    const from = performance.now();
    expect((await attempt('mariana', PASSWORD, '10.0.0.2')).statusCode).toBe(200);
    expect(performance.now() - from).toBeGreaterThan(990);
    await own.close();
  });

  it('turns people away while too many wait, without counting it against them', async () => {
    // Fill the line from elsewhere, and join only once somebody has been turned away.
    let full: () => void;
    const lineIsFull = new Promise<void>((resolve) => (full = resolve));
    const { app: other } = await freshApp();
    const elsewhere = attemptOn(other);
    const crowd = Array.from({ length: 60 }, async (_, n) => {
      const response = await elsewhere(`x${n}`, 'wrong', `10.0.2.${n}`);
      if (response.statusCode === 503) full();
      return response;
    });
    await lineIsFull;
    const mine = await Promise.all(
      Array.from({ length: 10 }, () => elsewhere('lucia', 'wrong', '10.0.0.3')),
    );
    const turnedAway = [...(await Promise.all(crowd)), ...mine].filter(
      (response) => response.statusCode === 503,
    );
    for (const response of turnedAway) expect(response.headers['retry-after']).toBe('5');
    // Ten tries spent this address's budget for the name, less the ones nobody looked at.
    const wrong = mine.filter((response) => response.statusCode === 401).length;
    expect(wrong).toBeLessThan(10);
    expect((await elsewhere('lucia', PASSWORD, '10.0.0.3')).statusCode).toBe(200);
    await other.close();
  });

  it('is throttled by address, across names and setup codes together', async () => {
    const { app: own, send: ask } = await freshApp();
    for (let i = 0; i < 29; i++) await signIn(`guess-${i}`, 'x', ask);
    const setup = () =>
      ask(null, 'POST', '/v1/auth/setup', { code: 'AAAAA-AAAAA', password: PASSWORD });
    expect((await setup()).statusCode).toBe(401);
    expect((await setup()).statusCode).toBe(429);
    expect((await signIn('lucia', PASSWORD, ask)).statusCode).toBe(429);
    await own.close();
  });

  it('counts the address behind a trusted proxy, and believes nobody else', async () => {
    const proxy = '172.30.250.6';
    const { app: own } = await productionApp(db, { trustedProxies: [proxy] });
    const attempt = attemptOn(own);
    /** What nginx sends with $proxy_add_x_forwarded_for: what it was given, then who gave it. */
    const viaProxy = (client: string, claimed?: string) =>
      attempt('lucia', PASSWORD, proxy, claimed ? `${claimed}, ${client}` : client);
    for (let i = 0; i < 30; i++) expect((await viaProxy('192.0.2.1')).statusCode).toBe(200);
    expect((await viaProxy('192.0.2.1')).statusCode).toBe(429);
    // Somebody else behind the same proxy has a budget of their own.
    expect((await viaProxy('192.0.2.2')).statusCode).toBe(200);
    // Claiming to be somebody else through it changes nothing.
    expect((await viaProxy('192.0.2.1', '192.0.2.77')).statusCode).toBe(429);
    // And so does claiming it directly, from an address that is not the proxy's.
    for (let i = 0; i < 30; i++) {
      const direct = await attempt('lucia', PASSWORD, '192.0.2.9', `192.0.2.${100 + i}`);
      expect(direct.statusCode).toBe(200);
    }
    expect((await attempt('lucia', PASSWORD, '192.0.2.9', '192.0.2.200')).statusCode).toBe(429);
    await own.close();

    // With none configured the header is ignored from everybody, the proxy's address included.
    const { app: plain } = await productionApp(db);
    const bare = attemptOn(plain);
    for (let i = 0; i < 30; i++) await bare('lucia', PASSWORD, proxy, `192.0.2.${i}`);
    expect((await bare('lucia', PASSWORD, proxy, '192.0.2.99')).statusCode).toBe(429);
    await plain.close();
  });
});

describe('a new person', () => {
  it('is created by the administrator and chooses their own password', async () => {
    const created = await send(home.ines, 'POST', '/v1/admin/people', {
      display_name: 'Newcomer',
      username: 'newcomer',
    });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.headers['cache-control']).toBe('no-store');
    const { setup_code: code, user_id: userId } = created.json();
    // Not one word about the space that was made for them.
    expect(Object.keys(created.json()).sort()).toEqual(['expires_at', 'setup_code', 'user_id']);
    expect((await signIn('newcomer', PASSWORD)).statusCode).toBe(401);

    const short = await send(null, 'POST', '/v1/auth/setup', { code, password: 'eleven char' });
    expect(short.statusCode).toBe(400);
    const set = await send(null, 'POST', '/v1/auth/setup', {
      code: code.toLowerCase().replaceAll('-', ' '),
      password: PASSWORD,
    });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().user.id).toBe(userId);
    const again = await send(null, 'POST', '/v1/auth/setup', { code, password: PASSWORD });
    expect(again.statusCode).toBe(401);
    expect((await signIn('newcomer', PASSWORD)).statusCode).toBe(200);

    const listed = await send(home.ines, 'GET', '/v1/admin/people');
    const row = listed.json().items.find((p: { id: string }) => p.id === userId);
    expect(row).toMatchObject({ role: 'member', has_password: true, disabled_at: null });
    expect(listed.body).not.toMatch(/space|scrypt/);
  });

  it('is not created twice, nor by somebody without the authority', async () => {
    const body = { display_name: 'Copy', username: 'Lucia' };
    expect((await send(home.ines, 'POST', '/v1/admin/people', body)).statusCode).toBe(409);
    const other = { display_name: 'Copy', username: 'copy', role: 'owner' };
    expect((await send(home.lucia, 'POST', '/v1/admin/people', other)).statusCode).toBe(403);
    expect((await send(home.lucia, 'GET', '/v1/admin/people')).statusCode).toBe(403);
    const people = await send(home.lucia, 'GET', '/v1/people');
    expect(people.statusCode).toBe(200);
    for (const person of people.json().items) {
      expect(Object.keys(person).sort()).toEqual(['display_name', 'id', 'username']);
    }
  });

  it('is not administered from a paired phone, even the administrator’s own', async () => {
    const device = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO devices (user_id, name, platform, public_key, key_algorithm)
       VALUES ($1, 'phone', 'mobile', 'k', 'ecdsa-p256') RETURNING id`,
      [home.ines.userId],
    );
    const built = await productionApp(db);
    const phone = {
      token: await built.deviceSessions!.issue({
        deviceId: device.rows[0]!.id,
        userId: home.ines.userId,
      }),
    };
    await built.app.close();
    expect((await send(phone, 'GET', '/v1/me')).statusCode).toBe(200);
    for (const [method, url, body] of [
      ['GET', '/v1/admin/people'],
      ['POST', '/v1/admin/people', { display_name: 'x', username: 'xx' }],
      ['PATCH', `/v1/admin/people/${home.lucia.userId}`, { disabled: true }],
      ['POST', `/v1/admin/people/${home.lucia.userId}/setup-code`],
    ] as const) {
      expect((await send(phone, method, url, body)).statusCode, url).toBe(403);
    }
    // Signing out is for the session that asks, and a phone has none.
    expect((await send(phone, 'POST', '/v1/auth/logout')).statusCode).toBe(403);
  });
});

describe('changing a password', () => {
  it('needs the current one, keeps this session and ends the others', async () => {
    const who = await addPerson(db, home.organizationId, 'Changer', 'member');
    const other = { token: (await signIn('changer', PASSWORD)).json().access_token as string };
    const change = (current: string) =>
      send(who, 'POST', '/v1/auth/password', {
        current_password: current,
        new_password: 'another fine passphrase',
      });
    expect((await change('not it')).statusCode).toBe(403);
    expect((await send(other, 'GET', '/v1/me')).statusCode).toBe(200);
    expect((await change(PASSWORD)).statusCode).toBe(204);
    expect((await send(who, 'GET', '/v1/me')).statusCode).toBe(200);
    expect((await send(other, 'GET', '/v1/me')).statusCode).toBe(401);
    expect((await signIn('changer', PASSWORD)).statusCode).toBe(401);
    expect((await signIn('changer', 'another fine passphrase')).statusCode).toBe(200);
  });

  it('is throttled, so an open browser is not a place to guess from', async () => {
    const who = await addPerson(db, home.organizationId, 'Guessed', 'member');
    const guess = () =>
      send(who, 'POST', '/v1/auth/password', {
        current_password: 'guess',
        new_password: 'another fine passphrase',
      });
    for (let i = 0; i < 10; i++) expect((await guess()).statusCode).toBe(403);
    expect((await guess()).statusCode).toBe(429);
  });

  it('by setup code signs out every browser at once', async () => {
    const who = await addPerson(db, home.organizationId, 'Resetter', 'member');
    const issued = await send(home.ines, 'POST', `/v1/admin/people/${who.userId}/setup-code`);
    expect(issued.statusCode, issued.body).toBe(201);
    expect((await send(who, 'GET', '/v1/me')).statusCode).toBe(200);
    const used = await send(null, 'POST', '/v1/auth/setup', {
      code: issued.json().setup_code,
      password: 'a third fine passphrase',
    });
    expect(used.statusCode).toBe(200);
    expect((await send(who, 'GET', '/v1/me')).statusCode).toBe(401);
  });
});

describe('production', () => {
  it('starts with neither a provider nor the dev issuer, and accepts no token of theirs', async () => {
    const forged = await new DevIssuerProvider({
      issuer: DEV_ISSUER,
      audience: 'robbie-brain-api',
      secret: DEVICE_SECRET,
    }).issue({ subject: 'alice' });
    const response = await app.inject({
      url: '/v1/me',
      headers: {
        authorization: `Bearer ${forged}`,
        'x-robbie-organization': SEED.alice.organizationId,
      },
    });
    expect(response.statusCode).toBe(401);
  });

  it('still refuses to start with the dev issuer', () => {
    const saved = { ...process.env };
    try {
      process.env.NODE_ENV = 'production';
      process.env.ROBBIE_DEV_ISSUER_SECRET = 'a-development-secret-value';
      expect(() => loadConfig()).toThrow(/ROBBIE_DEV_ISSUER_SECRET/);
      // As Docker Compose passes a variable that is not set.
      process.env.ROBBIE_DEV_ISSUER_SECRET = '';
      expect(loadConfig().devIssuerSecret).toBeNull();
    } finally {
      process.env = saved;
    }
  });

  it('takes addresses for trusted proxies, and nothing that means everybody', () => {
    expect(parseTrustedProxies(undefined)).toEqual([]);
    expect(parseTrustedProxies('')).toEqual([]);
    expect(parseTrustedProxies('172.30.250.6, 10.1.0.0/16,fd00::1')).toEqual([
      '172.30.250.6',
      '10.1.0.0/16',
      'fd00::1',
    ]);
    for (const value of [
      'true',
      '*',
      '1',
      'web',
      '0.0.0.0/0',
      '::/0',
      '10.0.0.0/',
      '10.0.0.1/33',
    ]) {
      expect(() => parseTrustedProxies(value), value).toThrow(/ROBBIE_TRUSTED_PROXIES/);
    }
  });

  it('refuses a provider that calls itself by the name local accounts use', async () => {
    const config = { ...loadConfig(), logLevel: 'silent', devIssuerSecret: null };
    const impostor = { issuer: 'urn:robbie:local', verify: () => Promise.reject(new Error()) };
    await expect(
      buildApp({ config, pool: db.appPool, identityProvider: impostor }),
    ).rejects.toThrow(/reserved issuer/);
  });

  it('does not take a worker’s development token for a person', async () => {
    const issuer = new DevIssuerProvider({
      issuer: DEV_ISSUER,
      audience: 'robbie-brain-api',
      secret: DEVICE_SECRET,
    });
    const config = {
      ...loadConfig(),
      logLevel: 'silent',
      oidcIssuer: DEV_ISSUER,
      oidcAudience: 'robbie-brain-api',
      devIssuerSecret: DEVICE_SECRET,
    };
    const { app: dev } = await buildApp({ config, pool: db.appPool });
    const { access_token: token } = (
      await dev.inject({
        method: 'POST',
        url: '/v1/auth/token',
        payload: {
          grant_type: 'client_credentials',
          client_id: 'alice-agent',
          client_secret: 'dev-worker-secret-change-me',
        },
      })
    ).json();
    await expect(issuer.verify(token)).rejects.toThrow();
    await dev.close();
  });
});

describe('the SDK', () => {
  it('sets up, signs in, shares a space and administers', async () => {
    const admin = await login({ baseUrl: baseUrl() }, { username: 'ines', password: PASSWORD });
    const as = (token: string) =>
      new RobbieClient({ baseUrl: baseUrl(), token, organizationId: home.organizationId });
    const ines = as(admin.access_token);
    const { setup_code: code, user_id: userId } = await ines.createPerson({
      display_name: 'Through the SDK',
      username: 'sdk-person',
    });
    const session = await setupAccount({ baseUrl: baseUrl() }, { code, password: PASSWORD });
    const person = as(session.access_token);

    const space = await person.createSpace({ name: 'Porto', kind: 'project' });
    await person.addSpaceMember(space.id, { username: 'mariana', role: 'reader' });
    expect((await person.people()).items.map((p) => p.username).sort()).toEqual([
      'mariana',
      'sdk-person',
    ]);
    await person.setSpaceMemberRole(space.id, home.mariana.userId, 'owner');
    expect((await person.renameSpace(space.id, 'Porto 2027')).name).toBe('Porto 2027');
    expect((await person.spaceMembers(space.id)).items.map((m) => m.role)).toEqual([
      'owner',
      'owner',
    ]);
    await person.leaveSpace(space.id);
    // Nothing is shared with them any more, so only their username reaches them.
    await as(home.mariana.token).addSpaceMember(space.id, {
      username: 'sdk-person',
      role: 'reader',
    });
    await as(home.mariana.token).removeSpaceMember(space.id, userId);
    expect((await person.people()).items.map((p) => p.id)).toEqual([userId]);
    await person.changePassword({
      current_password: PASSWORD,
      new_password: 'yet another passphrase',
    });

    await ines.updatePerson(userId, { role: 'guest', display_name: 'Renamed' });
    expect((await ines.managedPeople()).items.find((p) => p.id === userId)).toMatchObject({
      role: 'guest',
      display_name: 'Renamed',
    });
    await expect(person.createSpace({ name: 'x', kind: 'home' })).rejects.toBeInstanceOf(
      RobbieError,
    );
    expect((await ines.issueSetupCode(userId)).user_id).toBe(userId);
    await person.logout();
    await expect(person.me()).rejects.toMatchObject({ status: 401 });
  });
});

describe('pnpm admin:init and admin:recover', () => {
  it('make one administrator, once, who can sign in', async () => {
    const own = await startTestDatabase();
    try {
      const input = { organization: 'Meridian', displayName: 'Ines', username: 'Ines' };
      const results = await Promise.allSettled([
        initializeInstallation(own.migratorPool, input),
        initializeInstallation(own.migratorPool, { ...input, username: 'mariana' }),
      ]);
      const made = results.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []));
      expect(made).toHaveLength(1);
      const first = made[0]!;
      await expect(initializeInstallation(own.migratorPool, input)).rejects.toThrow(AdminError);

      const { app: server } = await productionApp(own);
      const ask = sender(server, first.organizationId);
      const set = await ask(null, 'POST', '/v1/auth/setup', {
        code: first.setupCode,
        password: PASSWORD,
      });
      expect(set.statusCode, set.body).toBe(200);
      const me = await ask({ token: set.json().access_token }, 'GET', '/v1/me');
      expect(me.json()).toMatchObject({
        organizations: [{ role: 'owner', name: 'Meridian' }],
        spaces: [{ kind: 'personal', role: 'owner' }],
      });
      const worker = await ask(null, 'POST', '/v1/auth/token', {
        grant_type: 'client_credentials',
        client_id: first.workerClientId,
        client_secret: first.workerClientSecret,
      });
      expect(worker.statusCode, worker.body).toBe(200);
      const grants = await own.migratorPool.query(
        `SELECT has_space_permission_sp(sp.id, $1, 'write') AS ok
           FROM service_principals sp WHERE sp.client_id = $2`,
        [me.json().spaces[0].id, first.workerClientId],
      );
      expect(grants.rows).toEqual([{ ok: true }]);

      const recovered = await recoverAdministrator(own.migratorPool, { username: first.username });
      const reset = await ask(null, 'POST', '/v1/auth/setup', {
        code: recovered.setupCode,
        password: 'a recovered passphrase',
      });
      expect(reset.statusCode).toBe(200);

      // Somebody who administered before there were local accounts keeps what they had.
      expect(await listAdministrators(own.migratorPool)).toHaveLength(3);
      const { userId } = SEED.alice;
      await expect(recoverAdministrator(own.migratorPool, { userId })).rejects.toThrow(
        /--username/,
      );
      const given = await recoverAdministrator(own.migratorPool, {
        userId,
        newUsername: 'Alice',
      });
      const alice = await ask(null, 'POST', '/v1/auth/setup', {
        code: given.setupCode,
        password: PASSWORD,
      });
      expect(alice.json()).toMatchObject({
        user: { id: userId, username: 'alice' },
        organization_id: SEED.alice.organizationId,
      });
      await expect(
        recoverAdministrator(own.migratorPool, { userId: randomUUID() }),
      ).rejects.toThrow(AdminError);
      await server.close();
    } finally {
      await own.stop();
    }
  });

  it('run from the command line, print the code once and say why they refuse', async () => {
    const own = await startTestDatabase();
    const container = own.container;
    const { user, password, database } = own.migratorPool.options;
    const run = (...args: string[]) =>
      promisify(execFile)(
        process.execPath,
        ['--import', 'tsx', 'packages/db/src/admin-cli.ts', ...args],
        {
          env: {
            PATH: process.env.PATH,
            ROBBIE_MIGRATOR_DATABASE_URL:
              own.migratorPool.options.connectionString ??
              `postgres://${user}:${String(password)}@${container.getHost()}:${container.getMappedPort(5432)}/${database}`,
          },
        },
      );
    try {
      const init = ['init', '--organization', 'Meridian', '--name', 'Ines', '--username', 'ines'];
      const { stdout } = await run(...init);
      expect(stdout).toMatch(/Setup code: +\S+/);
      expect(stdout).toMatch(/ROBBIE_WORKER_CLIENT_SECRET=\S{40,}/);
      await expect(run(...init)).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining('already has a local administrator'),
      });
      expect((await run('recover')).stdout).toContain('ines  Ines  owner of Meridian');
      const again = await run('recover', '--username', 'ines');
      expect(again.stdout).toMatch(/Setup code: +\S+/);
      await expect(run('init')).rejects.toMatchObject({
        stderr: expect.stringContaining('Usage:'),
      });
    } finally {
      await own.stop();
    }
  });
});
