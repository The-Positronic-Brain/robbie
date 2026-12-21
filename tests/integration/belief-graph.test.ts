import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  acceptClaimHandler,
  proposeClaimHandler,
  retractClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { getBeliefGraph } from '../../services/brain-api/src/modules/cognition/application/queries.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * The belief graph draws what is believed now and how it hangs together. What it must not do
 * is draw what is no longer believed: a withdrawn claim, or a line to one, would show the
 * person a belief they took back.
 */

let db: TestDatabase;
const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };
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

async function accepted(statement: string, support: unknown[] = []): Promise<string> {
  const proposed = await run(
    'claim.propose',
    { statement, modelId: 'test-model', support },
    proposeClaimHandler,
  );
  const claimId = (proposed.result as { claimId: string }).claimId;
  await run('claim.accept', { claimId, userAssertion: support.length === 0 }, acceptClaimHandler);
  return claimId;
}

const dependsOn = (dependent: string, premise: string) =>
  db.migratorPool.query(
    `INSERT INTO claim_dependencies (organization_id, space_id, dependent_claim_id,
                                     depends_on_claim_id)
     VALUES ($1,$2,$3,$4)`,
    [ORG, SPACE, dependent, premise],
  );

let evidence: string;
let premise: string;
let derived: string;
let withdrawn: string;

beforeAll(async () => {
  db = await startTestDatabase();
  const source = await withTenantTransaction(db.appPool, ctx, async (client) => {
    const ev = await client.query<{ id: string }>(
      `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
       VALUES ($1,$2,'text','Planning note','available') RETURNING id`,
      [ORG, SPACE],
    );
    const seg = await client.query<{ id: string }>(
      `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
       VALUES ($1,$2,$3,0,'The launch is in March.') RETURNING id`,
      [ORG, SPACE, ev.rows[0]!.id],
    );
    return { evidence: ev.rows[0]!.id, segment: seg.rows[0]!.id };
  });
  evidence = source.evidence;
  premise = await accepted('The launch is in March.', [
    { evidenceId: source.evidence, segmentId: source.segment },
  ]);
  derived = await accepted('Hiring must finish by February.');
  await dependsOn(derived, premise);
  withdrawn = await accepted('The launch is in April.');
  await dependsOn(withdrawn, premise);
  await run('claim.retract', { claimId: withdrawn, reason: 'Wrong month.' }, retractClaimHandler);
}, 120_000);

afterAll(async () => {
  await db?.stop();
});

describe('the belief graph', () => {
  it('draws believed claims, their evidence, and how they rest on each other', async () => {
    const graph = await getBeliefGraph(db.appPool, ctx);
    const ids = graph.nodes.map((n) => n.id);
    expect(ids).toEqual(expect.arrayContaining([premise, derived, evidence]));
    expect(graph.nodes.find((n) => n.id === evidence)).toMatchObject({
      kind: 'evidence',
      label: 'Planning note',
    });
    expect(graph.edges).toEqual(
      expect.arrayContaining([
        { source: evidence, target: premise, kind: 'supports', detail: 'supports' },
        { source: derived, target: premise, kind: 'depends_on', detail: 'derived_from' },
      ]),
    );
    expect(graph.truncated).toBe(false);
  });

  it('draws evidence that counts against a claim as refuting it, not supporting it', async () => {
    const against = await withTenantTransaction(db.appPool, ctx, async (client) => {
      const ev = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
         VALUES ($1,$2,'text','Supplier email','available') RETURNING id`,
        [ORG, SPACE],
      );
      const seg = await client.query<{ id: string }>(
        `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
         VALUES ($1,$2,$3,0,'Hiring cannot start before March.') RETURNING id`,
        [ORG, SPACE, ev.rows[0]!.id],
      );
      return { evidence: ev.rows[0]!.id, segment: seg.rows[0]!.id };
    });
    await db.migratorPool.query(
      `INSERT INTO claim_support (organization_id, space_id, claim_id, evidence_id, segment_id,
                                  support_type)
       VALUES ($1,$2,$3,$4,$5,'refutes')`,
      [ORG, SPACE, derived, against.evidence, against.segment],
    );
    const graph = await getBeliefGraph(db.appPool, ctx);
    const edges = graph.edges.filter((e) => e.source === against.evidence);
    expect(edges).toEqual([
      { source: against.evidence, target: derived, kind: 'refutes', detail: 'refutes' },
    ]);
  });

  it('keeps both directions when one note supports a claim and also counts against it', async () => {
    // The planning note already supports the premise; a second passage of the same note now
    // refutes it. Neither relationship may hide the other.
    const passage = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO document_segments (organization_id, space_id, evidence_id, ordinal, content)
       VALUES ($1,$2,$3,1,'Unless the supplier slips, then it is April.') RETURNING id`,
      [ORG, SPACE, evidence],
    );
    await db.migratorPool.query(
      `INSERT INTO claim_support (organization_id, space_id, claim_id, evidence_id, segment_id,
                                  support_type)
       VALUES ($1,$2,$3,$4,$5,'refutes')`,
      [ORG, SPACE, premise, evidence, passage.rows[0]!.id],
    );
    const graph = await getBeliefGraph(db.appPool, ctx);
    const kinds = graph.edges
      .filter((e) => e.source === evidence && e.target === premise)
      .map((e) => e.kind)
      .sort();
    expect(kinds).toEqual(['refutes', 'supports']);
    expect(graph.nodes.filter((n) => n.id === evidence)).toHaveLength(1);
  });

  it('leaves out a withdrawn claim and every line to it', async () => {
    const graph = await getBeliefGraph(db.appPool, ctx);
    expect(graph.nodes.map((n) => n.id)).not.toContain(withdrawn);
    expect(graph.edges.filter((e) => e.source === withdrawn || e.target === withdrawn)).toEqual([]);
  });

  it('keeps the newest past the limit, and drops edges whose other end was cut', async () => {
    // The newest believed claim is `derived`; its premise is older and falls outside.
    const graph = await getBeliefGraph(db.appPool, ctx, { limit: 1 });
    expect(graph.nodes.filter((n) => n.kind === 'claim').map((n) => n.id)).toEqual([derived]);
    expect(graph.truncated).toBe(true);
    // Only edges with both ends drawn: nothing to the premise that was cut.
    expect(graph.edges.filter((e) => e.target === premise || e.source === premise)).toEqual([]);
  });

  it('shows another tenant nothing of this one', async () => {
    const bob = {
      userId: SEED.bob.userId,
      organizationId: SEED.bob.organizationId,
      spaceIds: [SEED.bob.spaceId],
    };
    const graph = await getBeliefGraph(db.appPool, bob);
    expect(graph.nodes.map((n) => n.id)).not.toEqual(
      expect.arrayContaining([premise, derived, evidence]),
    );
    // A query error must fail the test, not read as an empty graph.
    const asAliceSpace = await getBeliefGraph(db.appPool, { ...bob, spaceIds: [SPACE] });
    expect(asAliceSpace.nodes).toEqual([]);
  });
});

describe('the belief graph, claim standing', () => {
  let rivalA: string;
  let rivalB: string;
  let waiting: string;
  const bob = {
    userId: SEED.bob.userId,
    organizationId: SEED.bob.organizationId,
    spaceIds: [SEED.bob.spaceId],
  };

  beforeAll(async () => {
    rivalA = await accepted('Meridian ships from Porto.');
    rivalB = await accepted('Meridian ships from Lisbon.');
    await db.migratorPool.query(
      `INSERT INTO claim_contradictions (organization_id, space_id, claim_a_id, claim_b_id)
       VALUES ($1,$2,$3,$4)`,
      [ORG, SPACE, rivalA, rivalB],
    );
    await db.migratorPool.query(
      `UPDATE claims SET needs_review_since = now(), needs_review_reason = 'Source was corrected'
        WHERE id = $1`,
      [rivalB],
    );
    const proposed = await run(
      'claim.propose',
      { statement: 'Lucia owns the Halcyon launch.', modelId: 'test-model', support: [] },
      proposeClaimHandler,
    );
    waiting = (proposed.result as { claimId: string }).claimId;
  }, 60_000);

  it('says what state each claim is in, and whether it is contested or due for review', async () => {
    const graph = await getBeliefGraph(db.appPool, ctx);
    const node = (id: string) => graph.nodes.find((n) => n.id === id);
    expect(node(rivalA)).toMatchObject({
      review_state: 'accepted',
      contested: true,
      needs_review: false,
    });
    expect(node(rivalB)).toMatchObject({
      contested: true,
      needs_review: true,
      needs_review_reason: 'Source was corrected',
    });
    expect(node(premise)).toMatchObject({ contested: false, needs_review: false });
  });

  it('does not return a proposed claim unless asked', async () => {
    const plain = await getBeliefGraph(db.appPool, ctx);
    expect(plain.nodes.map((n) => n.id)).not.toContain(waiting);
    const asked = await getBeliefGraph(db.appPool, ctx, { includeProposed: true });
    expect(asked.nodes.find((n) => n.id === waiting)).toMatchObject({
      kind: 'claim',
      review_state: 'proposed',
    });
    // Everything the default returned is still there.
    expect(asked.nodes.map((n) => n.id)).toEqual(
      expect.arrayContaining(plain.nodes.map((n) => n.id)),
    );
  });

  it('never shows another tenant or space a proposed claim, even when asked', async () => {
    const graph = await getBeliefGraph(db.appPool, bob, { includeProposed: true });
    expect(graph.nodes.map((n) => n.id)).not.toContain(waiting);
    const crossing = await getBeliefGraph(
      db.appPool,
      { ...bob, spaceIds: [SPACE] },
      { includeProposed: true },
    );
    expect(crossing.nodes).toEqual([]);
  });

  it('shows a same-organization caller proposed claims only of the spaces they name', async () => {
    const second = await db.migratorPool.query<{ id: string }>(
      `INSERT INTO spaces (organization_id, slug, name, kind)
       VALUES ($1,'porto','Porto','project') RETURNING id`,
      [ORG],
    );
    const porto = second.rows[0]!.id;
    await db.migratorPool.query(
      `INSERT INTO grants (organization_id, space_id, subject_type, subject_id, permission,
                           granted_by, reason)
       VALUES ($1,$2,'user',$3,'write',$3,'second space for the test')`,
      [ORG, porto, SEED.alice.userId],
    );
    const proposed = await executeCommand(
      db.appPool,
      {
        clientCommandId: crypto.randomUUID(),
        commandType: 'claim.propose',
        organizationId: ORG,
        spaceId: porto,
        actor: human,
        payload: {
          statement: 'Mariana owns the Porto budget.',
          modelId: 'test-model',
          support: [],
        },
      },
      proposeClaimHandler,
    );
    const hidden = (proposed.result as { claimId: string }).claimId;

    // The fixture is sound: naming both spaces does show it.
    const both = await getBeliefGraph(
      db.appPool,
      { ...ctx, spaceIds: [SPACE, porto] },
      { includeProposed: true },
    );
    expect(both.nodes.map((n) => n.id)).toContain(hidden);

    // Naming only the first space: the second space's proposal must not appear.
    const named = await getBeliefGraph(db.appPool, ctx, { includeProposed: true });
    expect(named.nodes.map((n) => n.id)).not.toContain(hidden);
    expect(named.nodes.map((n) => n.id)).toContain(waiting);
  });
});
