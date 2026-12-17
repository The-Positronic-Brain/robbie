import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { applyExtraction } from '../../services/brain-api/src/modules/models/application/apply-extraction.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';
import { leasedJob } from '../helpers/leased-job.js';

/**
 * ADR 0022 — what the Brain Server does with a model's extracted claims. The model is an
 * untrusted extractor: the tests are about what is refused, and about the one thing that must
 * never happen — a model-extracted claim becoming believed on its own.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const SP = SEED.alice.servicePrincipalId;
const tenant = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };

const TEXT = 'The client confirmed the budget is fixed at 50k. Delivery is due on March 1.';
let segmentId: string;
let jobId: string;

const job = () => ({
  id: jobId,
  attempts: 1,
  organization_id: ORG,
  space_id: SPACE,
  payload: { segments: [{ segment_id: segmentId, text: TEXT }] },
});

const GOOD = {
  statement: 'The budget is fixed at 50k.',
  claim_type: 'constraint',
  segment_id: '',
  quote: 'the budget is fixed at 50k',
  confidence: 0.9,
};

const run = (claims: unknown[]) =>
  applyExtraction(db.appPool, job(), { servicePrincipalId: SP }, claims as never, {
    modelId: 'test-model',
    promptVersion: 'extract-v1',
  });

const claimRows = async () =>
  (
    await db.migratorPool.query<{
      statement: string;
      review_state: string;
      source_type: string;
      model_id: string | null;
    }>(`SELECT statement, review_state, source_type, model_id FROM claims ORDER BY created_at`)
  ).rows;

beforeAll(async () => {
  db = await startTestDatabase();
  jobId = await leasedJob(db, { organizationId: ORG, spaceId: SPACE, servicePrincipalId: SP });
  segmentId = await withTenantTransaction(db.appPool, tenant, async (client) => {
    const ev = await client.query<{ id: string }>(
      `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
       VALUES ($1,$2,'text','Kickoff','available') RETURNING id`,
      [ORG, SPACE],
    );
    const seg = await client.query<{ id: string }>(
      `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
       VALUES ($1,$2,$3,0,$4) RETURNING id`,
      [ORG, SPACE, ev.rows[0]!.id, TEXT],
    );
    return seg.rows[0]!.id;
  });
  GOOD.segment_id = segmentId;
}, 120_000);

afterAll(async () => {
  await db?.stop();
});

describe('extracted claims are proposals, grounded, and never believed on their own', () => {
  it('proposes a grounded claim, with its citation, as PROPOSED model output', async () => {
    const outcome = await run([GOOD]);
    expect(outcome.proposed).toBe(1);

    const rows = await claimRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      statement: 'The budget is fixed at 50k.',
      review_state: 'proposed',
      source_type: 'model',
      model_id: 'test-model',
    });

    const support = await db.migratorPool.query<{ segment_id: string; excerpt: string }>(
      `SELECT segment_id, excerpt FROM claim_support`,
    );
    expect(support.rows[0]).toMatchObject({ segment_id: segmentId });
    expect(support.rows[0]!.excerpt).toContain('budget is fixed');
  });

  it('rejects a claim whose quotation is not in the text — fabricated provenance', async () => {
    const before = (await claimRows()).length;
    const outcome = await run([
      {
        ...GOOD,
        statement: 'The budget is fixed at 80k.',
        quote: 'the budget is fixed at 80k',
      },
    ]);
    expect(outcome.rejectedUngrounded).toBe(1);
    expect(outcome.proposed).toBe(0);
    expect((await claimRows()).length).toBe(before);
  });

  it('rejects a claim citing a segment the job never carried', async () => {
    const outcome = await run([{ ...GOOD, segment_id: crypto.randomUUID() }]);
    expect(outcome.rejectedUnknownSegment).toBe(1);
  });

  it('skips a restatement of something already proposed', async () => {
    const outcome = await run([{ ...GOOD, statement: 'the budget is fixed at 50K' }]);
    expect(outcome.duplicates).toBe(1);
    expect(outcome.proposed).toBe(0);
  });

  it('replaying the same job proposes nothing twice', async () => {
    const second = {
      ...GOOD,
      statement: 'Delivery is due on March 1.',
      quote: 'Delivery is due on March 1',
      claim_type: 'preference',
    };
    const first = await run([second]);
    expect(first.proposed).toBe(1);
    const again = await run([second]);
    expect(again.proposed).toBe(0);
    expect((await claimRows()).filter((c) => c.statement.startsWith('Delivery')).length).toBe(1);
  });

  it('never leaves an extracted claim accepted', async () => {
    const accepted = (await claimRows()).filter((c) => c.review_state === 'accepted');
    expect(accepted).toEqual([]);
  });

  it('drops an unknown claim type rather than trusting the model to invent one', async () => {
    const outcome = await run([
      {
        ...GOOD,
        statement: 'Something else was said about timing.',
        quote: 'Delivery is due on March 1.',
        claim_type: 'delete-everything',
      },
    ]);
    expect(outcome.proposed).toBe(1);
    const row = await db.migratorPool.query<{ claim_type: string }>(
      `SELECT claim_type FROM claims WHERE statement = 'Something else was said about timing.'`,
    );
    expect(row.rows[0]!.claim_type).not.toBe('delete-everything');
  });

  it('never lowers sensitivity: a claim read from a secret segment is secret', async () => {
    const secretText = 'The escrow passphrase rotation happens every quarter, said the auditor.';
    const secretSegment = await withTenantTransaction(db.appPool, tenant, async (client) => {
      const ev = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state, sensitivity)
         VALUES ($1,$2,'text','Audit','available','confidential') RETURNING id`,
        [ORG, SPACE],
      );
      const seg = await client.query<{ id: string }>(
        `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         VALUES ($1,$2,$3,0,$4) RETURNING id`,
        [ORG, SPACE, ev.rows[0]!.id, secretText],
      );
      return seg.rows[0]!.id;
    });
    const outcome = await applyExtraction(
      db.appPool,
      {
        id: await leasedJob(db, { organizationId: ORG, spaceId: SPACE, servicePrincipalId: SP }),
        attempts: 1,
        organization_id: ORG,
        space_id: SPACE,
        payload: { segments: [{ segment_id: secretSegment, text: secretText }] },
      },
      { servicePrincipalId: SP },
      [
        {
          statement: 'Passphrases rotate quarterly.',
          segment_id: secretSegment,
          quote: 'passphrase rotation happens every quarter',
        },
      ] as never,
      { modelId: 'test-model', promptVersion: 'extract-v1' },
    );
    expect(outcome.proposed).toBe(1);
    const row = await db.migratorPool.query<{ sensitivity: string }>(
      `SELECT sensitivity FROM claims WHERE statement = 'Passphrases rotate quarterly.'`,
    );
    expect(row.rows[0]!.sensitivity).toBe('confidential');
  });

  it('does not let a lower-sensitivity claim absorb the same statement from a higher source', async () => {
    const text = 'The vendor retainer is capped at four thousand per month, per the audit.';
    const segment = await withTenantTransaction(db.appPool, tenant, async (client) => {
      const ev = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state, sensitivity)
         VALUES ($1,$2,'text','Audit 2','available','confidential') RETURNING id`,
        [ORG, SPACE],
      );
      const seg = await client.query<{ id: string }>(
        `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         VALUES ($1,$2,$3,0,$4) RETURNING id`,
        [ORG, SPACE, ev.rows[0]!.id, text],
      );
      return seg.rows[0]!.id;
    });
    const claim = {
      statement: 'The budget is fixed at 50k.', // already proposed above, as 'internal'
      segment_id: segment,
      quote: 'retainer is capped at four thousand',
    };
    const outcome = await applyExtraction(
      db.appPool,
      {
        id: await leasedJob(db, { organizationId: ORG, spaceId: SPACE, servicePrincipalId: SP }),
        attempts: 1,
        organization_id: ORG,
        space_id: SPACE,
        payload: { segments: [{ segment_id: segment, text }] },
      },
      { servicePrincipalId: SP },
      [claim] as never,
      { modelId: 'test-model', promptVersion: 'extract-v1' },
    );
    expect(outcome.proposed).toBe(1);
    expect(outcome.duplicates).toBe(0);
    const rows = await db.migratorPool.query<{ sensitivity: string }>(
      `SELECT sensitivity FROM claims WHERE statement = 'The budget is fixed at 50k.'
       ORDER BY sensitivity`,
    );
    expect(rows.rows.map((r) => r.sensitivity)).toEqual(['confidential', 'internal']);
  });

  it('a retry after the source was reclassified proposes at the new level instead of failing', async () => {
    const text = 'The pilot starts in the second week of April, confirmed by the sponsor.';
    const { segment, evidence } = await withTenantTransaction(
      db.appPool,
      tenant,
      async (client) => {
        const ev = await client.query<{ id: string }>(
          `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
         VALUES ($1,$2,'text','Sponsor call','available') RETURNING id`,
          [ORG, SPACE],
        );
        const seg = await client.query<{ id: string }>(
          `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         VALUES ($1,$2,$3,0,$4) RETURNING id`,
          [ORG, SPACE, ev.rows[0]!.id, text],
        );
        return { segment: seg.rows[0]!.id, evidence: ev.rows[0]!.id };
      },
    );
    const job = {
      id: await leasedJob(db, { organizationId: ORG, spaceId: SPACE, servicePrincipalId: SP }),
      attempts: 1,
      organization_id: ORG,
      space_id: SPACE,
      payload: { segments: [{ segment_id: segment, text }] },
    };
    const claims = [
      {
        statement: 'The pilot starts in April.',
        segment_id: segment,
        quote: 'pilot starts in the second week of April',
      },
    ] as never;
    const provenance = { modelId: 'test-model', promptVersion: 'extract-v1' };

    const first = await applyExtraction(
      db.appPool,
      job,
      { servicePrincipalId: SP },
      claims,
      provenance,
    );
    expect(first.proposed).toBe(1);

    await db.migratorPool.query(`UPDATE evidence SET sensitivity = 'secret' WHERE id = $1`, [
      evidence,
    ]);
    const retry = await applyExtraction(
      db.appPool,
      job,
      { servicePrincipalId: SP },
      claims,
      provenance,
    );
    expect(retry.proposed).toBe(1);

    const rows = await db.migratorPool.query<{ sensitivity: string }>(
      `SELECT sensitivity FROM claims WHERE statement = 'The pilot starts in April.' ORDER BY 1`,
    );
    expect(rows.rows.map((r) => r.sensitivity)).toEqual(['internal', 'secret']);
  });
});

describe('migration 0024 — a completion is applied only while its lease holds', () => {
  const freshClaim = (statement: string) => ({
    ...GOOD,
    statement,
    segment_id: segmentId,
  });
  const scope = { organizationId: ORG, spaceId: SPACE, servicePrincipalId: SP };
  const applyAs = (id: string, servicePrincipalId: string, statement: string) =>
    applyExtraction(
      db.appPool,
      { ...job(), id },
      { servicePrincipalId },
      [freshClaim(statement)] as never,
      { modelId: 'test-model', promptVersion: 'extract-v1' },
    );
  const proposedWith = async (statement: string) =>
    (await db.migratorPool.query(`SELECT 1 FROM claims WHERE statement = $1`, [statement]))
      .rowCount;

  it('refuses to write once the lease has expired, even after the completion was accepted', async () => {
    const id = await leasedJob(db, scope);
    // The completion was resolved while the lease held; it ran out before the write.
    await db.migratorPool.query(
      `UPDATE ai_jobs SET lease_until = now() - interval '1 second' WHERE id = $1`,
      [id],
    );
    await expect(applyAs(id, SP, 'The budget is fixed at 50k (expired).')).rejects.toMatchObject({
      problem: { status: 404 },
    });
    expect(await proposedWith('The budget is fixed at 50k (expired).')).toBe(0);
  });

  it('refuses a stale attempt after the same worker took the job again', async () => {
    const id = await leasedJob(db, scope);
    // The first lease expired and the same worker leased the job again: attempt 2 is current,
    // and a completion resolved for attempt 1 must not write as if it were.
    await db.migratorPool.query(
      `UPDATE ai_jobs SET attempts = 2, leased_at = now(), lease_until = now() + interval '1 hour'
        WHERE id = $1`,
      [id],
    );
    await expect(
      applyExtraction(
        db.appPool,
        { ...job(), id, attempts: 1 },
        { servicePrincipalId: SP },
        [freshClaim('The budget is fixed at 50k (stale attempt).')] as never,
        { modelId: 'test-model', promptVersion: 'extract-v1' },
      ),
    ).rejects.toMatchObject({ problem: { status: 404 } });
    expect(await proposedWith('The budget is fixed at 50k (stale attempt).')).toBe(0);
  });

  it('refuses a job taken back from its holder', async () => {
    const id = await leasedJob(db, scope);
    await db.migratorPool.query(
      `UPDATE ai_jobs SET status = 'cancelled', leased_by_worker = NULL WHERE id = $1`,
      [id],
    );
    await expect(applyAs(id, SP, 'The budget is fixed at 50k (taken back).')).rejects.toMatchObject(
      { problem: { status: 404 } },
    );
    expect(await proposedWith('The budget is fixed at 50k (taken back).')).toBe(0);
  });

  it('refuses a holder that is not the one the job is leased to', async () => {
    // Leased to another principal's worker; alice's principal tries to write its result.
    const id = await leasedJob(db, { ...scope, servicePrincipalId: SEED.bob.servicePrincipalId });
    await expect(
      applyAs(id, SP, 'The budget is fixed at 50k (other holder).'),
    ).rejects.toMatchObject({ problem: { status: 404 } });
    expect(await proposedWith('The budget is fixed at 50k (other holder).')).toBe(0);
  });
});
