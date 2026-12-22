import pg from 'pg';
import type { DbConfig } from './config.js';

/**
 * pg returns bigint (int8) as a string by default to avoid silent precision loss beyond
 * 2^53. Our `events.sequence` is a bigserial used as the change-stream cursor, and a cursor
 * that loses precision silently skips events. We keep the string representation and convert
 * deliberately at the edges.
 */
pg.types.setTypeParser(pg.types.builtins.INT8, (value: string) => value);

export function createPool(config: DbConfig, onError?: (error: Error) => void): pg.Pool {
  const pool = new pg.Pool({
    connectionString: config.connectionString,
    application_name: config.applicationName,
    max: config.maxConnections,
    statement_timeout: config.statementTimeoutMs,
    idle_in_transaction_session_timeout: 30_000,
  });

  /**
   * pg.Pool emits 'error' when an IDLE connection dies — PostgreSQL restarted, the network
   * dropped, an admin ran pg_terminate_backend. Node's default for an unhandled 'error' event
   * is to throw, which takes the whole process down.
   *
   * That default is wrong for every deployment profile in spec §21. §21.1 explicitly expects
   * the host to be suspended and resumed; §21.2 puts the database on a different machine from
   * the workers. A dropped idle connection is an ordinary event, not a fatal one: the pool
   * discards the broken client and the next checkout opens a fresh one, so the correct
   * response is to record it and carry on.
   */
  pool.on('error', (error: Error) => {
    if (onError) {
      onError(error);
      return;
    }
    console.error(
      JSON.stringify({
        level: 'error',
        component: config.applicationName,
        message: 'idle database connection failed; the pool will reconnect on next use',
        error: error.message,
      }),
    );
  });

  /**
   * The handler above covers idle connections only: the pool takes its listener off a client it
   * hands out. A connection that dies between two statements of a transaction would then end the
   * process. The next statement on it fails and rolls the work back, so this only has to exist.
   */
  pool.on('connect', (client) => {
    client.on('error', () => {});
  });

  return pool;
}

export type { Pool } from 'pg';
