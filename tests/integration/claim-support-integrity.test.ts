import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import { proposeClaimHandler } from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Migration 0022. A claim is accepted on the strength of its support rows (§11.3), so a support
 * row that does not actually support — a segment from a different document, evidence from
 * another tenant — would let a claim look cited when it is not. RLS cannot see this; every row
 * is individually visible to the person writing it.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };
const human = { type: 'user' as const, id: SEED.alice.userId, deviceId: SEED.alice.deviceId };

let evidenceA: string;
let evidenceB: string;
let segmentOfA: string;
let segmentOfB: string;

const propose = (support: unknown[]) =>
  executeCommand(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType: 'claim.propose',
      organizationId: ORG,
      spaceId: SPACE,
      actor: human,
      payload: { statement: 'A cited claim.', modelId: 'test-model', support },
    },
    proposeClaimHandler,
  );

async function evidenceWithSegment(title: string): Promise<{ evidence: string; segment: string }> {
  return withTenantTransaction(db.appPool, ctx, async (client) => {
    const ev = await client.query<{ id: string }>(
      `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
       VALUES ($1,$2,'text',$3,'available') RETURNING id`,
      [ORG, SPACE, title],
    );
    const evidence = ev.rows[0]!.id;
    const seg = await client.query<{ id: string }>(
      `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
       VALUES ($1,$2,$3,0,'some text') RETURNING id`,
      [ORG, SPACE, evidence],
    );
    return { evidence, segment: seg.rows[0]!.id };
  });
}

beforeAll(async () => {
  db = await startTestDatabase();
  const a = await evidenceWithSegment('doc A');
  const b = await evidenceWithSegment('doc B');
  evidenceA = a.evidence;
  segmentOfA = a.segment;
  evidenceB = b.evidence;
  segmentOfB = b.segment;
}, 120_000);

afterAll(async () => {
  await db?.stop();
});

describe('0022 — claim_support must actually support', () => {
  it('accepts a segment that belongs to the cited evidence', async () => {
    const out = await propose([{ evidenceId: evidenceA, segmentId: segmentOfA }]);
    expect((out.result as { supportCount: number }).supportCount).toBe(1);
  });

  it('rejects a segment that belongs to different evidence', async () => {
    await expect(propose([{ evidenceId: evidenceA, segmentId: segmentOfB }])).rejects.toMatchObject(
      { problem: { status: 400 } },
    );
  });

  it('fills in the evidence from a segment cited on its own', async () => {
    await propose([{ segmentId: segmentOfB }]);
    const rows = await withTenantTransaction(db.appPool, ctx, (client) =>
      client.query<{ evidence_id: string }>(
        `SELECT evidence_id FROM claim_support WHERE segment_id = $1`,
        [segmentOfB],
      ),
    );
    expect(rows.rows[0]?.evidence_id).toBe(evidenceB);
  });

  it('rejects evidence belonging to another tenant', async () => {
    const foreign = await withTenantTransaction(
      db.appPool,
      {
        userId: SEED.bob.userId,
        organizationId: SEED.bob.organizationId,
        spaceIds: [SEED.bob.spaceId],
      },
      async (client) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
           VALUES ($1,$2,'text','bob doc','available') RETURNING id`,
          [SEED.bob.organizationId, SEED.bob.spaceId],
        );
        return rows[0]!.id;
      },
    );
    await expect(propose([{ evidenceId: foreign }])).rejects.toMatchObject({
      problem: { status: 400 },
    });
  });
});
