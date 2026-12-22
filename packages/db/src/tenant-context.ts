import type { Pool, PoolClient } from 'pg';

/**
 * Spec §8.2 — the request context every tenant-scoped transaction runs under.
 *
 * `spaceIds` is the explicitly requested scope (§3.6). It is not "the spaces this user has";
 * it is "the spaces this request asked for". RLS then intersects the two. A request that asks
 * for nothing sees nothing, and a request that asks for a space it cannot read still sees
 * nothing — both were verified against a live database before this code was written.
 */
export interface TenantContext {
  userId: string | null;
  organizationId: string;
  spaceIds: readonly string[];
  servicePrincipalId?: string | null;
  /** This transaction erases a note: it holds its space alone (ADR 0031). */
  erases?: boolean;
  /**
   * PostgreSQL refuses any write in it, so it takes no erasure lock. For a transaction that may
   * wait on another service, which would otherwise hold back a deletion and all behind it.
   */
  readOnly?: boolean;
}

/** A tenant-scoped handle. Deliberately narrower than PoolClient: no transaction control. */
export interface TenantClient {
  // `R` is unconstrained so callers can pass a plain row interface; requiring an index
  // signature would force every caller to widen its types for no benefit.
  query<R = Record<string, unknown>>(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: R[]; rowCount: number }>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * These values are interpolated into SET LOCAL statements, which do not accept bind
 * parameters. Validating them as UUIDs is therefore load-bearing, not decorative: it is the
 * boundary that keeps a crafted organization id from becoming SQL. Nothing but a UUID ever
 * reaches this function, and anything else throws before a statement is built.
 */
function assertUuid(value: string, field: string): string {
  if (!UUID_RE.test(value)) {
    throw new Error(`TenantContext.${field} must be a UUID, refusing to build SET LOCAL`);
  }
  return value;
}

/**
 * Run `fn` inside a transaction carrying the caller's tenant context.
 *
 * This is the ONLY sanctioned way to touch tenant data. Two properties matter:
 *
 *   1. SET LOCAL scopes the settings to this transaction, so context cannot outlive it or
 *      leak into the next request that borrows the same pooled connection (§8.2: "El pool se
 *      usa solo dentro de una transacción para evitar que el contexto de una solicitud
 *      contamine otra").
 *   2. The connection is always released, and always rolled back on failure, so a poisoned
 *      connection never returns to the pool mid-transaction.
 */
/**
 * The erasure lock (ADR 0031), taken before anything is read: shared by every transaction of a
 * space, held alone by the one that deletes a note from it. So nothing can read a note's words
 * and write them down after the note was erased.
 *
 * Only spaces the caller can read are locked, so naming others holds nothing. Always in id order,
 * and before any row or job lock.
 */
async function holdSpaces(client: PoolClient, spaceIds: string[], alone: boolean): Promise<void> {
  const lock = alone ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared';
  await client.query(
    `SELECT ${lock}(hashtextextended('erase:' || held.id::text, 0))
       FROM (SELECT DISTINCT id FROM unnest($1::uuid[]) AS named(id)
              WHERE (app_current_user_id() IS NULL AND app_current_service_principal_id() IS NULL)
                 OR app_can_access_space(id, 'read')
              ORDER BY id) AS held`,
    [spaceIds],
  );
}

export async function withTenantTransaction<T>(
  pool: Pool,
  ctx: TenantContext,
  fn: (client: TenantClient) => Promise<T>,
): Promise<T> {
  const organizationId = assertUuid(ctx.organizationId, 'organizationId');
  const userId = ctx.userId === null ? null : assertUuid(ctx.userId, 'userId');
  const spaceIds = ctx.spaceIds.map((id, i) => assertUuid(id, `spaceIds[${i}]`));
  const servicePrincipalId =
    ctx.servicePrincipalId == null
      ? null
      : assertUuid(ctx.servicePrincipalId, 'servicePrincipalId');

  const client: PoolClient = await pool.connect();
  try {
    await client.query(ctx.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    await client.query(`SET LOCAL app.organization_id = '${organizationId}'`);
    await client.query(`SET LOCAL app.user_id = '${userId ?? ''}'`);
    await client.query(`SET LOCAL app.space_ids = '${spaceIds.join(',')}'`);
    await client.query(`SET LOCAL app.service_principal_id = '${servicePrincipalId ?? ''}'`);

    if (spaceIds.length > 0 && !ctx.readOnly)
      await holdSpaces(client, spaceIds, ctx.erases === true);

    const result = await fn(client as TenantClient);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // The connection is already broken; the pool will discard it on release.
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * For the few operations that legitimately precede tenant resolution: authenticating a token,
 * looking up which organizations a user belongs to, and brain-worker leasing from the
 * installation-wide queue.
 *
 * This does NOT bypass RLS — the connecting role still has NOBYPASSRLS and every policy still
 * applies. It only means no app.* context has been set, which under the policies in migration
 * 0005 means tenant tables return nothing at all. Callers must query the tables that are
 * reachable without context, and nothing else.
 */
export async function withSystemTransaction<T>(
  pool: Pool,
  fn: (client: TenantClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client as TenantClient);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* connection already broken */
    }
    throw error;
  } finally {
    client.release();
  }
}
