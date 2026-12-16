import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Isolation for the device and attention tables (spec §8.4, migrations 0020 and 0021).
 *
 * Both are new surfaces for the leak §8.4 forbids, and both are unusual in the same way: the
 * tenancy unit is a *person*, not a space. A notification titled "Your recording about the
 * layoffs is ready" is readable content even though it lives outside the space's tables, and a
 * pending pairing code is a credential.
 *
 * So the assertions here are about the two things a space-shaped policy would have got wrong:
 * a colleague who can read the same space still cannot read your inbox, and nothing at all can
 * read a challenge nonce through an ordinary query.
 */

let db: TestDatabase;

const alice = {
  userId: SEED.alice.userId,
  organizationId: SEED.alice.organizationId,
  spaceIds: [SEED.alice.spaceId],
};
const bob = {
  userId: SEED.bob.userId,
  organizationId: SEED.bob.organizationId,
  spaceIds: [SEED.bob.spaceId],
};

let aliceNotificationId: string;
let aliceDeviceId: string;

beforeAll(async () => {
  db = await startTestDatabase();

  const notify = async (
    org: string,
    space: string,
    userId: string,
    title: string,
  ): Promise<string> => {
    const { rows } = await db.migratorPool.query<{ notify_user: string }>(
      `SELECT notify_user($1,$2,$3,'evidence.transcribed','normal',$4,NULL,NULL,NULL,NULL,
                          true,NULL)`,
      [org, space, userId, title],
    );
    return rows[0]!.notify_user;
  };

  aliceNotificationId = await notify(
    alice.organizationId,
    SEED.alice.spaceId,
    alice.userId,
    'ALICE PRIVATE NOTIFICATION',
  );
  await notify(bob.organizationId, SEED.bob.spaceId, bob.userId, 'BOB PRIVATE NOTIFICATION');

  const device = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO devices (user_id, name, platform, public_key, key_algorithm, enrolled_at)
     VALUES ($1,'Alice phone','mobile','not-a-real-key','ecdsa-p256', now()) RETURNING id`,
    [alice.userId],
  );
  aliceDeviceId = device.rows[0]!.id;

  await db.migratorPool.query(
    `INSERT INTO device_enrollments (organization_id, user_id, code_hash, label, expires_at,
                                     device_id)
     VALUES ($1,$2,'ALICE-CODE-DIGEST','Alice phone', now() + interval '10 minutes', $3)`,
    [alice.organizationId, alice.userId, aliceDeviceId],
  );
  await db.migratorPool.query(
    `INSERT INTO device_challenges (device_id, nonce_hash, expires_at)
     VALUES ($1,'ALICE-NONCE-DIGEST', now() + interval '2 minutes')`,
    [aliceDeviceId],
  );
}, 240_000);

afterAll(async () => {
  await db?.stop();
});

describe('§8.4 — an inbox belongs to a person', () => {
  it('returns only the caller’s own notifications', async () => {
    const titles = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query<{ title: string }>('SELECT title FROM notifications');
      return rows.map((row) => row.title);
    });

    expect(titles).toContain('ALICE PRIVATE NOTIFICATION');
    expect(titles).not.toContain('BOB PRIVATE NOTIFICATION');
  });

  it('does not return another tenant’s notification by its exact id', async () => {
    const found = await withTenantTransaction(db.appPool, bob, async (client) => {
      const { rows } = await client.query('SELECT id FROM notifications WHERE id = $1', [
        aliceNotificationId,
      ]);
      return rows.length;
    });
    expect(found).toBe(0);
  });

  it('cannot be marked read by anyone else', async () => {
    const marked = await withTenantTransaction(db.appPool, bob, async (client) => {
      const { rowCount } = await client.query(
        'UPDATE notifications SET read_at = now() WHERE id = $1',
        [aliceNotificationId],
      );
      return rowCount ?? 0;
    });
    expect(marked).toBe(0);
  });

  it('cannot be re-addressed to another person', async () => {
    // The UPDATE policy repeats its predicate in WITH CHECK, so a row cannot be moved out of
    // the person it belongs to even by someone who can see it.
    await expect(
      withTenantTransaction(db.appPool, alice, async (client) => {
        await client.query('UPDATE notifications SET user_id = $1 WHERE id = $2', [
          bob.userId,
          aliceNotificationId,
        ]);
      }),
    ).rejects.toThrow();
  });

  it('refuses a direct insert — notifications are created by notify_user alone', async () => {
    // No INSERT policy exists, so this is denied whatever the caller intended. That is what
    // stops a route from addressing a notification to somebody it chose.
    await expect(
      withTenantTransaction(db.appPool, alice, async (client) => {
        await client.query(
          `INSERT INTO notifications (organization_id, space_id, user_id, kind, priority, title)
           VALUES ($1,$2,$3,'forged','urgent','FORGED')`,
          [alice.organizationId, SEED.alice.spaceId, alice.userId],
        );
      }),
    ).rejects.toThrow();
  });

  it('will not address a notification to someone who cannot read the space', async () => {
    // `notify_user` re-checks space access itself (migration 0021) because it is SECURITY
    // DEFINER and RLS is therefore not doing it. A title is readable content.
    const { rows } = await db.migratorPool.query<{ notify_user: string | null }>(
      `SELECT notify_user($1,$2,$3,'evidence.transcribed','normal','LEAKED TITLE',NULL,NULL,
                          NULL,NULL,true,NULL)`,
      [alice.organizationId, SEED.alice.spaceId, bob.userId],
    );
    expect(rows[0]!.notify_user).toBeNull();
  });
});

describe('§7.5 — device credentials', () => {
  it('shows a person their own pairing codes and nobody else’s', async () => {
    const mine = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query('SELECT id FROM device_enrollments');
      return rows.length;
    });
    const theirs = await withTenantTransaction(db.appPool, bob, async (client) => {
      const { rows } = await client.query('SELECT id FROM device_enrollments');
      return rows.length;
    });

    expect(mine).toBeGreaterThan(0);
    expect(theirs).toBe(0);
  });

  it('never exposes a pending challenge nonce to any query', async () => {
    // device_challenges has RLS forced and no policy at all: the only access is through the
    // SECURITY DEFINER functions, so a route that meant to read one cannot.
    const visible = await withTenantTransaction(db.appPool, alice, async (client) => {
      const { rows } = await client.query('SELECT nonce_hash FROM device_challenges');
      return rows.length;
    });
    expect(visible).toBe(0);
  });

  it('does not show one person another’s devices', async () => {
    const theirs = await withTenantTransaction(db.appPool, bob, async (client) => {
      const { rows } = await client.query('SELECT id FROM devices WHERE id = $1', [aliceDeviceId]);
      return rows.length;
    });
    expect(theirs).toBe(0);
  });

  it('refuses to resolve a session for a revoked device', async () => {
    await db.migratorPool.query('UPDATE devices SET revoked_at = now() WHERE id = $1', [
      aliceDeviceId,
    ]);
    const { rows } = await db.migratorPool.query('SELECT * FROM resolve_device_session($1)', [
      aliceDeviceId,
    ]);
    expect(rows).toHaveLength(0);

    await db.migratorPool.query('UPDATE devices SET revoked_at = NULL WHERE id = $1', [
      aliceDeviceId,
    ]);
  });
});
