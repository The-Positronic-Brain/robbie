import type pg from 'pg';

/**
 * A space and its owner in one transaction, as 0032 requires: a space nobody owns is refused at
 * commit, whoever writes it. Without `ownerId` it belongs to a new member of the organization, for
 * tests about somebody who is not in it.
 */
export async function addSpace(
  pool: pg.Pool,
  space: { organizationId: string; ownerId?: string; slug: string; kind?: string },
): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    let ownerId = space.ownerId;
    if (!ownerId) {
      const person = await client.query<{ id: string }>(
        `INSERT INTO users (display_name) VALUES ('Mariana') RETURNING id`,
      );
      ownerId = person.rows[0]!.id;
      await client.query(
        `INSERT INTO organization_memberships (organization_id, user_id, role)
         VALUES ($1, $2, 'member')`,
        [space.organizationId, ownerId],
      );
    }
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO spaces (organization_id, slug, name, kind) VALUES ($1, $2, $2, $3)
       RETURNING id`,
      [space.organizationId, space.slug, space.kind ?? 'project'],
    );
    await client.query(
      `INSERT INTO space_memberships (space_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [rows[0]!.id, ownerId],
    );
    await client.query('COMMIT');
    return rows[0]!.id;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}
