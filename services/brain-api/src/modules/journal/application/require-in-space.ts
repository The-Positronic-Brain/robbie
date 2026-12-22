import type { TenantClient } from '@robbie-brain/db';
import { notFound } from '../../../platform/problem.js';
import type { CommandInput } from './command-bus.js';

/**
 * Refuses a command that links to something outside its own space.
 *
 * A foreign key is checked without row security, so an insert alone would accept the id of a
 * mission in somebody else's private space and fail on one that does not exist: a way to ask
 * which ids are real, and a link its readers cannot follow. Both are 404 here (§8.4).
 */
export async function requireInSpace(
  client: TenantClient,
  input: Pick<CommandInput, 'organizationId' | 'spaceId'>,
  table: 'missions' | 'intents' | 'decisions' | 'claims' | 'evidence',
  id: string | null | undefined,
): Promise<void> {
  if (id === null || id === undefined) return;
  const { rows } = await client.query(
    `SELECT 1 FROM ${table}
      WHERE id = $1 AND space_id = $2 AND organization_id = $3 AND deleted_at IS NULL`,
    [id, input.spaceId, input.organizationId],
  );
  if (!rows[0]) throw notFound();
}
