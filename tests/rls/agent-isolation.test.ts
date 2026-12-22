import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import { generateAgentToken, hashSessionToken } from '@robbie-brain/domain';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { call, createHousehold, type Household, type Person } from '../helpers/household.js';
import { addSpace } from '../helpers/spaces.js';

/**
 * What an agent reaches (ADR 0029), asked of the database itself: direct SQL as `robbie_app` with
 * the agent's context, naming every space there is.
 */

let db: TestDatabase;
let home: Household;
let lucia: Person;
let mariana: Person;
/** Lucia's and Mariana's; and Lucia's, which none of her agents is given unless a test says so. */
let shared: string;
let other: string;
/** Lucia's agent: writes in the shared space and reads her personal one. */
let agent: string;

const query = async <T extends object>(sql: string, params: unknown[] = []) =>
  (await db.migratorPool.query<T>(sql, params)).rows;

async function make(who: Person, spaces: [string, 'read' | 'write'][]): Promise<string> {
  const rows = await call<{ id: string }>(
    db,
    home.organizationId,
    who.userId,
    'SELECT create_agent($1, $2, NULL, $3::uuid[], $4::text[]) AS id',
    [
      'Planner',
      hashSessionToken(generateAgentToken()),
      spaces.map(([id]) => id),
      spaces.map(([, permission]) => permission),
    ],
  );
  return rows[0]!.id;
}

const asAgent = <T>(id: string, work: (client: TenantClient) => Promise<T>): Promise<T> =>
  withTenantTransaction(
    db.appPool,
    {
      userId: null,
      servicePrincipalId: id,
      organizationId: home.organizationId,
      spaceIds: [
        shared,
        other,
        lucia.personalSpaceId,
        mariana.personalSpaceId,
        home.ines.personalSpaceId,
      ],
    },
    work,
  );

/** The spaces whose claims it reads. */
const reads = (id: string) =>
  asAgent(
    id,
    async (client) =>
      new Set(
        (await client.query<{ space_id: string }>('SELECT space_id FROM claims')).rows.map(
          (row) => row.space_id,
        ),
      ),
  );
const writes = async (id: string, space: string): Promise<boolean> =>
  asAgent(id, (client) =>
    client.query(
      `INSERT INTO claims (organization_id, space_id, statement, created_by_sp)
       VALUES ($1, $2, 'Halcyon', $3)`,
      [home.organizationId, space, id],
    ),
  ).then(
    () => true,
    (error: Error) => {
      expect(error.message).toMatch(/row-level security/);
      return false;
    },
  );

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
  ({ lucia, mariana } = home);
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

beforeEach(async () => {
  [shared, other] = (await Promise.all(
    [0, 1].map(() =>
      addSpace(db.migratorPool, {
        organizationId: home.organizationId,
        ownerId: lucia.userId,
        slug: `porto-${randomUUID()}`,
      }),
    ),
  )) as [string, string];
  await query(`INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, 'editor')`, [
    shared,
    mariana.userId,
  ]);
  for (const space of [
    shared,
    other,
    lucia.personalSpaceId,
    mariana.personalSpaceId,
    home.ines.personalSpaceId,
  ]) {
    await query(
      `INSERT INTO claims (organization_id, space_id, statement) VALUES ($1, $2, 'Here.')`,
      [home.organizationId, space],
    );
  }
  agent = await make(lucia, [
    [shared, 'write'],
    [lucia.personalSpaceId, 'read'],
  ]);
});

describe('an agent', () => {
  it('reads what it was given and nothing else, of its person or of anybody', async () => {
    expect(await reads(agent)).toEqual(new Set([shared, lucia.personalSpaceId]));
    const theirs = await make(mariana, [[shared, 'read']]);
    expect(await reads(theirs)).toEqual(new Set([shared]));
  });

  it('writes only where it was given that', async () => {
    expect(await writes(agent, shared)).toBe(true);
    for (const space of [lucia.personalSpaceId, other, mariana.personalSpaceId]) {
      expect(await writes(agent, space)).toBe(false);
    }
  });

  it('has the lower of its grant and what its person has now', async () => {
    const theirs = await make(mariana, [
      [shared, 'write'],
      [mariana.personalSpaceId, 'read'],
    ]);
    expect(await writes(theirs, shared)).toBe(true);
    const role = (name: string) =>
      query('UPDATE space_memberships SET role = $3 WHERE space_id = $1 AND user_id = $2', [
        shared,
        mariana.userId,
        name,
      ]);
    await role('reader');
    expect(await writes(theirs, shared)).toBe(false);
    expect((await reads(theirs)).has(shared)).toBe(true);
    // A grant is a ceiling: more for the person is not more for the agent.
    const reader = await make(mariana, [[shared, 'read']]);
    await role('editor');
    expect(await writes(reader, shared)).toBe(false);

    await query('DELETE FROM space_memberships WHERE space_id = $1 AND user_id = $2', [
      shared,
      mariana.userId,
    ]);
    expect(await reads(theirs)).toEqual(new Set([mariana.personalSpaceId]));
    await query('UPDATE users SET disabled_at = now() WHERE id = $1', [mariana.userId]);
    expect(await reads(theirs)).toEqual(new Set());
    await query('UPDATE users SET disabled_at = NULL WHERE id = $1', [mariana.userId]);
    expect((await reads(theirs)).size).toBe(1);
  });

  it('has nothing once its person leaves the organization, or it is revoked', async () => {
    const theirs = await make(mariana, [[shared, 'write']]);
    const [membership] = await query<{ role: string }>(
      'DELETE FROM organization_memberships WHERE user_id = $1 RETURNING role',
      [mariana.userId],
    );
    expect(await reads(theirs)).toEqual(new Set());
    expect(await writes(theirs, shared)).toBe(false);
    await query(
      'INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, $3)',
      [home.organizationId, mariana.userId, membership!.role],
    );
    await call(db, home.organizationId, lucia.userId, 'SELECT revoke_agent($1)', [agent]);
    expect(await reads(agent)).toEqual(new Set());
  });

  it('is not brought back by its person coming back, however they went', async () => {
    const theirs = await make(mariana, [
      [shared, 'write'],
      [mariana.personalSpaceId, 'read'],
    ]);
    const hers = await reads(agent);
    const join = () =>
      query(`INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, 'editor')`, [
        shared,
        mariana.userId,
      ]);
    // Direct SQL, one transaction, as the repair in docs/people-and-spaces.md does it.
    await query(
      'BEGIN; DELETE FROM space_memberships WHERE space_id = ' +
        `'${shared}' AND user_id = '${mariana.userId}'; COMMIT`,
    );
    await join();
    expect(await reads(theirs)).toEqual(new Set([mariana.personalSpaceId]));
    expect(await reads(agent)).toEqual(hers);

    // The organization, with the memberships of its spaces left as they were.
    const again = await make(mariana, [[shared, 'write']]);
    const [membership] = await query<{ role: string }>(
      'DELETE FROM organization_memberships WHERE user_id = $1 RETURNING role',
      [mariana.userId],
    );
    await query(
      'INSERT INTO organization_memberships (organization_id, user_id, role) VALUES ($1, $2, $3)',
      [home.organizationId, mariana.userId, membership!.role],
    );
    expect(await reads(again)).toEqual(new Set());
    expect(await reads(theirs)).toEqual(new Set());
    expect(await reads(agent)).toEqual(hers);
  });

  it('goes with a person who was in the space by a grant and leaves it', async () => {
    const admit = () =>
      query(
        `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                             granted_by)
         VALUES ($1, $2, 'user', $3, 'write', $4)`,
        [home.organizationId, other, mariana.userId, lucia.userId],
      );
    await admit();
    const theirs = await make(mariana, [[other, 'write']]);
    expect(await reads(theirs)).toEqual(new Set([other]));
    await call(db, home.organizationId, mariana.userId, 'SELECT leave_space($1)', [other]);
    await admit();
    expect(await reads(theirs)).toEqual(new Set());
  });

  it('is not given a space its person is being taken out of at that moment', async () => {
    const leaving = await db.migratorPool.connect();
    try {
      await leaving.query('BEGIN');
      await leaving.query('DELETE FROM space_memberships WHERE space_id = $1 AND user_id = $2', [
        shared,
        mariana.userId,
      ]);
      const made = make(mariana, [[shared, 'write']]).then(
        () => 'made',
        (error: Error) => error.message,
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      await leaving.query('COMMIT');
      expect(await made).toMatch(/No such space/);
    } finally {
      leaving.release();
    }
  });

  it('does not stand in the way of deleting the space or the organization', async () => {
    await query('DELETE FROM spaces WHERE id = $1', [other]);
    await query('DELETE FROM spaces WHERE id = $1', [shared]);
    expect(await query('SELECT 1 FROM grants WHERE space_id = $1', [shared])).toEqual([]);

    const [org] = await query<{ id: string }>(
      `INSERT INTO organizations (name, slug, kind) VALUES ('Halcyon', $1, 'shared') RETURNING id`,
      [`halcyon-${randomUUID()}`],
    );
    await query(
      `INSERT INTO organization_memberships (organization_id, user_id, role)
       VALUES ($1, $2, 'owner')`,
      [org!.id, lucia.userId],
    );
    const space = await addSpace(db.migratorPool, {
      organizationId: org!.id,
      ownerId: lucia.userId,
      slug: 'porto',
    });
    await call(
      db,
      org!.id,
      lucia.userId,
      `SELECT create_agent('Planner', $1, NULL, $2::uuid[], '{write}')`,
      [hashSessionToken(generateAgentToken()), [space]],
    );
    await query('DELETE FROM organizations WHERE id = $1', [org!.id]);
    expect(
      await query('SELECT 1 FROM service_principals WHERE organization_id = $1', [org!.id]),
    ).toEqual([]);
  });

  it('gets nothing from a grant somebody else writes for it', async () => {
    const grant = (by: string, permission: string) =>
      query(
        `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                             granted_by)
         VALUES ($1, $2, 'service_principal', $3, $4, $5)`,
        [home.organizationId, mariana.personalSpaceId, agent, permission, by],
      );
    await expect(grant(mariana.userId, 'read')).rejects.toThrow(/only its person/);
    await expect(grant(lucia.userId, 'admin')).rejects.toThrow(/only its person/);
    // Hers to write, and worth nothing: she cannot open that space either.
    await grant(lucia.userId, 'write');
    expect(await reads(agent)).toEqual(new Set([shared, lucia.personalSpaceId]));
  });

  it('cannot become somebody else’s', async () => {
    await expect(
      query('UPDATE service_principals SET acts_for = $2 WHERE id = $1', [agent, mariana.userId]),
    ).rejects.toThrow(/change hands/);
    await expect(
      query(`UPDATE service_principals SET kind = 'worker' WHERE id = $1`, [agent]),
    ).rejects.toThrow(/change hands/);
  });
});

describe('other people', () => {
  const visible = (who: Person) =>
    call<{ id: string }>(
      db,
      home.organizationId,
      who.userId,
      `SELECT id FROM service_principals WHERE kind = 'agent' AND id = $1`,
      [agent],
    );
  const author = async (who: Person, id: string, spaces: string[]) =>
    withTenantTransaction(
      db.appPool,
      { userId: who.userId, organizationId: home.organizationId, spaceIds: spaces },
      async (client) =>
        (await client.query<{ a: unknown }>('SELECT agent_author($1) AS a', [id])).rows[0]!.a,
    );

  it('do not see that she has one, administrators included', async () => {
    expect(await visible(lucia)).toHaveLength(1);
    expect(await visible(mariana)).toEqual([]);
    expect(await visible(home.ines)).toEqual([]);
    expect(
      await call(
        db,
        home.organizationId,
        home.ines.userId,
        `SELECT 1 FROM audit_entries WHERE action LIKE 'agent.%'`,
      ),
    ).toEqual([]);
  });

  it('learn who an agent is only in a space they share with it', async () => {
    const said = {
      id: agent,
      name: 'Planner',
      acts_for: { id: lucia.userId, display_name: 'Lucia' },
    };
    expect(await author(mariana, agent, [shared])).toEqual(said);
    expect(await author(home.ines, agent, [shared])).toBeNull();
    const secret = await make(lucia, [[lucia.personalSpaceId, 'write']]);
    expect(await author(mariana, secret, [shared, lucia.personalSpaceId])).toBeNull();
    expect(await author(lucia, home.workerId, [shared])).toBeNull();
  });

  it('cannot read what a token is stored as', async () => {
    for (const column of ['token_hash', 'acts_for', 'token_expires_at']) {
      await expect(
        call(db, home.organizationId, lucia.userId, `SELECT ${column} FROM service_principals`),
      ).rejects.toThrow(/permission denied/);
    }
    const internals = [
      `app_end_agent('${agent}')`,
      `app_lock_agent('${agent}')`,
      `app_set_agent_spaces('${agent}', '{}', '{}')`,
    ];
    for (const internal of internals) {
      await expect(db.appPool.query(`SELECT ${internal}`)).rejects.toThrow(/permission denied/);
    }
    for (const outward of [
      `resolve_agent_token('x')`,
      'list_agents()',
      `agent_author('${agent}')`,
    ]) {
      await expect(db.workerPool.query(`SELECT ${outward}`)).rejects.toThrow(/permission denied/);
    }
  });
});
