import { afterAll, beforeAll, expect, it } from 'vitest';
import { permissionLevel, spaceRoleLevel } from '@robbie-brain/domain';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Spec §8.1 asks for authorization in the handler AND in the database. Two implementations of
 * one rule is defence in depth only while they agree; the moment they drift, one layer is
 * quietly more permissive than the other and the weaker one decides.
 *
 * So the TypeScript tables in @robbie-brain/domain and the SQL functions in migration 0005 are
 * evaluated over the same matrix and required to produce identical answers.
 */

let db: TestDatabase;

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const PERMISSIONS = [
  'read',
  'write',
  'create',
  'update',
  'delete',
  'admin',
  'claims.read',
  'claims.write',
  'evidence.delete',
  // Unknown verbs must fail closed in both implementations.
  'wat',
  'evidence.frobnicate',
];

const ROLES = ['reader', 'contributor', 'editor', 'owner', 'nonsense'];

it('permission levels agree between TypeScript and SQL', async () => {
  for (const permission of PERMISSIONS) {
    const { rows } = await db.migratorPool.query<{ level: number }>(
      'SELECT app_permission_level($1) AS level',
      [permission],
    );
    expect(rows[0]!.level, `permission level mismatch for "${permission}"`).toBe(
      permissionLevel(permission),
    );
  }
});

it('space role levels agree between TypeScript and SQL', async () => {
  for (const role of ROLES) {
    const { rows } = await db.migratorPool.query<{ level: number }>(
      'SELECT app_space_role_level($1) AS level',
      [role],
    );
    expect(rows[0]!.level, `role level mismatch for "${role}"`).toBe(spaceRoleLevel(role));
  }
});

it('has_space_permission pins its search_path (spec §8.3)', async () => {
  // A SECURITY DEFINER function without a fixed search_path can be hijacked by a caller who
  // creates a shadowing object in a schema earlier on the path.
  const { rows } = await db.migratorPool.query<{ proname: string; config: string[] | null }>(
    `SELECT proname, proconfig AS config FROM pg_proc
     WHERE proname IN ('has_space_permission','resolve_auth_identity','list_user_organizations',
                       'list_user_spaces','resolve_user_device')`,
  );
  expect(rows.length).toBeGreaterThanOrEqual(5);
  for (const fn of rows) {
    expect(fn.config?.join(','), `${fn.proname} must pin search_path`).toContain('search_path=');
  }
});

it('every SECURITY DEFINER function searches pg_temp last', async () => {
  // Unlisted, pg_temp is searched FIRST for tables, and any role may create a temporary "users".
  const { rows } = await db.migratorPool.query<{ name: string; path: string | null }>(
    `SELECT p.oid::regprocedure::text AS name,
            (SELECT c FROM unnest(p.proconfig) c WHERE c LIKE 'search_path=%') AS path
       FROM pg_proc p
      WHERE p.prosecdef AND p.pronamespace = 'public'::regnamespace
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
  );
  expect(rows.length).toBeGreaterThan(40);
  expect(rows.filter((fn) => fn.path !== 'search_path=pg_catalog, public, pg_temp')).toEqual([]);
});
