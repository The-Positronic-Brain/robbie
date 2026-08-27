/**
 * Database configuration.
 *
 * Two connection identities, per spec §8.2:
 *   migrator — owns the schema, runs DDL. Used only by the migration CLI.
 *   app      — the runtime pool. Non-owner, NOBYPASSRLS, cannot run DDL.
 *
 * They are separate env vars rather than one URL with a role switch, so that a misconfigured
 * deployment fails to start instead of silently running the API with schema-owner rights —
 * the one mistake that would void every policy in migration 0005.
 */

export interface DbConfig {
  connectionString: string;
  applicationName: string;
  maxConnections: number;
  statementTimeoutMs: number;
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function optionalInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) throw new Error(`${name} must be an integer, got: ${raw}`);
  return parsed;
}

/** The runtime pool used by brain-api. Subject to every RLS policy. */
export function appConfig(): DbConfig {
  return {
    connectionString: required('ROBBIE_DATABASE_URL'),
    applicationName: 'robbie.brain-api',
    maxConnections: optionalInt('ROBBIE_DB_POOL_MAX', 10),
    statementTimeoutMs: optionalInt('ROBBIE_DB_STATEMENT_TIMEOUT_MS', 15_000),
  };
}

/** brain-worker's pool. Same policies, plus the outbox lease policy scoped to its role. */
export function workerConfig(): DbConfig {
  return {
    connectionString: process.env.ROBBIE_WORKER_DATABASE_URL ?? required('ROBBIE_DATABASE_URL'),
    applicationName: 'robbie.brain-worker',
    maxConnections: optionalInt('ROBBIE_DB_POOL_MAX', 5),
    statementTimeoutMs: optionalInt('ROBBIE_DB_STATEMENT_TIMEOUT_MS', 60_000),
  };
}

/** Migration identity. Never used to serve a request. */
export function migratorConfig(): DbConfig {
  return {
    connectionString: required('ROBBIE_MIGRATOR_DATABASE_URL'),
    applicationName: 'robbie.migrator',
    maxConnections: 1,
    statementTimeoutMs: optionalInt('ROBBIE_MIGRATION_TIMEOUT_MS', 300_000),
  };
}
