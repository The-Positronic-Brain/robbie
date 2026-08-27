import type { Pool } from 'pg';

/**
 * Development fixture: two organizations that must never see each other.
 *
 * This is not decorative sample data — it is the fixture the RLS non-interference suite
 * (§8.4) asserts against, and the one a developer uses to check by hand that Acme's memory
 * and a personal space stay separate. Two tenants is the minimum that can demonstrate
 * isolation at all; one tenant proves nothing.
 *
 * IDs are fixed so tests and manual curl sessions can reference them without a lookup.
 */

export const SEED = {
  alice: {
    userId: '01930000-0000-7000-8000-00000000000a',
    email: 'alice@example.test',
    organizationId: '01930000-0000-7000-8000-0000000000a0',
    organizationSlug: 'acme',
    spaceId: '01930000-0000-7000-8000-0000000000a1',
    spaceSlug: 'acme-project',
    deviceId: '01930000-0000-7000-8000-0000000000ad',
    subject: 'alice',
  },
  bob: {
    userId: '01930000-0000-7000-8000-00000000000b',
    email: 'bob@example.test',
    organizationId: '01930000-0000-7000-8000-0000000000b0',
    organizationSlug: 'globex',
    spaceId: '01930000-0000-7000-8000-0000000000b1',
    spaceSlug: 'globex-project',
    deviceId: '01930000-0000-7000-8000-0000000000bd',
    subject: 'bob',
  },
} as const;

export const DEV_ISSUER = 'https://dev-issuer.robbie.localhost';

/** Idempotent: safe to run repeatedly against the same database. */
export async function seed(pool: Pool, issuer = DEV_ISSUER): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    for (const person of [SEED.alice, SEED.bob]) {
      await client.query(
        `INSERT INTO users (id, display_name, email) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO NOTHING`,
        [person.userId, person.subject, person.email],
      );
      await client.query(
        `INSERT INTO auth_identities (user_id, issuer, subject, email) VALUES ($1, $2, $3, $4)
         ON CONFLICT (issuer, subject) DO NOTHING`,
        [person.userId, issuer, person.subject, person.email],
      );
      await client.query(
        `INSERT INTO organizations (id, slug, name, kind) VALUES ($1, $2, $3, 'shared')
         ON CONFLICT (id) DO NOTHING`,
        [person.organizationId, person.organizationSlug, person.organizationSlug],
      );
      await client.query(
        `INSERT INTO organization_memberships (organization_id, user_id, role)
         VALUES ($1, $2, 'owner') ON CONFLICT (organization_id, user_id) DO NOTHING`,
        [person.organizationId, person.userId],
      );
      await client.query(
        `INSERT INTO spaces (id, organization_id, slug, name, kind)
         VALUES ($1, $2, $3, $4, 'project') ON CONFLICT (id) DO NOTHING`,
        [person.spaceId, person.organizationId, person.spaceSlug, person.spaceSlug],
      );
      await client.query(
        `INSERT INTO space_memberships (space_id, user_id, role)
         VALUES ($1, $2, 'owner') ON CONFLICT (space_id, user_id) DO NOTHING`,
        [person.spaceId, person.userId],
      );
      await client.query(
        `INSERT INTO devices (id, user_id, name, platform)
         VALUES ($1, $2, $3, 'cli') ON CONFLICT (id) DO NOTHING`,
        [person.deviceId, person.userId, `${person.subject}-dev-device`],
      );
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
