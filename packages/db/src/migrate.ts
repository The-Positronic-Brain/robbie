import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

/**
 * A deliberately small migration runner (spec §6.1: "migraciones SQL versionadas").
 *
 * Plain .sql files rather than a framework, because migration 0005 is the security boundary
 * of the whole system: policies, FORCE ROW LEVEL SECURITY and SECURITY DEFINER functions are
 * things a reviewer must be able to read as SQL, not infer from a builder DSL.
 *
 * Each version is a pair: NNNN_name.up.sql and NNNN_name.down.sql. Both are required, so
 * every migration is reversible and CI can assert up → down → up.
 */

const MIGRATIONS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../infra/migrations',
);

export interface Migration {
  version: string;
  name: string;
  upPath: string;
  downPath: string;
}

export async function discoverMigrations(dir = MIGRATIONS_DIR): Promise<Migration[]> {
  const entries = await readdir(dir);
  const ups = entries.filter((f) => f.endsWith('.up.sql')).sort();

  return ups.map((file) => {
    const base = file.replace(/\.up\.sql$/, '');
    const version = base.slice(0, base.indexOf('_'));
    const downFile = `${base}.down.sql`;
    if (!entries.includes(downFile)) {
      throw new Error(`Migration ${base} has no .down.sql — every migration must be reversible`);
    }
    return {
      version,
      name: base,
      upPath: path.join(dir, file),
      downPath: path.join(dir, downFile),
    };
  });
}

async function ensureBookkeeping(pool: Pool): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now(),
      checksum   text NOT NULL
    )
  `);
}

async function appliedVersions(pool: Pool): Promise<Map<string, string>> {
  const { rows } = await pool.query<{ version: string; checksum: string }>(
    'SELECT version, checksum FROM schema_migrations',
  );
  return new Map(rows.map((r) => [r.version, r.checksum]));
}

const checksum = (sql: string) => createHash('sha256').update(sql).digest('hex');

/**
 * Earlier checksums of a migration whose file changed in a comment only, accepted as the same
 * migration.
 *
 * The rule below stays: editing applied SQL is an error. This is the record of the one time it
 * happened anyway — the package rename to `@robbie-brain` touched a comment in 0021, so a
 * database migrated before the rename refused every later migration. The SQL that runs is
 * byte-for-byte the same apart from that comment. Add to this list only for a change that
 * cannot alter what the migration does, and say what changed.
 */
const EQUIVALENT_CHECKSUMS: Record<string, readonly string[]> = {
  // 0021_attention: "@robbie/domain" -> "@robbie-brain/domain" in a comment (2026-12-16).
  '0021': ['8c9acd2803e2af614405466f52c31639dd1d1c1518ad46da37f184f278eb1cbc'],
};

/** Whether a recorded checksum is this file's, or a recorded comment-only predecessor of it. */
export function sameMigration(version: string, recorded: string, current: string): boolean {
  return recorded === current || (EQUIVALENT_CHECKSUMS[version] ?? []).includes(recorded);
}

/**
 * Apply every pending migration, each in its own transaction so a failure leaves the database
 * at the last good version rather than half-migrated.
 *
 * An already-applied migration whose file has since changed is a hard error: editing applied
 * SQL means production and a fresh install would diverge silently.
 */
export async function migrateUp(pool: Pool, dir?: string): Promise<string[]> {
  await ensureBookkeeping(pool);
  const migrations = await discoverMigrations(dir);
  const applied = await appliedVersions(pool);
  const ran: string[] = [];

  for (const migration of migrations) {
    const sql = await readFile(migration.upPath, 'utf8');
    const sum = checksum(sql);
    const previous = applied.get(migration.version);

    if (previous !== undefined) {
      if (!sameMigration(migration.version, previous, sum)) {
        throw new Error(
          `Migration ${migration.name} was already applied but its file has changed ` +
            `(recorded ${previous.slice(0, 12)}, found ${sum.slice(0, 12)}). ` +
            `Add a new migration instead of editing an applied one.`,
        );
      }
      continue;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)', [
        migration.version,
        sum,
      ]);
      await client.query('COMMIT');
      ran.push(migration.name);
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`Migration ${migration.name} failed: ${(error as Error).message}`, {
        cause: error,
      });
    } finally {
      client.release();
    }
  }
  return ran;
}

/** Roll back the most recently applied migration, or `steps` of them, newest first. */
export async function migrateDown(pool: Pool, steps = 1, dir?: string): Promise<string[]> {
  await ensureBookkeeping(pool);
  const migrations = await discoverMigrations(dir);
  const applied = await appliedVersions(pool);
  const reverted: string[] = [];

  const pending = migrations
    .filter((m) => applied.has(m.version))
    .reverse()
    .slice(0, steps);

  for (const migration of pending) {
    const sql = await readFile(migration.downPath, 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('DELETE FROM schema_migrations WHERE version = $1', [migration.version]);
      await client.query('COMMIT');
      reverted.push(migration.name);
    } catch (error) {
      await client.query('ROLLBACK');
      throw new Error(`Rollback of ${migration.name} failed: ${(error as Error).message}`, {
        cause: error,
      });
    } finally {
      client.release();
    }
  }
  return reverted;
}

export async function migrationStatus(
  pool: Pool,
  dir?: string,
): Promise<{ version: string; name: string; applied: boolean }[]> {
  await ensureBookkeeping(pool);
  const migrations = await discoverMigrations(dir);
  const applied = await appliedVersions(pool);
  return migrations.map((m) => ({
    version: m.version,
    name: m.name,
    applied: applied.has(m.version),
  }));
}
