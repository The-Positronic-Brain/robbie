import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import pg from 'pg';
import { migrateUp, seed } from '@robbie-brain/db';

/**
 * A disposable PostgreSQL with the real schema, for integration and RLS tests.
 *
 * Testcontainers rather than a shared development database, because the RLS suite asserts
 * that a user sees *nothing* — an assertion that passes trivially against a database whose
 * state you do not control. Every run starts from migrations and the two-tenant seed.
 *
 * The migrations are the same files the deployment applies. Testing isolation against a
 * hand-written schema would prove only that the test's schema is correct.
 */

export interface TestDatabase {
  container: StartedTestContainer;
  /** Connects as the schema owner. Bypasses non-FORCE policies — use only for setup. */
  migratorPool: pg.Pool;
  /** Connects as robbie_app: non-owner, NOBYPASSRLS. This is what the API uses. */
  appPool: pg.Pool;
  /** Connects as robbie_worker: as above, plus the cross-tenant outbox lease policy. */
  workerPool: pg.Pool;
  stop: () => Promise<void>;
}

const MIGRATOR_PASSWORD = 'test-migrator';
const APP_PASSWORD = 'test-app';
const WORKER_PASSWORD = 'test-worker';

export async function startTestDatabase(): Promise<TestDatabase> {
  const container = await new GenericContainer('pgvector/pgvector:pg18')
    .withEnvironment({
      POSTGRES_USER: 'robbie_migrator',
      POSTGRES_PASSWORD: MIGRATOR_PASSWORD,
      POSTGRES_DB: 'robbie',
    })
    .withExposedPorts(5432)
    // The postgres entrypoint starts, initialises, then restarts. Waiting for the readiness
    // line twice avoids connecting during that window, which fails with a confusing
    // "the database system is shutting down".
    .withWaitStrategy(
      Wait.forLogMessage(/database system is ready to accept connections/, 2).withStartupTimeout(
        120_000,
      ),
    )
    .start();

  const host = container.getHost();
  const port = container.getMappedPort(5432);
  const url = (user: string, password: string) =>
    `postgres://${user}:${password}@${host}:${port}/robbie`;

  const migratorPool = new pg.Pool({
    connectionString: url('robbie_migrator', MIGRATOR_PASSWORD),
  });

  // Migration 0001 creates these roles NOLOGIN; a deployment grants them a login separately
  // (infra/compose/init-roles.sh). Tests do the same thing after migrating.
  await migrateUp(migratorPool);
  await migratorPool.query(`ALTER ROLE robbie_app LOGIN PASSWORD '${APP_PASSWORD}'`);
  await migratorPool.query(`ALTER ROLE robbie_worker LOGIN PASSWORD '${WORKER_PASSWORD}'`);
  await seed(migratorPool);

  const appPool = new pg.Pool({ connectionString: url('robbie_app', APP_PASSWORD) });
  const workerPool = new pg.Pool({ connectionString: url('robbie_worker', WORKER_PASSWORD) });

  // `pool.end()` resolves when the pool has let go of its connections, not when their sockets are
  // closed, so PostgreSQL shutting down can still reach one. Only then is that expected.
  let stopping = false;
  for (const pool of [migratorPool, appPool, workerPool]) {
    pool.on('error', (error) => {
      if (!stopping) throw error;
    });
  }

  return {
    container,
    migratorPool,
    appPool,
    workerPool,
    stop: async () => {
      stopping = true;
      await Promise.allSettled([migratorPool.end(), appPool.end(), workerPool.end()]);
      await container.stop();
    },
  };
}
