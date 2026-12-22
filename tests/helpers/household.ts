import type pg from 'pg';
import { SEED, withTenantTransaction, type TenantClient } from '@robbie-brain/db';
import {
  generateSessionToken,
  generateSetupCode,
  hashClientSecret,
  hashPassword,
  hashSessionToken,
  hashSetupCode,
} from '@robbie-brain/domain';
import type { TestDatabase } from './database.js';

/**
 * Three people in ONE organization (ADR 0026).
 *
 * The seed's two tenants prove that organizations are separate. They cannot prove anything about
 * two people who share one, which is where every check that only compares organization_id leaks.
 */

export const PASSWORD = 'a perfectly fine passphrase';

export interface Person {
  userId: string;
  username: string;
  personalSpaceId: string;
  /** A live browser session, as the login route would have issued it. */
  token: string;
}

export interface Household {
  organizationId: string;
  workerId: string;
  /** Organization owner. "The administrator" throughout. */
  ines: Person;
  /** Plain members. */
  lucia: Person;
  mariana: Person;
}

export const as = <T>(
  pool: pg.Pool,
  organizationId: string,
  userId: string,
  spaceIds: string[],
  work: (client: TenantClient) => Promise<T>,
): Promise<T> => withTenantTransaction(pool, { userId, organizationId, spaceIds }, work);

/** Calls one of 0032's functions as somebody, and returns its rows. */
export async function call<T extends pg.QueryResultRow = Record<string, unknown>>(
  db: TestDatabase,
  organizationId: string,
  userId: string,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  return as(db.appPool, organizationId, userId, [], async (client) => {
    const { rows } = await client.query<T>(sql, params);
    return rows;
  });
}

export async function addPerson(
  db: TestDatabase,
  organizationId: string,
  name: string,
  role: string,
): Promise<Person> {
  const code = hashSetupCode(generateSetupCode());
  const username = name.toLowerCase();
  const { rows } = await db.migratorPool.query<{ user_id: string }>(
    'SELECT user_id FROM app_new_person($1, NULL, $2, $3, $4, $5, 60)',
    [organizationId, name, username, role, code],
  );
  const userId = rows[0]!.user_id;
  const token = generateSessionToken();
  await db.appPool.query('SELECT * FROM redeem_setup_code($1, $2, $3, 3600, 3600)', [
    code,
    await hashPassword(PASSWORD),
    hashSessionToken(token),
  ]);
  const space = await db.migratorPool.query<{ space_id: string }>(
    'SELECT space_id FROM space_memberships WHERE user_id = $1',
    [userId],
  );
  return { userId, username, personalSpaceId: space.rows[0]!.space_id, token };
}

export async function createHousehold(db: TestDatabase): Promise<Household> {
  const org = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO organizations (slug, name, kind) VALUES ('meridian', 'Meridian', 'shared')
     RETURNING id`,
  );
  const organizationId = org.rows[0]!.id;
  const worker = await db.migratorPool.query<{ id: string }>(
    `INSERT INTO service_principals (organization_id, name, kind, client_id, secret_hash,
                                     is_compute_worker, capabilities)
     VALUES ($1, 'Compute worker', 'worker', 'meridian-worker', $2, true,
             '["claim.propose", "embed", "transcribe", "extract_claims", "extract_entities",
               "title_note"]'::jsonb)
     RETURNING id`,
    [organizationId, hashClientSecret('household-worker-secret')],
  );
  return {
    organizationId,
    workerId: worker.rows[0]!.id,
    ines: await addPerson(db, organizationId, 'Ines', 'owner'),
    lucia: await addPerson(db, organizationId, 'Lucia', 'member'),
    mariana: await addPerson(db, organizationId, 'Mariana', 'member'),
  };
}

/** The seed's other organization, for the cross-organization cases. */
export const OUTSIDER = SEED.bob;
