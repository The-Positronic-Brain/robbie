import type { Pool } from 'pg';
import { withTenantTransaction } from '@robbie-brain/db';
import type { ChangeItem } from '@robbie-brain/contracts';

/**
 * The change feed (spec §17.2 GET /v1/changes).
 *
 * The cursor is the event `sequence` — a single installation-wide bigserial. Spec §17.2
 * requires it to be "opaco, ordenado por servidor y scoped", so it is base64url-encoded
 * rather than exposed as a number. That is not obfuscation for its own sake: a client that
 * learns the cursor is an integer will eventually do arithmetic on it, and the moment the
 * ordering changes, that client breaks in a way we cannot see.
 *
 * Scoping still comes from RLS, so a cursor forged by another tenant yields their own rows,
 * not ours.
 */

export function encodeCursor(sequence: string): string {
  return Buffer.from(`v1:${sequence}`, 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): string {
  const raw = Buffer.from(cursor, 'base64url').toString('utf8');
  const [version, sequence] = raw.split(':');
  if (version !== 'v1' || !sequence || !/^\d+$/.test(sequence)) {
    throw new Error('Malformed cursor');
  }
  return sequence;
}

export interface ChangesPage {
  items: ChangeItem[];
  next_cursor: string | null;
}

export async function readChanges(
  pool: Pool,
  ctx: { userId: string; organizationId: string; spaceIds: readonly string[] },
  options: { cursor?: string; limit?: number } = {},
): Promise<ChangesPage> {
  const limit = Math.min(options.limit ?? 100, 500);
  const after = options.cursor ? decodeCursor(options.cursor) : '0';

  return withTenantTransaction(
    pool,
    { userId: ctx.userId, organizationId: ctx.organizationId, spaceIds: ctx.spaceIds },
    async (client) => {
      const { rows } = await client.query<{
        sequence: string;
        event_type: string;
        aggregate_type: string;
        aggregate_id: string;
        space_id: string;
        occurred_at: string;
        payload: unknown;
      }>(
        `SELECT sequence, event_type, aggregate_type, aggregate_id, space_id,
                occurred_at, payload
         FROM events
         WHERE organization_id = $1
           AND space_id = ANY($2::uuid[])
           AND sequence > $3::bigint
         ORDER BY sequence
         LIMIT $4`,
        [ctx.organizationId, ctx.spaceIds, after, limit],
      );

      const items: ChangeItem[] = rows.map((row) => ({
        sequence: Number(row.sequence),
        event_type: row.event_type,
        aggregate_type: row.aggregate_type,
        aggregate_id: row.aggregate_id,
        space_id: row.space_id,
        occurred_at: row.occurred_at,
        payload: row.payload,
      }));

      const last = rows.at(-1);
      return {
        items,
        // A full page implies more may follow; a short page means the client is caught up and
        // should switch to the WebSocket rather than polling.
        next_cursor: last && rows.length === limit ? encodeCursor(last.sequence) : null,
      };
    },
  );
}
