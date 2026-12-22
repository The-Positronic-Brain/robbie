import type { Pool } from 'pg';
import { hashClientSecret } from '@robbie-brain/domain';

/**
 * Development fixture: two organizations that must never see each other.
 *
 * This is not decorative sample data — it is the fixture the RLS non-interference suite
 * (§8.4) asserts against, and the one a developer uses to check by hand that an organization's memory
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
    /**
     * An agent working in Alice's space, with a grant (spec §7.4). Agents get access from
     * grants alone — never by borrowing the permissions of whoever configured them (§7.5).
     */
    servicePrincipalId: '01930000-0000-7000-8000-0000000000a5',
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
    servicePrincipalId: '01930000-0000-7000-8000-0000000000b5',
  },
} as const;

export const DEV_ISSUER = 'https://dev-issuer.robbie.localhost';

/**
 * The client secret for both seeded agents. Development only — a real installation issues a
 * secret once at registration and stores only its hash (spec §7.5).
 */
export const DEV_CLIENT_SECRET = 'dev-worker-secret-change-me';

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

      // A registered agent, and the write grant that lets it act in this space. The grant is
      // the whole of its authority: revoke the row and the agent goes inert.
      await client.query(
        `INSERT INTO service_principals (id, organization_id, name, kind, client_id,
                                         secret_hash, is_compute_worker, capabilities)
         -- The development installation's compute worker, so a space created through the API is
         -- granted to it (ADR 0026) and its captures are processed.
         VALUES ($1, $2, $3, 'worker', $4, $5, true,
                 '["claim.propose", "embed", "transcribe", "extract_claims",
                   "extract_entities", "title_note"]'::jsonb)
         -- Refresh the credential on re-seed rather than DO NOTHING: an existing development
         -- database would otherwise keep whatever hash it was first created with, and the
         -- agent would fail to authenticate for reasons nothing in the output explains.
         ON CONFLICT (id) DO UPDATE
           SET secret_hash = EXCLUDED.secret_hash,
               is_compute_worker = EXCLUDED.is_compute_worker,
               capabilities = EXCLUDED.capabilities`,
        [
          person.servicePrincipalId,
          person.organizationId,
          `${person.subject}-agent`,
          `${person.subject}-agent`,
          // The column holds hashes. Seeding a placeholder made the auth path untestable.
          hashClientSecret(DEV_CLIENT_SECRET),
        ],
      );
      await client.query(
        `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                             granted_by, reason)
         SELECT $1, $2, 'service_principal', $3, 'write', $4, 'Development seed'
         WHERE NOT EXISTS (
           SELECT 1 FROM grants
           WHERE subject_type = 'service_principal' AND subject_id = $3 AND space_id = $2
         )`,
        [person.organizationId, person.spaceId, person.servicePrincipalId, person.userId],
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
