import { randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { generateSetupCode, hashClientSecret, hashSetupCode } from '@robbie-brain/domain';

/**
 * The first administrator of an installation, and the way back in for one (ADR 0026).
 *
 * Both run from the server's command line as the migrator. There is no HTTP route for either:
 * an unauthenticated "become the administrator" is a race anybody on the network can win.
 */

const SETUP_CODE_MINUTES = 24 * 60;
/** Any fixed number: two of these commands at once would each see no administrator. */
const ADMIN_LOCK = 26_032;

export class AdminError extends Error {}

export interface Administrator {
  userId: string;
  displayName: string;
  username: string | null;
  organizationId: string;
  organization: string;
  role: string;
  disabled: boolean;
}

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [ADMIN_LOCK]);
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

const administrators = async (client: Pool | PoolClient): Promise<Administrator[]> => {
  const { rows } = await client.query<Administrator>(
    `SELECT u.id AS "userId", u.display_name AS "displayName", u.username,
            o.id AS "organizationId", o.name AS organization, om.role,
            u.disabled_at IS NOT NULL AS disabled
       FROM organization_memberships om
       JOIN users u ON u.id = om.user_id AND u.deleted_at IS NULL
       JOIN organizations o ON o.id = om.organization_id AND o.deleted_at IS NULL
      WHERE om.role IN ('owner', 'admin')
      ORDER BY o.created_at, om.created_at`,
  );
  return rows;
};

export const listAdministrators = (pool: Pool): Promise<Administrator[]> => administrators(pool);

function requireUsername(username: string): string {
  if (!/^[a-z0-9][a-z0-9._-]{1,31}$/i.test(username)) {
    throw new AdminError(
      'A username is 2 to 32 letters, digits, dots, dashes or underscores, and starts with a ' +
        'letter or digit.',
    );
  }
  return username.toLowerCase();
}

function requireName(value: string, what: string, max: number): string {
  const name = value.trim();
  if (!name || name.length > max) {
    throw new AdminError(`${what} needs between 1 and ${max} characters.`);
  }
  return name;
}

export interface Initialized {
  organizationId: string;
  userId: string;
  username: string;
  setupCode: string;
  setupCodeExpiresAt: Date;
  workerClientId: string;
  workerClientSecret: string;
}

/** An organization, its owner with a personal space, and the principal its worker runs as. */
export async function initializeInstallation(
  pool: Pool,
  input: { organization: string; displayName: string; username: string },
): Promise<Initialized> {
  const username = requireUsername(input.username);
  const organization = requireName(input.organization, 'The organization name', 200);
  const displayName = requireName(input.displayName, 'The display name', 100);

  return inTransaction(pool, async (client) => {
    if ((await administrators(client)).some((person) => person.username !== null)) {
      throw new AdminError(
        'This installation already has a local administrator. They can create more people; if ' +
          'they are locked out, use `pnpm admin:recover`.',
      );
    }

    const stem = organization
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 40)
      .replace(/^-+|-+$/g, '');
    const org = await client.query<{ id: string }>(
      `INSERT INTO organizations (slug, name, kind) VALUES ($1, $2, 'shared') RETURNING id`,
      [`${stem || 'home'}-${randomBytes(4).toString('hex')}`, organization],
    );
    const organizationId = org.rows[0]!.id;

    // Before the person, so their personal space is granted to it like every later one.
    const workerClientId = `worker-${randomBytes(6).toString('hex')}`;
    const workerClientSecret = randomBytes(32).toString('base64url');
    await client.query(
      `INSERT INTO service_principals (organization_id, name, kind, client_id, secret_hash,
                                       is_compute_worker, capabilities)
       VALUES ($1, 'Compute worker', 'worker', $2, $3, true,
               '["claim.propose", "embed", "transcribe", "extract_claims", "extract_entities",
                 "title_note"]'::jsonb)`,
      [organizationId, workerClientId, hashClientSecret(workerClientSecret)],
    );

    const setupCode = generateSetupCode();
    const person = await client
      .query<{ user_id: string; expires_at: Date }>(
        `SELECT * FROM app_new_person($1, NULL, $2, $3, 'owner', $4, $5)`,
        [organizationId, displayName, username, hashSetupCode(setupCode), SETUP_CODE_MINUTES],
      )
      .catch(rethrowRefusal);
    const created = person.rows[0]!;
    return {
      organizationId,
      userId: created.user_id,
      username,
      setupCode,
      setupCodeExpiresAt: created.expires_at,
      workerClientId,
      workerClientSecret,
    };
  });
}

/**
 * A setup code for an administrator who cannot sign in.
 *
 * Also how somebody who has administered since before local accounts gets one: they are named by
 * id, and given a username. The account and everything in it stay the same.
 */
export async function recoverAdministrator(
  pool: Pool,
  who: { username: string } | { userId: string; newUsername?: string },
): Promise<{ username: string; setupCode: string; expiresAt: Date }> {
  return inTransaction(pool, async (client) => {
    const person = (await administrators(client)).find((candidate) =>
      'username' in who
        ? candidate.username === who.username.toLowerCase()
        : candidate.userId === who.userId,
    );
    if (!person) throw new AdminError('No owner or admin matches that.');
    if (person.disabled) {
      throw new AdminError('That account is disabled. Another administrator has to enable it.');
    }
    // The same first lock as every function that touches an account's credentials.
    await client.query('SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE', [person.userId]);

    let username = person.username;
    if (username === null) {
      if ('username' in who || !who.newUsername) {
        throw new AdminError('That administrator has no username yet. Give one with --username.');
      }
      username = requireUsername(who.newUsername);
      await client
        .query('UPDATE users SET username = $2, updated_at = now() WHERE id = $1', [
          person.userId,
          username,
        ])
        .catch((error: { code?: string }) => {
          if (error.code === '23505') throw new AdminError('That username is already taken.');
          throw error;
        });
      await client.query(
        `INSERT INTO auth_identities (user_id, issuer, subject)
         VALUES ($1::uuid, 'urn:robbie:local', $1::uuid::text) ON CONFLICT (issuer, subject) DO NOTHING`,
        [person.userId],
      );
    }

    const setupCode = generateSetupCode();
    const { rows } = await client.query<{ expires_at: Date }>(
      'SELECT app_new_setup_code($1, NULL, $2, $3) AS expires_at',
      [person.userId, hashSetupCode(setupCode), SETUP_CODE_MINUTES],
    );
    // No actor: whoever has the server's shell. The entry says that it was done from there.
    await client.query(
      `SELECT app_audit($1, NULL, NULL, 'person.setup_code', 'user', $2, '{"via": "cli"}'::jsonb)`,
      [person.organizationId, person.userId],
    );
    return { username, setupCode, expiresAt: rows[0]!.expires_at };
  });
}

function rethrowRefusal(error: { code?: string; message: string }): never {
  if (error.code?.startsWith('RB')) throw new AdminError(error.message);
  throw error;
}
