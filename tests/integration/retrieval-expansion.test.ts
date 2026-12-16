import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  acceptClaimHandler,
  proposeClaimHandler,
  retractClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { hybridSearch } from '../../services/brain-api/src/modules/retrieval/application/hybrid-search.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Two retrieval properties from the December review (finding 10).
 *
 * 1. A long document that matches everywhere must not fill the whole arm and crowd every other
 *    document out of the results.
 * 2. One hop through the claim graph finds documents that share no words with the query — and
 *    only through beliefs that are still held.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG };
const tenant = { ...ctx, spaceIds: [SPACE] };
const human = { type: 'user' as const, id: SEED.alice.userId, deviceId: SEED.alice.deviceId };

const run = <P, R>(
  commandType: string,
  payload: P,
  handler: Parameters<typeof executeCommand<P, R>>[2],
) =>
  executeCommand<P, R>(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType,
      organizationId: ORG,
      spaceId: SPACE,
      actor: human,
      payload,
    },
    handler,
  );

async function document(title: string, passages: string[]): Promise<string> {
  return withTenantTransaction(db.appPool, tenant, async (client) => {
    const ev = await client.query<{ id: string }>(
      `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
       VALUES ($1,$2,'text',$3,'available') RETURNING id`,
      [ORG, SPACE, title],
    );
    const id = ev.rows[0]!.id;
    for (const [ordinal, content] of passages.entries()) {
      await client.query(
        `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         VALUES ($1,$2,$3,$4,$5)`,
        [ORG, SPACE, id, ordinal, content],
      );
    }
    return id;
  });
}

async function claimOn(statement: string, evidenceIds: string[], dependsOn: string[] = []) {
  const proposed = await run(
    'claim.propose',
    {
      statement,
      support: evidenceIds.map((evidenceId) => ({ evidenceId })),
      ...(dependsOn.length ? { dependsOn } : {}),
    },
    proposeClaimHandler,
  );
  const claimId = (proposed.result as { claimId: string }).claimId;
  await run('claim.accept', { claimId }, acceptClaimHandler);
  return claimId;
}

beforeAll(async () => {
  db = await startTestDatabase();
}, 120_000);

afterAll(async () => {
  await db?.stop();
});

describe('a long document does not crowd out the others', () => {
  it('returns distinct documents even when one matches in sixty places', async () => {
    const long = await document(
      'Handbook',
      Array.from({ length: 60 }, (_, i) => `Paragraph ${i}: the migration plan is reviewed.`),
    );
    const others = await Promise.all(
      ['Memo A', 'Memo B', 'Memo C', 'Memo D'].map((t) =>
        document(t, ['A short note on the migration plan.']),
      ),
    );

    const out = await hybridSearch(db.appPool, ctx, {
      query: 'migration plan',
      spaceIds: [SPACE],
      strategy: 'lexical',
      limit: 5,
    });
    const found = new Set(out.hits.map((h) => h.evidence_id));
    expect(found.has(long)).toBe(true);
    for (const id of others) expect(found.has(id), 'a short memo was crowded out').toBe(true);
    // The long document keeps its best passages as citations, but only a few.
    expect(out.hits.find((h) => h.evidence_id === long)!.citations.length).toBeLessThanOrEqual(3);
  });
});

describe('one hop through the claim graph', () => {
  let contract: string;
  let invoice: string;
  let unrelated: string;
  let bridge: string;

  beforeAll(async () => {
    contract = await document('Vendor contract', ['Zebrafish clause: the retainer is fixed.']);
    // Shares no word with the query, only a claim with the contract.
    invoice = await document('March invoice', ['Remittance advice for the monthly engagement.']);
    unrelated = await document('Lunch menu', ['Soup and bread on Fridays.']);
    bridge = await claimOn('The retainer is fixed at 4k per month.', [contract, invoice]);
  });

  it('finds the document that shares a claim with a hit, and names the claim', async () => {
    const out = await hybridSearch(db.appPool, ctx, {
      query: 'zebrafish',
      spaceIds: [SPACE],
      strategy: 'lexical',
      expand: true,
    });
    expect(out.hits.map((h) => h.evidence_id)).toEqual([contract]);
    const related = out.related!.find((r) => r.evidence_id === invoice);
    expect(related, 'the invoice is one claim away').toBeDefined();
    expect(related!.via.claim_id).toBe(bridge);
    expect(related!.via.relation).toBe('shares_claim');
    expect(out.related!.map((r) => r.evidence_id)).not.toContain(unrelated);
  });

  it('is off unless asked for', async () => {
    const out = await hybridSearch(db.appPool, ctx, {
      query: 'zebrafish',
      spaceIds: [SPACE],
      strategy: 'lexical',
    });
    expect(out.related).toBeUndefined();
  });

  it('stops bridging once the connecting belief is withdrawn', async () => {
    await run(
      'claim.retract',
      { claimId: bridge, reason: 'Superseded by a new contract.' },
      retractClaimHandler,
    );
    const out = await hybridSearch(db.appPool, ctx, {
      query: 'zebrafish',
      spaceIds: [SPACE],
      strategy: 'lexical',
      expand: true,
    });
    expect(out.related ?? []).toEqual([]);
  });
});
