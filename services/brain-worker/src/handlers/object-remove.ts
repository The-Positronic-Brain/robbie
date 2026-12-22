import { rm } from 'node:fs/promises';
import { OBJECT_LOCK_KEY_SQL, objectFilePath } from '@robbie-brain/db';
import type { JobHandler } from '../queue.js';

/**
 * Remove the file of a deleted note (ADR 0031), once no note anywhere holds the same bytes.
 *
 * Queued with no practical limit of attempts: a store that is read-only or not mounted leaves
 * the job pending, never done.
 */
export const objectRemoveHandler: JobHandler = async (client, job) => {
  const hash = (job.payload as { content_hash?: string }).content_hash;
  if (!hash) return;
  // No default: looking in the wrong directory would find nothing and call it removed.
  const root = process.env.ROBBIE_OBJECT_STORE_ROOT;
  if (!root) throw new Error('ROBBIE_OBJECT_STORE_ROOT is not set; the file cannot be removed.');

  await client.query(`SELECT pg_advisory_xact_lock(${OBJECT_LOCK_KEY_SQL})`, [hash]);
  const { rows } = await client.query<{ in_use: boolean }>(
    'SELECT app_object_in_use($1) AS in_use',
    [hash],
  );
  if (!rows[0]?.in_use) await rm(objectFilePath(root, hash), { force: true });
  // The digest identifies the content; the finished job does not need to keep it.
  await client.query(`UPDATE outbox_jobs SET payload = '{}'::jsonb WHERE id = $1`, [job.id]);
};
