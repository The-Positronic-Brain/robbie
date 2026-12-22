import { afterAll, beforeAll, expect, it } from 'vitest';
import { SEED, migrateDown, migrateUp } from '@robbie-brain/db';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/** Migration 0034: corrected sources (ADR 0028). Its own database, because it rolls back. */

let db: TestDatabase;

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

const query = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.migratorPool.query<T>(text, values)).rows;

/** Columns, policies, constraints, indexes and triggers of the tables it touches. */
const schema = () =>
  query(`
    SELECT 'column' AS what, table_name || '.' || column_name || ' ' || data_type AS name
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name IN ('claims','claim_support','evidence')
    UNION ALL
    SELECT 'policy', tablename || '.' || policyname || ' ' || cmd || coalesce(qual, '')
      FROM pg_policies WHERE tablename IN ('claims','claim_support','evidence')
    UNION ALL
    SELECT 'constraint', conname FROM pg_constraint
     WHERE conrelid IN ('claims'::regclass,'claim_support'::regclass,'evidence'::regclass)
    UNION ALL
    SELECT 'index', indexname FROM pg_indexes WHERE schemaname = 'public'
    UNION ALL
    SELECT 'trigger', tgname FROM pg_trigger WHERE NOT tgisinternal
    ORDER BY 1, 2`);

it('goes down and up again without losing a claim, and changes no policy', async () => {
  const after = await schema();
  const scope = [SEED.alice.organizationId, SEED.alice.spaceId];
  const claim = async (statement: string, state: string) =>
    (
      await query<{ id: string }>(
        `INSERT INTO claims (organization_id, space_id, statement, review_state)
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [...scope, statement, state],
      )
    )[0]!.id;
  const believed = await claim('Halcion flies.', 'accepted');
  const offered = await claim('Halcyon flies.', 'proposed');
  await query('UPDATE claims SET proposed_correction_of = $2 WHERE id = $1', [offered, believed]);
  await query(
    `UPDATE claims SET needs_review_since = now(), needs_review_reason = 'Its words are gone.',
                       needs_review_origin = id WHERE id = $1`,
    [believed],
  );

  await migrateDown(db.migratorPool, 5); // 0038, 0037, 0036, 0035 and 0034 off
  const before = await schema();
  const policies = (rows: Record<string, unknown>[]) => rows.filter((r) => r.what === 'policy');
  expect(policies(before)).toEqual(policies(after));
  expect(before.length).toBeLessThan(after.length);
  expect(
    await query(
      `SELECT id, review_state, needs_review_reason FROM claims WHERE id = ANY($1::uuid[])
        ORDER BY statement`,
      [[believed, offered]],
    ),
  ).toEqual([
    { id: believed, review_state: 'accepted', needs_review_reason: 'Its words are gone.' },
    { id: offered, review_state: 'proposed', needs_review_reason: null },
  ]);

  await migrateUp(db.migratorPool);
  expect(await schema()).toEqual(after);
});

it('refuses to go down while a live claim is marked, and changes nothing', async () => {
  const complete = await schema();
  await migrateDown(db.migratorPool, 4); // 0038, 0037, 0036 and 0035 off
  const [note] = await query<{ id: string }>(
    `INSERT INTO evidence (organization_id, space_id, kind) VALUES ($1,$2,'audio') RETURNING id`,
    [SEED.alice.organizationId, SEED.alice.spaceId],
  );
  const [claim] = await query<{ id: string }>(
    `INSERT INTO claims (organization_id, space_id, statement) VALUES ($1,$2,'Alice will pay.')
     RETURNING id`,
    [SEED.alice.organizationId, SEED.alice.spaceId],
  );
  await query(
    `INSERT INTO claim_support (organization_id, space_id, claim_id, evidence_id,
                                source_corrected_at, source_hash)
     VALUES ($1,$2,$3,$4,now(),'x')`,
    [SEED.alice.organizationId, SEED.alice.spaceId, claim!.id, note!.id],
  );
  const before = await schema();
  const refused = async () => {
    await expect(migrateDown(db.migratorPool, 1)).rejects.toThrow(/nothing was changed/);
    expect(await schema()).toEqual(before);
  };
  await refused();
  // The mark lifted by a new reading: an accept still has to name its version.
  await query('UPDATE claim_support SET source_corrected_at = NULL, source_hash = NULL');
  await query('UPDATE claims SET accept_needs_version = true WHERE id = $1', [claim!.id]);
  await refused();
  // Settled by a person: it no longer stands in the way.
  await query(
    `UPDATE claims SET review_state = 'retracted', retracted_at = now(),
                       retraction_reason = 'No.' WHERE id = $1`,
    [claim!.id],
  );
  await migrateDown(db.migratorPool, 1);
  await migrateUp(db.migratorPool);
  expect(await schema()).toEqual(complete);
});
