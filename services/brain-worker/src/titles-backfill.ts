import type { Pool } from 'pg';
import { applyDerivedTitle, enqueueTitleJob, withTenantTransaction } from '@robbie-brain/db';

/**
 * Give titles to the notes that were captured before titles were derived (migration 0031).
 *
 * Idempotent: it only looks at live notes with no title of their own, and it only ever writes
 * `auto_title`, so running it twice changes nothing the second time, and a title a person set
 * (before or during the run) is never touched.
 *
 * Two identities, on purpose. `listPool` (the migrator) is used only to list organizations and
 * spaces: those tables are not FORCE row-level secured, and the worker role sees nothing without
 * a tenant context. Every note is read and written through `workPool` (the worker role) under
 * that space's own tenant context, so the same policies apply as for any job brain-worker runs.
 */

const BATCH = 200;

export interface BackfillResult {
  spaces: number;
  /** Notes that got a deterministic title. */
  titled: number;
  /** Notes with no title and no usable text (nothing to derive it from). */
  skipped: number;
  /** `title_note` jobs queued (only with `model`). */
  queued: number;
}

export async function backfillTitles(
  pools: { listPool: Pool; workPool: Pool },
  options: { model: boolean },
): Promise<BackfillResult> {
  const result: BackfillResult = { spaces: 0, titled: 0, skipped: 0, queued: 0 };
  const spaces = await pools.listPool.query<{ organization_id: string; id: string }>(
    'SELECT organization_id, id FROM spaces WHERE deleted_at IS NULL ORDER BY id',
  );

  for (const space of spaces.rows) {
    result.spaces += 1;
    const tenant = {
      userId: null,
      organizationId: space.organization_id,
      spaceIds: [space.id],
    };

    // Keyset pagination: a note with nothing to derive a title from stays untitled, and must not
    // be selected again forever.
    let after = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const batch = await withTenantTransaction(pools.workPool, tenant, async (client) => {
        const { rows } = await client.query<{ id: string; kind: string }>(
          `SELECT e.id, e.kind FROM evidence e
            WHERE e.space_id = $1 AND e.deleted_at IS NULL AND e.title IS NULL
              AND e.auto_title IS NULL AND e.id > $2
              AND EXISTS (SELECT 1 FROM document_segments s
                           WHERE s.evidence_id = e.id AND s.deleted_at IS NULL)
            ORDER BY e.id LIMIT $3`,
          [space.id, after, BATCH],
        );
        for (const note of rows) {
          const title = await applyDerivedTitle(
            client,
            note.id,
            note.kind === 'audio' ? 'transcript' : 'text',
          );
          if (title === null) result.skipped += 1;
          else result.titled += 1;
        }
        return rows;
      });
      if (batch.length === 0) break;
      after = batch[batch.length - 1]!.id;
    }

    if (!options.model) continue;
    // A model's title for every untitled note that does not have one yet, derived or not.
    let last = '00000000-0000-0000-0000-000000000000';
    for (;;) {
      const batch = await withTenantTransaction(pools.workPool, tenant, async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `SELECT e.id FROM evidence e
            WHERE e.space_id = $1 AND e.deleted_at IS NULL AND e.title IS NULL
              AND e.auto_title_source IS DISTINCT FROM 'model' AND e.id > $2
            ORDER BY e.id LIMIT $3`,
          [space.id, last, BATCH],
        );
        for (const note of rows) {
          if (
            await enqueueTitleJob(
              client,
              { organizationId: space.organization_id, spaceId: space.id },
              note.id,
            )
          ) {
            result.queued += 1;
          }
        }
        return rows;
      });
      if (batch.length === 0) break;
      last = batch[batch.length - 1]!.id;
    }
  }
  return result;
}
