import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  generateSessionToken,
  generateSetupCode,
  hashSessionToken,
  hashSetupCode,
} from '@robbie-brain/domain';
import { withTenantTransaction } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import {
  OUTSIDER,
  addPerson,
  as,
  call,
  createHousehold,
  type Household,
  type Person,
} from '../helpers/household.js';
import { addSpace } from '../helpers/spaces.js';

/**
 * ADR 0026 in the database: who reaches a space, who administers whom, and what no sequence of
 * calls may leave behind. Everything runs as robbie_app through the functions the API uses.
 */

let db: TestDatabase;
let home: Household;

beforeAll(async () => {
  db = await startTestDatabase();
  home = await createHousehold(db);
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const run = (who: Person, sql: string, params: unknown[] = []) =>
  call(db, home.organizationId, who.userId, sql, params);
const spacesOf = async (who: Person) =>
  (
    await run(who, 'SELECT id FROM list_user_spaces($1, $2)', [who.userId, home.organizationId])
  ).map((row) => row.id as string);
const sharedSpace = async (owner: Person, name = 'Porto') =>
  (await run(owner, `SELECT create_space($1, 'project') AS id`, [name]))[0]!.id as string;
const newPerson = (() => {
  let n = 0;
  return (role = 'member') => addPerson(db, home.organizationId, `person${++n}`, role);
})();
/** Settles two racing calls into how many succeeded. */
const race = async (...attempts: Promise<unknown>[]) =>
  (await Promise.allSettled(attempts)).filter((r) => r.status === 'fulfilled').length;
const owners = async (spaceId: string) =>
  (
    await db.migratorPool.query(
      `SELECT count(*)::int AS n FROM space_memberships WHERE space_id = $1 AND role = 'owner'`,
      [spaceId],
    )
  ).rows[0].n as number;

describe('an organization role grants nothing on a space', () => {
  it('leaves each person with only their own space, the owner included', async () => {
    for (const who of [home.ines, home.lucia, home.mariana]) {
      expect(await spacesOf(who)).toEqual([who.personalSpaceId]);
    }
  });

  it('answers the administrator about a private space as it does about one that never was', async () => {
    const [row] = await run(
      home.ines,
      `SELECT has_space_permission($1, $2, 'read') AS theirs,
              has_space_permission($1, gen_random_uuid(), 'read') AS nobodys,
              (SELECT count(*)::int FROM spaces WHERE id = $2) AS visible,
              (SELECT count(*)::int FROM space_memberships WHERE space_id = $2) AS members`,
      [home.ines.userId, home.lucia.personalSpaceId],
    );
    expect(row).toEqual({ theirs: false, nobodys: false, visible: 0, members: 0 });
    const refusal = async (id: string) =>
      run(home.ines, 'SELECT * FROM list_space_members($1)', [id]).then(
        () => 'answered',
        (e: Error & { code: string }) => `${e.code} ${e.message}`,
      );
    expect(await refusal(home.lucia.personalSpaceId)).toBe(await refusal(crypto.randomUUID()));
  });

  it('lists a space exactly when it can be reached, for roles, grants and dead ends', async () => {
    const spaceId = await sharedSpace(home.lucia);
    const { userId } = home.mariana;
    const org = home.organizationId;
    const grant = (permission: string, extra = '') =>
      db.migratorPool.query(
        `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                             granted_by, reason ${extra ? ', expires_at' : ''})
         VALUES ($1, $2, 'user', $3, $4, $5, 'test' ${extra ? `, ${extra}` : ''})`,
        [org, spaceId, userId, permission, home.lucia.userId],
      );
    const clear = async () => {
      await db.migratorPool.query('DELETE FROM grants WHERE space_id = $1 AND subject_id = $2', [
        spaceId,
        userId,
      ]);
      await db.migratorPool.query(
        'DELETE FROM space_memberships WHERE space_id = $1 AND user_id = $2',
        [spaceId, userId],
      );
    };
    const cases: [string, () => Promise<unknown>, string | null][] = [
      ['nothing', async () => {}, null],
      ['read grant', () => grant('read'), 'reader'],
      ['write grant', () => grant('claims.write'), 'contributor'],
      ['admin grant', () => grant('admin'), 'owner'],
      ['expired grant', () => grant('write', `now() - interval '1 minute'`), null],
      ['misspelled grant', () => grant('wirte'), null],
      ...(['reader', 'contributor', 'editor', 'owner'] as const).map(
        (role): [string, () => Promise<unknown>, string | null] => [
          `${role} membership`,
          () =>
            db.migratorPool.query(
              'INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, $3)',
              [spaceId, userId, role],
            ),
          role,
        ],
      ),
    ];
    const level: Record<string, number> = { reader: 1, contributor: 2, editor: 2, owner: 3 };
    for (const [name, arrange, role] of cases) {
      await clear();
      await arrange();
      const [row] = await run(
        home.mariana,
        `SELECT (SELECT role FROM list_user_spaces($1, $3) WHERE id = $2) AS listed,
                has_space_permission($1, $2, 'read') AS read,
                has_space_permission($1, $2, 'write') AS write,
                has_space_permission($1, $2, 'admin') AS admin`,
        [userId, spaceId, org],
      );
      const reach = role ? level[role]! : 0;
      expect(row, name).toEqual({
        listed: role,
        read: reach >= 1,
        write: reach >= 2,
        admin: reach >= 3,
      });
    }
    await clear();
  });

  it('does not let a grant on one resource open the space around it', async () => {
    const spaceId = await sharedSpace(home.lucia);
    await db.migratorPool.query(
      `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                           resource_type, resource_id, granted_by, reason)
       VALUES ($1, $2, 'user', $3, 'read', 'evidence', gen_random_uuid(), $4, 'test')`,
      [home.organizationId, spaceId, home.mariana.userId, home.lucia.userId],
    );
    expect(await spacesOf(home.mariana)).not.toContain(spaceId);
  });

  it('ends with the organization membership, whatever the space still says', async () => {
    const guest = await newPerson();
    const spaceId = await sharedSpace(home.lucia);
    await run(home.lucia, `SELECT add_space_member_by_username($1, $2, 'editor')`, [
      spaceId,
      guest.username,
    ]);
    expect(await spacesOf(guest)).toContain(spaceId);
    await db.migratorPool.query('DELETE FROM organization_memberships WHERE user_id = $1', [
      guest.userId,
    ]);
    expect(await spacesOf(guest)).toEqual([]);
  });
});

describe('the credential tables', () => {
  it('refuse the runtime roles outright', async () => {
    for (const pool of [db.appPool, db.workerPool]) {
      for (const table of ['local_credentials', 'local_setup_codes', 'local_sessions']) {
        await expect(pool.query(`SELECT * FROM ${table}`)).rejects.toMatchObject({ code: '42501' });
        await expect(pool.query(`DELETE FROM ${table}`)).rejects.toMatchObject({ code: '42501' });
      }
    }
  });

  it('are FORCE RLS with no policy', async () => {
    const { rows } = await db.migratorPool.query(
      `SELECT c.relname, c.relrowsecurity AND c.relforcerowsecurity AS forced,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
         FROM pg_class c WHERE c.relname LIKE 'local\\_%' AND c.relkind = 'r' ORDER BY 1`,
    );
    expect(rows).toEqual(
      ['local_credentials', 'local_sessions', 'local_setup_codes'].map((relname) => ({
        relname,
        forced: true,
        policies: 0,
      })),
    );
  });

  it('keep the client secret hash of an agent out of reach too', async () => {
    await expect(
      run(home.ines, 'SELECT secret_hash FROM service_principals'),
    ).rejects.toMatchObject({ code: '42501' });
    expect(await run(home.ines, 'SELECT id FROM service_principals')).toHaveLength(1);
  });

  it('are behind functions that pin search_path with pg_temp last and are closed to PUBLIC', async () => {
    const { rows } = await db.migratorPool.query<{
      proname: string;
      config: string[] | null;
      open: boolean;
      app: boolean;
      worker: boolean;
    }>(
      `SELECT p.proname, p.proconfig AS config,
              EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                       WHERE a.grantee = 0) AS open,
              has_function_privilege('robbie_app', p.oid, 'EXECUTE') AS app,
              has_function_privilege('robbie_worker', p.oid, 'EXECUTE') AS worker
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname = ANY($1)`,
      [
        [
          'local_login_lookup',
          'open_local_session',
          'resolve_local_session',
          'revoke_local_session',
          'redeem_setup_code',
          'change_local_password',
          'realtime_scope',
          'admin_list_people',
          'admin_create_person',
          'admin_rename_person',
          'admin_set_person_role',
          'admin_set_person_disabled',
          'admin_issue_setup_code',
          'list_people',
          'create_space',
          'rename_space',
          'list_space_members',
          'add_space_member',
          'add_space_member_by_username',
          'set_space_member_role',
          'remove_space_member',
          'leave_space',
        ],
      ],
    );
    expect(rows).toHaveLength(22);
    for (const fn of rows) {
      expect(fn.config?.join(), fn.proname).toMatch(/search_path=pg_catalog, public, pg_temp$/);
      expect([fn.open, fn.app, fn.worker], fn.proname).toEqual([false, true, false]);
    }
  });

  it('are not reachable through the internal helpers', async () => {
    for (const sql of [
      `SELECT app_new_person(NULL, NULL, 'x', 'xx', 'owner', 'h', 1)`,
      `SELECT app_new_setup_code(NULL, NULL, 'h', 1)`,
      `SELECT app_new_space(NULL, NULL, 'x', 'project')`,
      `SELECT app_audit(NULL, NULL, NULL, 'x', 'x', NULL, NULL)`,
      `SELECT app_end_space_access(NULL, NULL)`,
      `SELECT app_user_space_level(NULL, NULL)`,
      `SELECT app_shares_space(NULL)`,
      `SELECT app_lock_space_to_add(NULL)`,
      `SELECT app_add_member(NULL, NULL, 'owner')`,
    ]) {
      await expect(run(home.ines, sql), sql).rejects.toMatchObject({ code: '42501' });
    }
  });
});

describe('administering people', () => {
  const setRole = (who: Person, target: Person, role: string) =>
    run(who, 'SELECT admin_set_person_role($1, $2)', [target.userId, role]);
  const disable = (who: Person, target: Person, disabled = true) =>
    run(who, 'SELECT admin_set_person_disabled($1, $2)', [target.userId, disabled]);
  const reset = (who: Person, target: Person) =>
    run(who, 'SELECT admin_issue_setup_code($1, $2, 60)', [
      target.userId,
      hashSetupCode(generateSetupCode()),
    ]);
  const create = (
    who: Person,
    role: string,
    username = `made-${crypto.randomUUID().slice(0, 8)}`,
  ) =>
    run(who, 'SELECT * FROM admin_create_person($1, $2, $3, $4, 60)', [
      'Made',
      username,
      role,
      hashSetupCode(generateSetupCode()),
    ]);

  it('is refused to a member, every function of it', async () => {
    const target = home.mariana;
    for (const attempt of [
      () => run(home.lucia, 'SELECT * FROM admin_list_people()'),
      () => create(home.lucia, 'member'),
      () => run(home.lucia, `SELECT admin_rename_person($1, 'x')`, [target.userId]),
      () => setRole(home.lucia, target, 'guest'),
      () => setRole(home.lucia, home.lucia, 'owner'),
      () => disable(home.lucia, target),
      () => reset(home.lucia, target),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'RB403' });
    }
  });

  it('stops an admin at their own rank', async () => {
    const admin = await newPerson('admin');
    const member = await newPerson();
    for (const attempt of [
      () => setRole(admin, admin, 'owner'),
      () => setRole(admin, member, 'owner'),
      () => create(admin, 'owner'),
      () => setRole(admin, home.ines, 'member'),
      () => disable(admin, home.ines),
      () => reset(admin, home.ines),
      () => run(admin, `SELECT admin_rename_person($1, 'x')`, [home.ines.userId]),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'RB403' });
    }
    await setRole(admin, member, 'admin');
    await setRole(home.ines, member, 'member');
    await setRole(home.ines, admin, 'member');
  });

  it('does not reach across organizations', async () => {
    const stranger = { userId: OUTSIDER.userId } as Person;
    await expect(disable(home.ines, stranger)).rejects.toMatchObject({ code: 'RB404' });
    // Naming the other organization in the context does not help: the caller has no role there.
    await expect(
      call(db, OUTSIDER.organizationId, home.ines.userId, 'SELECT * FROM admin_list_people()'),
    ).rejects.toMatchObject({ code: 'RB403' });
    // Somebody who is in both is out of reach of either: the account is one row for the whole
    // installation, so resetting it here would hand over what it can see there.
    const shared = await newPerson();
    await db.migratorPool.query(
      `INSERT INTO organization_memberships (organization_id, user_id, role)
       VALUES ($1, $2, 'member')`,
      [OUTSIDER.organizationId, shared.userId],
    );
    await expect(reset(home.ines, shared)).rejects.toMatchObject({ code: 'RB403' });
    await expect(disable(home.ines, shared)).rejects.toMatchObject({ code: 'RB403' });
  });

  it('creates a complete person with a personal space the administrator cannot see', async () => {
    const [made] = await create(home.ines, 'member', 'Nueva.Persona');
    const { rows } = await db.migratorPool.query(
      `SELECT u.username, ai.issuer, om.role, s.kind, sm.role AS space_role, s.id AS space_id,
              (SELECT count(*)::int FROM grants g WHERE g.space_id = s.id
                 AND g.subject_id = $2 AND g.permission = 'write') AS worker_grants
         FROM users u
         JOIN auth_identities ai ON ai.user_id = u.id
         JOIN organization_memberships om ON om.user_id = u.id
         JOIN space_memberships sm ON sm.user_id = u.id
         JOIN spaces s ON s.id = sm.space_id
        WHERE u.id = $1`,
      [made!.user_id, home.workerId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      username: 'nueva.persona',
      issuer: 'urn:robbie:local',
      role: 'member',
      kind: 'personal',
      space_role: 'owner',
      worker_grants: 1,
    });
    expect(await spacesOf(home.ines)).not.toContain(rows[0].space_id);
    const seen = JSON.stringify([
      made,
      await run(home.ines, 'SELECT * FROM admin_list_people()'),
      await run(home.ines, 'SELECT * FROM audit_entries'),
      await run(home.ines, 'SELECT * FROM grants'),
    ]);
    expect(seen).not.toContain(rows[0].space_id);
    await expect(create(home.ines, 'member', 'NUEVA.persona')).rejects.toMatchObject({
      code: 'RB409',
    });
  });

  it('refuses to disable or reset oneself', async () => {
    await expect(disable(home.ines, home.ines)).rejects.toMatchObject({ code: 'RB409' });
    await expect(reset(home.ines, home.ines)).rejects.toMatchObject({ code: 'RB409' });
  });

  it('keeps an administrator, however it is tried', async () => {
    await expect(setRole(home.ines, home.ines, 'member')).rejects.toMatchObject({ code: 'RB409' });
    // Not only through the functions: the triggers hold against a script as the owner.
    for (const sql of [
      `UPDATE organization_memberships SET role = 'member' WHERE user_id = $1`,
      'DELETE FROM organization_memberships WHERE user_id = $1',
      'UPDATE users SET disabled_at = now() WHERE id = $1',
      'UPDATE users SET deleted_at = now() WHERE id = $1',
    ]) {
      await expect(db.migratorPool.query(sql, [home.ines.userId]), sql).rejects.toMatchObject({
        code: '23000',
      });
    }
  });

  it('keeps an administrator when two of them demote or disable each other at once', async () => {
    for (let round = 0; round < 5; round++) {
      const other = await newPerson('owner');
      const won = await race(
        round % 2 ? disable(home.ines, other) : setRole(home.ines, other, 'member'),
        setRole(other, home.ines, 'member'),
      );
      expect(won).toBe(1);
      const { rows } = await db.migratorPool.query<{ user_id: string }>(
        `SELECT om.user_id FROM organization_memberships om JOIN users u ON u.id = om.user_id
          WHERE om.organization_id = $1 AND om.role = 'owner' AND u.disabled_at IS NULL`,
        [home.organizationId],
      );
      expect(rows).toHaveLength(1);
      // Put Ines back in charge for the next round.
      if (rows[0]!.user_id !== home.ines.userId) {
        await setRole(other, home.ines, 'owner');
        await setRole(home.ines, other, 'member');
      }
    }
  });
});

describe('spaces and their members', () => {
  const add = (who: Person, space: string, target: Person, role = 'editor') =>
    run(who, 'SELECT add_space_member_by_username($1, $2, $3)', [space, target.username, role]);
  const remove = (who: Person, space: string, target: Person) =>
    run(who, 'SELECT remove_space_member($1, $2)', [space, target.userId]);

  it('opens a shared space to whoever is invited, and to nobody else', async () => {
    const porto = await sharedSpace(home.lucia);
    await expect(add(home.ines, porto, home.ines)).rejects.toMatchObject({ code: 'RB404' });
    await add(home.lucia, porto, home.mariana);
    expect(await spacesOf(home.mariana)).toContain(porto);
    expect(await spacesOf(home.ines)).not.toContain(porto);
    // An editor writes in the space; who else does is the owner's decision.
    await expect(add(home.mariana, porto, home.ines)).rejects.toMatchObject({ code: 'RB403' });
    await expect(add(home.lucia, porto, home.mariana)).rejects.toMatchObject({ code: 'RB409' });
    await remove(home.lucia, porto, home.mariana);
    expect(await spacesOf(home.mariana)).not.toContain(porto);
  });

  it('takes a grant away together with the membership', async () => {
    const porto = await sharedSpace(home.lucia);
    await add(home.lucia, porto, home.mariana);
    await db.migratorPool.query(
      `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                           granted_by, reason) VALUES ($1, $2, 'user', $3, 'write', $4, 'test')`,
      [home.organizationId, porto, home.mariana.userId, home.lucia.userId],
    );
    await remove(home.lucia, porto, home.mariana);
    expect(await spacesOf(home.mariana)).not.toContain(porto);
  });

  it('never has a second member in a personal space', async () => {
    const space = home.lucia.personalSpaceId;
    await expect(add(home.lucia, space, home.mariana)).rejects.toMatchObject({ code: 'RB409' });
    await expect(run(home.lucia, 'SELECT leave_space($1)', [space])).rejects.toMatchObject({
      code: 'RB409',
    });
    for (const [sql, params] of [
      [
        `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, 'reader')`,
        [space, home.mariana.userId],
      ],
      [`UPDATE spaces SET kind = 'project' WHERE id = $1`, [space]],
      [`UPDATE space_memberships SET role = 'editor' WHERE space_id = $1`, [space]],
      [
        `UPDATE space_memberships SET user_id = $2 WHERE space_id = $1`,
        [space, home.mariana.userId],
      ],
      [
        `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                             granted_by, reason)
         SELECT organization_id, id, 'user', $2, 'read', $2, 'test' FROM spaces WHERE id = $1`,
        [space, home.mariana.userId],
      ],
    ] as const) {
      await expect(db.migratorPool.query(sql, [...params]), sql).rejects.toMatchObject({
        code: '23000',
      });
    }
  });

  it('never has a second member in a personal space when two arrive at once', async () => {
    const id = await addSpace(db.migratorPool, {
      organizationId: home.organizationId,
      ownerId: home.lucia.userId,
      slug: 'race',
      kind: 'personal',
    });
    const join = (who: Person) =>
      db.migratorPool.query(
        `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [id, who.userId],
      );
    expect(await race(join(home.mariana), join(home.ines))).toBe(0);
    expect(await owners(id)).toBe(1);
    await db.migratorPool.query('DELETE FROM spaces WHERE id = $1', [id]);
  });

  it('cannot be created without an owner who can act, whatever the kind', async () => {
    const gone = await newPerson();
    await run(home.ines, 'SELECT admin_set_person_disabled($1, true)', [gone.userId]);
    for (const kind of ['personal', 'project', 'home']) {
      await expect(
        db.migratorPool.query(
          `INSERT INTO spaces (organization_id, slug, name, kind) VALUES ($1, $2, 'x', $2)`,
          [home.organizationId, kind],
        ),
        kind,
      ).rejects.toMatchObject({ code: '23000' });
      await expect(
        addSpace(db.migratorPool, {
          organizationId: home.organizationId,
          ownerId: gone.userId,
          slug: kind,
          kind,
        }),
        kind,
      ).rejects.toMatchObject({ code: '23000' });
    }
  });

  it('does not count somebody who is gone as the owner that is left', async () => {
    for (const leave of [
      `UPDATE users SET disabled_at = now() WHERE id = $1`,
      `UPDATE users SET deleted_at = now() WHERE id = $1`,
      `DELETE FROM organization_memberships WHERE user_id = $1`,
    ]) {
      const other = await newPerson();
      const porto = await sharedSpace(home.lucia);
      await add(home.lucia, porto, other, 'owner');
      await db.migratorPool.query(leave, [other.userId]);
      await expect(run(home.lucia, 'SELECT leave_space($1)', [porto]), leave).rejects.toMatchObject(
        { code: 'RB409' },
      );
      await expect(
        db.migratorPool.query(
          'DELETE FROM space_memberships WHERE space_id = $1 AND user_id = $2',
          [porto, home.lucia.userId],
        ),
        leave,
      ).rejects.toMatchObject({ code: '23000' });
    }
  });

  it('refuses a member of another organization', async () => {
    const porto = await sharedSpace(home.lucia);
    await expect(
      run(home.lucia, `SELECT add_space_member($1, $2, 'editor')`, [porto, OUTSIDER.userId]),
    ).rejects.toMatchObject({ code: 'RB404' });
    await expect(
      db.migratorPool.query(
        `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, 'reader')`,
        [porto, OUTSIDER.userId],
      ),
    ).rejects.toMatchObject({ code: '23000' });
  });

  it('keeps an owner, one at a time and two at once', async () => {
    const porto = await sharedSpace(home.lucia);
    await expect(run(home.lucia, 'SELECT leave_space($1)', [porto])).rejects.toMatchObject({
      code: 'RB409',
    });
    await expect(
      run(home.lucia, `SELECT set_space_member_role($1, $2, 'editor')`, [porto, home.lucia.userId]),
    ).rejects.toMatchObject({ code: 'RB409' });
    await expect(
      db.migratorPool.query('DELETE FROM space_memberships WHERE space_id = $1', [porto]),
    ).rejects.toMatchObject({ code: '23000' });

    for (let round = 0; round < 5; round++) {
      const space = await sharedSpace(home.lucia);
      await add(home.lucia, space, home.mariana, 'owner');
      const won = await race(
        run(home.lucia, 'SELECT leave_space($1)', [space]),
        round % 2
          ? run(home.mariana, 'SELECT leave_space($1)', [space])
          : remove(home.mariana, space, home.lucia).then(() =>
              run(home.mariana, 'SELECT leave_space($1)', [space]),
            ),
      );
      expect(won).toBeLessThanOrEqual(1);
      expect(await owners(space)).toBe(1);
    }
  });

  it('can still be deleted whole, members and all', async () => {
    const porto = await sharedSpace(home.lucia);
    await db.migratorPool.query('DELETE FROM spaces WHERE id = $1', [porto]);
    expect(await owners(porto)).toBe(0);
  });

  it('is not for guests to create, and is granted to the compute worker', async () => {
    const guest = await newPerson('guest');
    await expect(sharedSpace(guest)).rejects.toMatchObject({ code: 'RB403' });
    await expect(run(guest, 'SELECT * FROM list_people()')).rejects.toMatchObject({
      code: 'RB403',
    });
    const porto = await sharedSpace(home.lucia);
    const { rows } = await db.migratorPool.query(
      `SELECT has_space_permission_sp($1, $2, 'write') AS worker`,
      [home.workerId, porto],
    );
    expect(rows[0].worker).toBe(true);
    await expect(run(home.lucia, `SELECT create_space('Mine', 'personal')`)).rejects.toMatchObject({
      code: 'RB409',
    });
  });
});

describe('the audit trail', () => {
  it('says who was added to a space only to people in the space', async () => {
    const porto = await sharedSpace(home.lucia, 'Porto trip');
    await run(home.lucia, `SELECT add_space_member_by_username($1, $2, 'editor')`, [
      porto,
      home.mariana.username,
    ]);
    const entries = async (who: Person) =>
      (
        await run(
          who,
          'SELECT action FROM audit_entries WHERE space_id = $1 ORDER BY occurred_at',
          [porto],
        )
      ).map((row) => row.action);
    expect(await entries(home.lucia)).toEqual(['space.create', 'space.member_add']);
    expect(await entries(home.mariana)).toEqual(['space.create', 'space.member_add']);
    expect(await entries(home.ines)).toEqual([]);
    const everything = await db.migratorPool.query('SELECT detail FROM audit_entries');
    expect(JSON.stringify(everything.rows)).not.toContain('Porto');
  });

  it('shows an act on a person to administrators and to that person', async () => {
    const target = await newPerson();
    await run(home.ines, `SELECT admin_rename_person($1, 'Renamed')`, [target.userId]);
    const sees = async (who: Person) =>
      (
        await run(
          who,
          `SELECT 1 AS x FROM audit_entries WHERE action = 'person.rename' AND resource_id = $1`,
          [target.userId],
        )
      ).length;
    expect([await sees(home.ines), await sees(target), await sees(home.mariana)]).toEqual([
      1, 1, 0,
    ]);
  });

  it('does not reveal what happened in a space once that space is deleted', async () => {
    const porto = await sharedSpace(home.lucia);
    // About a person, like an administrative act, and still nothing to do with an administrator.
    await run(home.lucia, `SELECT add_space_member_by_username($1, $2, 'editor')`, [
      porto,
      home.mariana.username,
    ]);
    await db.migratorPool.query('DELETE FROM spaces WHERE id = $1', [porto]);
    const { rows: left } = await db.migratorPool.query(
      `SELECT DISTINCT action FROM audit_entries
        WHERE organization_id = $1 AND space_id IS NULL AND action LIKE 'space.%' ORDER BY 1`,
      [home.organizationId],
    );
    expect(left.map((row) => row.action)).toEqual(
      expect.arrayContaining(['space.create', 'space.member_add']),
    );
    expect(
      await run(home.ines, `SELECT action FROM audit_entries WHERE action LIKE 'space.%'`),
    ).toEqual([]);
  });

  it('is written in one’s own name', async () => {
    const write = (
      context: { userId: string | null; servicePrincipalId?: string },
      type: string,
      id: string | null,
    ) =>
      withTenantTransaction(
        db.appPool,
        {
          ...context,
          organizationId: home.organizationId,
          spaceIds: [home.lucia.personalSpaceId],
        },
        (client) =>
          client.query(
            `INSERT INTO audit_entries (organization_id, space_id, actor_type, actor_id, action,
                                        resource_type, outcome)
             VALUES ($1, $2, $3, $4, 'test', 'evidence', 'allowed')`,
            [home.organizationId, home.lucia.personalSpaceId, type, id],
          ),
      );
    const lucia = { userId: home.lucia.userId };
    const worker = { userId: null, servicePrincipalId: home.workerId };
    await write(lucia, 'user', home.lucia.userId);
    await write(worker, 'service_principal', home.workerId);
    for (const [context, type, id] of [
      [lucia, 'user', home.ines.userId],
      [lucia, 'user', null],
      [lucia, 'system', null],
      [lucia, 'service_principal', home.workerId],
      [worker, 'user', home.lucia.userId],
      [worker, 'service_principal', home.lucia.userId],
      [worker, 'system', null],
    ] as const) {
      await expect(write(context, type, id), `${type} ${id}`).rejects.toMatchObject({
        code: '42501',
      });
    }
  });

  it('cannot be written about a space one cannot reach, or about no space', async () => {
    for (const spaceId of [home.lucia.personalSpaceId, null]) {
      await expect(
        as(db.appPool, home.organizationId, home.mariana.userId, spaceId ? [spaceId] : [], (c) =>
          c.query(
            `INSERT INTO audit_entries (organization_id, space_id, actor_type, actor_id, action,
                                        resource_type, outcome)
             VALUES ($1, $2, 'user', $3, 'forged', 'user', 'allowed')`,
            [home.organizationId, spaceId, home.mariana.userId],
          ),
        ),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });
});

describe('setup codes and sessions', () => {
  const issue = async (target: Person, minutes = 60) => {
    const code = hashSetupCode(generateSetupCode());
    await run(home.ines, 'SELECT admin_issue_setup_code($1, $2, $3)', [
      target.userId,
      code,
      minutes,
    ]);
    return code;
  };
  const redeem = async (code: string) => {
    const token = generateSessionToken();
    const { rows } = await db.appPool.query(
      `SELECT user_id FROM redeem_setup_code($1, 'scrypt$x', $2, 3600, 3600)`,
      [code, hashSessionToken(token)],
    );
    return rows.length ? token : null;
  };
  const resolves = async (token: string) =>
    (
      await db.appPool.query('SELECT user_id FROM resolve_local_session($1)', [
        hashSessionToken(token),
      ])
    ).rows.length === 1;

  it('sign in once, end what was signed in before, and unpair devices', async () => {
    const who = await newPerson();
    const device = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO devices (user_id, name, platform, public_key, key_algorithm)
       VALUES ($1, 'phone', 'mobile', 'k', 'ecdsa-p256') RETURNING id`,
      [who.userId],
    );
    expect(await resolves(who.token)).toBe(true);
    const code = await issue(who);
    expect(await resolves(who.token)).toBe(true);
    const token = await redeem(code);
    expect(await resolves(token!)).toBe(true);
    expect(await resolves(who.token)).toBe(false);
    expect(await redeem(code)).toBeNull();
    const { rows } = await db.appPool.query('SELECT * FROM resolve_device_session($1)', [
      device.rows[0]!.id,
    ]);
    expect(rows).toEqual([]);
  });

  it('expire, and are void once a newer one exists', async () => {
    const who = await newPerson();
    expect(await redeem(await issue(who, -1))).toBeNull();
    const first = await issue(who);
    const second = await issue(who);
    expect(await redeem(first)).toBeNull();
    expect(await redeem(second)).not.toBeNull();
  });

  it('are redeemed by exactly one of many racing requests', async () => {
    const who = await newPerson();
    const code = await issue(who);
    const tokens = await Promise.all(Array.from({ length: 8 }, () => redeem(code)));
    expect(tokens.filter(Boolean)).toHaveLength(1);
  });

  it('do not survive a disable, in either order of arrival', async () => {
    for (let round = 0; round < 5; round++) {
      const who = await newPerson();
      const code = await issue(who);
      const [token] = await Promise.all([
        redeem(code),
        run(home.ines, 'SELECT admin_set_person_disabled($1, true)', [who.userId]),
      ]);
      await run(home.ines, 'SELECT admin_set_person_disabled($1, false)', [who.userId]);
      if (token) expect(await resolves(token)).toBe(false);
      expect(await redeem(code)).toBeNull();
    }
  });

  it('do not open for a password that was replaced while it was being checked', async () => {
    const who = await newPerson();
    const { rows } = await db.appPool.query('SELECT * FROM local_login_lookup($1)', [
      who.username.toUpperCase(),
    ]);
    await redeem(await issue(who));
    const opened = await db.appPool.query(
      'SELECT * FROM open_local_session($1, $2, $3, 3600, 3600)',
      [who.userId, rows[0].password_hash, hashSessionToken(generateSessionToken())],
    );
    expect(opened.rows).toEqual([]);
  });

  it('end on idleness, on their absolute limit and on revocation by their owner only', async () => {
    const who = await newPerson();
    const age = (column: string, value: string) =>
      db.migratorPool.query(`UPDATE local_sessions SET ${column} = ${value} WHERE user_id = $1`, [
        who.userId,
      ]);
    await age('last_seen_at', `now() - interval '2 hours'`);
    expect(await resolves(who.token)).toBe(false);
    await age('last_seen_at', 'now()');
    expect(await resolves(who.token)).toBe(true);
    await age('expires_at', `now() - interval '1 second'`);
    expect(await resolves(who.token)).toBe(false);
    await age('expires_at', `now() + interval '1 hour'`);

    const { rows } = await db.migratorPool.query<{ id: string }>(
      'SELECT id FROM local_sessions WHERE user_id = $1',
      [who.userId],
    );
    await run(home.mariana, 'SELECT revoke_local_session($1)', [rows[0]!.id]);
    expect(await resolves(who.token)).toBe(true);
    await run(who, 'SELECT revoke_local_session($1)', [rows[0]!.id]);
    expect(await resolves(who.token)).toBe(false);
  });

  it('carry a change stream for exactly as long as they sign anybody in', async () => {
    const who = await newPerson();
    const { rows } = await db.migratorPool.query<{ id: string }>(
      'SELECT id FROM local_sessions WHERE user_id = $1',
      [who.userId],
    );
    const scope = async () =>
      (
        await db.appPool.query('SELECT realtime_scope($1, $2, $3, $4, NULL) AS spaces', [
          who.userId,
          home.organizationId,
          [who.personalSpaceId],
          rows[0]!.id,
        ])
      ).rows[0].spaces;
    expect(await scope()).toEqual([who.personalSpaceId]);
    await db.migratorPool.query(
      `UPDATE local_sessions SET last_seen_at = now() - interval '2 hours' WHERE user_id = $1`,
      [who.userId],
    );
    expect(await scope()).toBeNull();
    expect(await resolves(who.token)).toBe(false);
  });

  it('record use, but not on every request', async () => {
    const who = await newPerson();
    const seen = async () =>
      (
        await db.migratorPool.query('SELECT last_seen_at FROM local_sessions WHERE user_id = $1', [
          who.userId,
        ])
      ).rows[0].last_seen_at.getTime() as number;
    const first = await seen();
    await resolves(who.token);
    expect(await seen()).toBe(first);
    await db.migratorPool.query(
      `UPDATE local_sessions SET last_seen_at = now() - interval '5 minutes' WHERE user_id = $1`,
      [who.userId],
    );
    await resolves(who.token);
    expect(await seen()).toBeGreaterThanOrEqual(first);
  });
});

describe('a disabled person', () => {
  it('is refused by every way in, and comes back without their old sessions', async () => {
    const who = await newPerson();
    const device = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO devices (user_id, name, platform, public_key, key_algorithm)
       VALUES ($1, 'phone', 'mobile', 'k', 'ecdsa-p256') RETURNING id`,
      [who.userId],
    );
    const deviceId = device.rows[0]!.id;
    const pair = (hash: string) =>
      db.migratorPool.query(
        `INSERT INTO device_enrollments (organization_id, user_id, code_hash, expires_at)
         VALUES ($1, $2, $3, now() + interval '5 minutes')`,
        [home.organizationId, who.userId, hash],
      );
    await db.appPool.query(`SELECT issue_device_challenge($1, 'nonce-before', 60)`, [deviceId]);
    await run(home.ines, 'SELECT admin_set_person_disabled($1, true)', [who.userId]);
    await pair('code-after');

    const ways: [string, unknown[]][] = [
      [`SELECT * FROM resolve_auth_identity('urn:robbie:local', $1::text)`, [who.userId]],
      ['SELECT * FROM list_user_organizations($1)', [who.userId]],
      ['SELECT * FROM list_user_spaces($1, $2)', [who.userId, home.organizationId]],
      ['SELECT * FROM resolve_local_session($1)', [hashSessionToken(who.token)]],
      ['SELECT * FROM local_login_lookup($1)', [who.username]],
      ['SELECT * FROM resolve_user_device($1, $2)', [who.userId, deviceId]],
      ['SELECT * FROM resolve_device_session($1)', [deviceId]],
      [`SELECT * FROM redeem_device_challenge($1, 'nonce-before')`, [deviceId]],
      [`SELECT * FROM enroll_device('code-after', 'x', 'mobile', 'k', 'ecdsa-p256')`, []],
      [`SELECT 1 WHERE issue_device_challenge($1, 'nonce-after', 60)`, [deviceId]],
      [
        'SELECT 1 WHERE realtime_scope($1, $2, $3, NULL, NULL) IS NOT NULL',
        [who.userId, home.organizationId, [who.personalSpaceId]],
      ],
    ];
    for (const [sql, params] of ways) {
      expect((await db.appPool.query(sql, params)).rows, sql).toEqual([]);
    }

    await run(home.ines, 'SELECT admin_set_person_disabled($1, false)', [who.userId]);
    expect(await spacesOf(who)).toEqual([who.personalSpaceId]);
    expect(
      (
        await db.appPool.query('SELECT * FROM resolve_local_session($1)', [
          hashSessionToken(who.token),
        ])
      ).rows,
    ).toEqual([]);
  });
});

describe('a request made as somebody', () => {
  it('is not answered about anybody else', async () => {
    const { userId, personalSpaceId } = home.lucia;
    const device = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO devices (user_id, name, platform) VALUES ($1, 'phone', 'mobile') RETURNING id`,
      [userId],
    );
    const evidence = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO evidence (organization_id, space_id, kind)
       VALUES ($1, $2, 'text') RETURNING id`,
      [home.organizationId, personalSpaceId],
    );
    const questions: [string, unknown[]][] = [
      ['SELECT * FROM list_user_organizations($1)', [userId]],
      ['SELECT * FROM list_user_spaces($1, $2)', [userId, home.organizationId]],
      ['SELECT * FROM resolve_user_device($1, $2)', [userId, device.rows[0]!.id]],
      [`SELECT 1 AS x WHERE has_space_permission($1, $2, 'read')`, [userId, personalSpaceId]],
      ['SELECT * FROM attention_state($1)', [userId]],
      [
        `SELECT * FROM resolve_object_space($1, $2, 'evidence', $3)`,
        [userId, home.organizationId, evidence.rows[0]!.id],
      ],
      [
        'SELECT 1 AS x WHERE realtime_scope($1, $2, $3, NULL, NULL) IS NOT NULL',
        [userId, home.organizationId, [personalSpaceId]],
      ],
      [
        `SELECT 1 AS x WHERE notify_user($2, NULL, $1, 'test', 'normal', 't', NULL, NULL, NULL,
                                         gen_random_uuid()::text, false, NULL) IS NOT NULL`,
        [userId, home.organizationId],
      ],
    ];
    for (const [sql, params] of questions) {
      expect(await run(home.lucia, sql, params), sql).not.toEqual([]);
      expect(await run(home.ines, sql, params), sql).toEqual([]);
      // Before anybody is identified, which is when these are for.
      expect((await db.appPool.query(sql, params)).rows, sql).not.toEqual([]);
    }
  });

  it('is not notified about a space of another organization', async () => {
    const { rows } = await db.appPool.query(
      `SELECT notify_user($1, $2, $3, 'test', 'normal', 't', NULL, NULL, NULL, NULL, false, NULL)
         AS id`,
      [home.organizationId, OUTSIDER.spaceId, home.lucia.userId],
    );
    expect(rows[0].id).toBeNull();
  });
});

describe('a job in hand', () => {
  it('ends with the worker’s authority, not with its lease', async () => {
    const space = home.lucia.personalSpaceId;
    const { rows: registered } = await db.appPool.query<{ id: string }>(
      `SELECT register_compute_worker($1, 'test', '["embed"]'::jsonb, 'internal', '1') AS id`,
      [home.workerId],
    );
    const workerId = registered[0]!.id;
    const lease = async () => {
      await db.migratorPool.query(
        `INSERT INTO ai_jobs (organization_id, space_id, job_type, payload, sensitivity,
                              required_capability)
         VALUES ($1, $2, 'embed', '{}', 'internal', 'embed')`,
        [home.organizationId, space],
      );
      const { rows } = await db.appPool.query<{ id: string; attempts: number }>(
        `SELECT id, attempts FROM lease_ai_jobs($1, $2, '{embed}', 1, 60)`,
        [workerId, home.workerId],
      );
      return rows[0]!;
    };
    const finds = async (id: string, unexpired: boolean, by = home.workerId) =>
      (await db.appPool.query('SELECT 1 FROM resolve_leased_job($1, $2, $3)', [id, by, unexpired]))
        .rows.length === 1;
    const finish = (id: string, attempt: number, by = home.workerId) =>
      db.appPool.query(
        'SELECT finish_ai_job($1, $2, $3, true, false, NULL, NULL, NULL, NULL, NULL, NULL)',
        [id, by, attempt],
      );
    const refused = { code: 'RB409' };

    const job = await lease();
    expect(await finds(job.id, true)).toBe(true);
    await expect(finish(job.id, job.attempts + 1)).rejects.toMatchObject(refused);
    await expect(finish(job.id, job.attempts, home.ines.userId)).rejects.toMatchObject(refused);

    for (const [take, giveBack] of [
      [
        `UPDATE grants SET revoked_at = now() WHERE subject_id = $1`,
        `UPDATE grants SET revoked_at = NULL WHERE subject_id = $1`,
      ],
      [
        `UPDATE service_principals SET revoked_at = now() WHERE id = $1`,
        `UPDATE service_principals SET revoked_at = NULL WHERE id = $1`,
      ],
      [
        `UPDATE compute_workers SET revoked_at = now() WHERE service_principal_id = $1`,
        `UPDATE compute_workers SET revoked_at = NULL WHERE service_principal_id = $1`,
      ],
    ] as const) {
      await db.migratorPool.query(take, [home.workerId]);
      expect(await finds(job.id, true), take).toBe(false);
      expect(await finds(job.id, false), take).toBe(false);
      await expect(finish(job.id, job.attempts), take).rejects.toMatchObject(refused);
      await db.migratorPool.query(giveBack, [home.workerId]);
    }

    // A lapsed lease: a failure can still be looked up (0024), and nothing can be recorded.
    await db.migratorPool.query(
      `UPDATE ai_jobs SET lease_until = now() - interval '1 second' WHERE id = $1`,
      [job.id],
    );
    expect(await finds(job.id, true)).toBe(false);
    expect(await finds(job.id, false)).toBe(true);
    await expect(finish(job.id, job.attempts)).rejects.toMatchObject(refused);

    await db.migratorPool.query('DELETE FROM ai_jobs WHERE id = $1', [job.id]);
    const next = await lease();
    await finish(next.id, next.attempts);
    await expect(finish(next.id, next.attempts)).rejects.toMatchObject(refused);
  });
});
