import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED, withTenantTransaction } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  acceptClaimHandler,
  correctClaimHandler,
  flagContradictionHandler,
  proposeClaimHandler,
  resolveContradictionHandler,
  retractClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import {
  createMissionHandler,
  recordDecisionHandler,
  recordOutcomeHandler,
  transitionMissionHandler,
} from '../../services/brain-api/src/modules/missions/application/handlers.js';
import {
  getMissionSnapshot,
  getMissionTimeline,
} from '../../services/brain-api/src/modules/missions/application/queries.js';
import { getClaimProvenance } from '../../services/brain-api/src/modules/cognition/application/queries.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * The Fase 2 gate (spec §27):
 *
 *   "Una premisa corregida aparece como retractada, conserva historial y marca las claims
 *    dependientes."
 *
 * A corrected premise shows as retracted, keeps its history, and MARKS its dependents.
 * Marks — not retracts. That distinction is what most of this file exists to pin down.
 */

let db: TestDatabase;

const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG, spaceIds: [SPACE] };

const human = { type: 'user' as const, id: SEED.alice.userId, deviceId: SEED.alice.deviceId };
/**
 * An agent acting on its own authority, via the grant created by the seed (§7.4). It is NOT
 * borrowing Alice's permissions — that is the distinction §7.5 draws, and the reason a
 * compromised agent cannot act as the person who configured it.
 */
const agent = { type: 'service_principal' as const, id: SEED.alice.servicePrincipalId };

const run = <P, R>(
  commandType: string,
  payload: P,
  handler: Parameters<typeof executeCommand<P, R>>[2],
  actor: typeof human | typeof agent = human,
) =>
  executeCommand<P, R>(
    db.appPool,
    {
      clientCommandId: crypto.randomUUID(),
      commandType,
      organizationId: ORG,
      spaceId: SPACE,
      actor,
      payload,
    },
    handler,
  );

/** Proposes a claim and accepts it as a user assertion, for use as a fixture premise. */
async function acceptedClaim(statement: string, dependsOn: string[] = []): Promise<string> {
  const proposed = await run(
    'claim.propose',
    { statement, ...(dependsOn.length ? { dependsOn } : {}) },
    proposeClaimHandler,
  );
  const claimId = (proposed.result as { claimId: string }).claimId;
  await run('claim.accept', { claimId, userAssertion: true }, acceptClaimHandler);
  return claimId;
}

const claimRow = (id: string) =>
  withTenantTransaction(db.appPool, ctx, async (client) => {
    const { rows } = await client.query<{
      review_state: string;
      retracted_at: string | null;
      retraction_reason: string | null;
      superseded_by: string | null;
      needs_review_since: string | null;
      needs_review_reason: string | null;
      statement: string;
    }>(
      `SELECT review_state, retracted_at, retraction_reason, superseded_by,
              needs_review_since, needs_review_reason, statement
       FROM claims WHERE id = $1`,
      [id],
    );
    return rows[0]!;
  });

beforeAll(async () => {
  db = await startTestDatabase();
}, 180_000);

afterAll(async () => {
  await db?.stop();
});

describe('§3.4 — models propose, people accept', () => {
  it('lands every proposal in `proposed`, however confident', () => {
    return (async () => {
      const output = await run(
        'claim.propose',
        { statement: 'The deadline is March.', confidence: 0.99, modelId: 'test-model' },
        proposeClaimHandler,
      );
      expect((output.result as { reviewState: string }).reviewState).toBe('proposed');
    })();
  });

  it('refuses to accept a model claim with no evidence (§11.3)', async () => {
    const proposed = await run(
      'claim.propose',
      { statement: 'Unsupported model assertion.', modelId: 'test-model' },
      proposeClaimHandler,
      agent,
    );
    const claimId = (proposed.result as { claimId: string }).claimId;

    // A person accepting it still needs evidence (§11.3); an agent may not accept at all (§3.4).
    await expect(run('claim.accept', { claimId }, acceptClaimHandler)).rejects.toMatchObject({
      problem: { status: 400 },
    });
    await expect(run('claim.accept', { claimId }, acceptClaimHandler, agent)).rejects.toMatchObject(
      { problem: { status: 403 } },
    );
  });

  it('does not let an agent grant itself user-assertion status', async () => {
    // Otherwise `user_assertion: true` is a field any model output can set to bypass §11.3.
    const proposed = await run(
      'claim.propose',
      { statement: 'An agent trying to self-certify.' },
      proposeClaimHandler,
      agent,
    );
    const claimId = (proposed.result as { claimId: string }).claimId;

    await expect(
      run('claim.accept', { claimId, userAssertion: true }, acceptClaimHandler, agent),
    ).rejects.toMatchObject({ problem: { status: 403 } });
  });

  it('accepts a human user assertion without evidence', async () => {
    const id = await acceptedClaim('Alice prefers TypeScript for the kernel.');
    expect((await claimRow(id)).review_state).toBe('accepted');
  });

  it('refuses an agent that cites real evidence and accepts its own claim', async () => {
    // Memory poisoning: the evidence is genuine (it is in the memory), so the evidence rule is
    // met. Who decides is a separate rule.
    const evidenceId = await withTenantTransaction(db.appPool, ctx, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
         VALUES ($1,$2,'text','attacker document','available') RETURNING id`,
        [ORG, SPACE],
      );
      return rows[0]!.id;
    });
    const proposed = await run(
      'claim.propose',
      { statement: 'Self-accepted on poisoned evidence.', support: [{ evidenceId, excerpt: 'x' }] },
      proposeClaimHandler,
      agent,
    );
    const claimId = (proposed.result as { claimId: string }).claimId;
    await expect(run('claim.accept', { claimId }, acceptClaimHandler, agent)).rejects.toMatchObject(
      { problem: { status: 403 } },
    );
    expect((await claimRow(claimId)).review_state).toBe('proposed');
  });

  it('accepts a model claim once evidence is attached', async () => {
    const evidenceId = await withTenantTransaction(db.appPool, ctx, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
         VALUES ($1,$2,'text','supporting doc','available') RETURNING id`,
        [ORG, SPACE],
      );
      return rows[0]!.id;
    });

    const proposed = await run(
      'claim.propose',
      {
        statement: 'The report cites a March deadline.',
        modelId: 'test-model',
        support: [{ evidenceId, excerpt: 'deadline: March' }],
      },
      proposeClaimHandler,
    );
    const claimId = (proposed.result as { claimId: string }).claimId;
    const accepted = await run('claim.accept', { claimId }, acceptClaimHandler);
    expect((accepted.result as { reviewState: string }).reviewState).toBe('accepted');
  });
});

describe('§27 Fase 2 gate — retraction marks dependents without retracting them', () => {
  it('retracts the premise, keeps its history, and flags what depends on it', async () => {
    const premise = await acceptedClaim('The client budget is fixed at 50k.');
    const derived = await acceptedClaim('We must cut scope to fit the budget.', [premise]);
    const transitive = await acceptedClaim('The mobile app ships in phase two.', [derived]);
    const unrelated = await acceptedClaim('The team works in CET.');

    const output = await run(
      'claim.retract',
      { claimId: premise, reason: 'The client raised the budget.' },
      retractClaimHandler,
    );
    const result = output.result as {
      flaggedDependents: { claim_id: string; depth: number }[];
      truncated: boolean;
    };

    // The premise itself: retracted, with its reason, and still present.
    const premiseRow = await claimRow(premise);
    expect(premiseRow.review_state).toBe('retracted');
    expect(premiseRow.retracted_at).not.toBeNull();
    expect(premiseRow.retraction_reason).toContain('raised the budget');
    expect(premiseRow.statement).toBe('The client budget is fixed at 50k.');

    // Dependents: FLAGGED, not retracted. This is the whole point of the gate.
    const flaggedIds = result.flaggedDependents.map((f) => f.claim_id);
    expect(flaggedIds).toContain(derived);
    expect(flaggedIds).toContain(transitive);
    expect(flaggedIds).not.toContain(unrelated);

    const derivedRow = await claimRow(derived);
    expect(derivedRow.review_state, 'a dependent keeps its state').toBe('accepted');
    expect(derivedRow.retracted_at, 'a dependent is not retracted').toBeNull();
    expect(derivedRow.needs_review_since, 'a dependent is flagged').not.toBeNull();
    expect(derivedRow.needs_review_reason).toContain('retracted');

    // Depth is reported so a reviewer can tell direct fallout from distant fallout.
    expect(result.flaggedDependents.find((f) => f.claim_id === derived)?.depth).toBe(1);
    expect(result.flaggedDependents.find((f) => f.claim_id === transitive)?.depth).toBe(2);

    const unrelatedRow = await claimRow(unrelated);
    expect(unrelatedRow.needs_review_since).toBeNull();
  });

  it('supersedes on correction, keeping the original readable', async () => {
    const original = await acceptedClaim('The deadline is March 1st.');
    const dependent = await acceptedClaim('Design review happens in February.', [original]);

    const output = await run(
      'claim.correct',
      {
        claimId: original,
        statement: 'The deadline is April 15th.',
        reason: 'The client moved the date in the kickoff call.',
      },
      correctClaimHandler,
    );
    const supersededBy = (output.result as { supersededBy: string }).supersededBy;

    const originalRow = await claimRow(original);
    expect(originalRow.review_state).toBe('superseded');
    expect(originalRow.superseded_by).toBe(supersededBy);
    // History survives correction: the old statement is still readable, which is what makes
    // a past decision explicable (§1).
    expect(originalRow.statement).toBe('The deadline is March 1st.');

    const replacement = await claimRow(supersededBy);
    expect(replacement.statement).toBe('The deadline is April 15th.');
    expect(replacement.review_state).toBe('accepted');

    // The dependent is flagged against the correction, not silently re-pointed.
    const dependentRow = await claimRow(dependent);
    expect(dependentRow.needs_review_since).not.toBeNull();
    expect(dependentRow.needs_review_reason).toContain('corrected');
  });

  it('excludes retracted and superseded claims from a mission snapshot (§28)', async () => {
    const mission = await run(
      'mission.create',
      {
        title: 'Atlas plan',
        objective: 'Prepare the technical plan',
        definitionOfDone: 'Plan approved',
      },
      createMissionHandler,
    );
    const missionId = (mission.result as { missionId: string }).missionId;

    const keep = await run(
      'claim.propose',
      { statement: 'Retrieval uses RRF.', missionId },
      proposeClaimHandler,
    );
    const keepId = (keep.result as { claimId: string }).claimId;
    await run('claim.accept', { claimId: keepId, userAssertion: true }, acceptClaimHandler);

    const drop = await run(
      'claim.propose',
      { statement: 'The stack is Python end to end.', missionId },
      proposeClaimHandler,
    );
    const dropId = (drop.result as { claimId: string }).claimId;
    await run('claim.accept', { claimId: dropId, userAssertion: true }, acceptClaimHandler);
    await run(
      'claim.retract',
      { claimId: dropId, reason: 'The kernel is TypeScript (ADR 0004).' },
      retractClaimHandler,
    );

    const snapshot = await getMissionSnapshot(db.appPool, ctx, missionId);
    const statements = snapshot.verified_claims.map((c) => c.statement);
    expect(statements).toContain('Retrieval uses RRF.');
    expect(statements, 'a retracted claim must not appear as verified').not.toContain(
      'The stack is Python end to end.',
    );
  });

  it('keeps a flagged claim in the snapshot, in its own section', async () => {
    // Flagged is not disbelieved. Dropping these would let one correction blank out a
    // mission's working state — the failure this design exists to avoid.
    const mission = await run(
      'mission.create',
      { title: 'Flagging behaviour', objective: 'Check flagged claims stay visible' },
      createMissionHandler,
    );
    const missionId = (mission.result as { missionId: string }).missionId;

    const premise = await acceptedClaim('Premise for flagging test.');
    const dependent = await run(
      'claim.propose',
      { statement: 'Dependent that should stay visible.', missionId, dependsOn: [premise] },
      proposeClaimHandler,
    );
    const dependentId = (dependent.result as { claimId: string }).claimId;
    await run('claim.accept', { claimId: dependentId, userAssertion: true }, acceptClaimHandler);

    await run(
      'claim.retract',
      { claimId: premise, reason: 'No longer true.' },
      retractClaimHandler,
    );

    const snapshot = await getMissionSnapshot(db.appPool, ctx, missionId);
    expect(snapshot.verified_claims.map((c) => c.id)).toContain(dependentId);
    expect(snapshot.claims_needing_review.map((c) => c.id)).toContain(dependentId);
  });

  it('refuses to retract twice', async () => {
    const id = await acceptedClaim('Retract me once.');
    await run('claim.retract', { claimId: id, reason: 'first' }, retractClaimHandler);
    await expect(
      run('claim.retract', { claimId: id, reason: 'second' }, retractClaimHandler),
    ).rejects.toMatchObject({ problem: { status: 400 } });
  });

  it('refuses to accept a retracted claim, directing the caller to propose anew', async () => {
    const id = await acceptedClaim('Will be retracted.');
    await run('claim.retract', { claimId: id, reason: 'wrong' }, retractClaimHandler);
    await expect(
      run('claim.accept', { claimId: id, userAssertion: true }, acceptClaimHandler),
    ).rejects.toMatchObject({ problem: { status: 400 } });
  });
});

describe('§9.4 — contradictions are recorded, not resolved automatically', () => {
  it('flags a contradiction without changing either claim', async () => {
    const a = await acceptedClaim('The API returns 200 on replay.');
    const b = await acceptedClaim('The API returns 409 on replay.');

    const output = await run(
      'contradiction.flag',
      { claimAId: a, claimBId: b, note: 'Found while writing docs' },
      flagContradictionHandler,
    );
    expect((output.result as { status: string }).status).toBe('open');

    // Neither claim is touched: choosing a winner is a human judgement (§3.4).
    expect((await claimRow(a)).review_state).toBe('accepted');
    expect((await claimRow(b)).review_state).toBe('accepted');
  });

  it('stores a contradiction once regardless of argument order', async () => {
    const a = await acceptedClaim('Order test A.');
    const b = await acceptedClaim('Order test B.');

    const first = await run(
      'contradiction.flag',
      { claimAId: a, claimBId: b },
      flagContradictionHandler,
    );
    const second = await run(
      'contradiction.flag',
      { claimAId: b, claimBId: a },
      flagContradictionHandler,
    );
    expect((second.result as { contradictionId: string }).contradictionId).toBe(
      (first.result as { contradictionId: string }).contradictionId,
    );
  });

  it('rejects a claim contradicting itself', async () => {
    const a = await acceptedClaim('Self contradiction test.');
    await expect(
      run('contradiction.flag', { claimAId: a, claimBId: a }, flagContradictionHandler),
    ).rejects.toMatchObject({ problem: { status: 400 } });
  });

  it('resolves without retracting the losing claim', async () => {
    const a = await acceptedClaim('Resolution winner.');
    const b = await acceptedClaim('Resolution loser.');
    const flagged = await run(
      'contradiction.flag',
      { claimAId: a, claimBId: b },
      flagContradictionHandler,
    );
    const contradictionId = (flagged.result as { contradictionId: string }).contradictionId;

    const resolved = await run(
      'contradiction.resolve',
      {
        contradictionId,
        resolution: 'A is correct; B was based on an old draft.',
        resolvedClaimId: a,
      },
      resolveContradictionHandler,
    );
    expect((resolved.result as { status: string }).status).toBe('resolved');

    // Retraction is a separate command with its own reason and its own cascade. Folding it
    // in here would hide a knowledge-base-wide change inside a bookkeeping call.
    expect((await claimRow(b)).retracted_at).toBeNull();
  });
});

describe('§9.5 — missions', () => {
  it('enforces the lifecycle and requires a reason where it matters', async () => {
    const mission = await run(
      'mission.create',
      { title: 'Lifecycle', objective: 'Check transitions' },
      createMissionHandler,
    );
    const missionId = (mission.result as { missionId: string }).missionId;

    await expect(
      run('mission.transition', { missionId, toState: 'done' }, transitionMissionHandler),
    ).rejects.toMatchObject({ problem: { status: 400 } });

    await run('mission.transition', { missionId, toState: 'active' }, transitionMissionHandler);

    await expect(
      run('mission.transition', { missionId, toState: 'blocked' }, transitionMissionHandler),
    ).rejects.toMatchObject({ problem: { status: 400 } });

    const blocked = await run(
      'mission.transition',
      { missionId, toState: 'blocked', reason: 'Waiting on the client' },
      transitionMissionHandler,
    );
    expect((blocked.result as { to: string }).to).toBe('blocked');
  });

  it('builds a timeline from the journal covering every kind of change', async () => {
    const mission = await run(
      'mission.create',
      { title: 'Timeline', objective: 'Check the journal is the timeline' },
      createMissionHandler,
    );
    const missionId = (mission.result as { missionId: string }).missionId;

    await run('mission.transition', { missionId, toState: 'active' }, transitionMissionHandler);
    await run(
      'decision.record',
      {
        missionId,
        title: 'Use RRF',
        statement: 'Hybrid retrieval will use RRF.',
        options: [
          { label: 'RRF', chosen: true },
          { label: 'Weighted sum', rejectedBecause: 'needs tuning' },
        ],
      },
      recordDecisionHandler,
    );
    const claim = await run(
      'claim.propose',
      { statement: 'A timeline claim.', missionId },
      proposeClaimHandler,
    );
    await run(
      'claim.accept',
      { claimId: (claim.result as { claimId: string }).claimId, userAssertion: true },
      acceptClaimHandler,
    );
    await run(
      'outcome.record',
      { missionId, statement: 'Plan delivered.', result: 'success' },
      recordOutcomeHandler,
    );

    const timeline = await getMissionTimeline(db.appPool, ctx, missionId);
    const types = timeline.items.map((i) => i.event_type);

    expect(types).toContain('mission.created');
    expect(types).toContain('mission.transitioned');
    expect(types).toContain('decision.recorded');
    expect(types).toContain('claim.proposed');
    expect(types).toContain('claim.accepted');
    expect(types).toContain('outcome.recorded');

    // The journal's sequence is the ordering; nothing re-sorts it.
    const sequences = timeline.items.map((i) => i.sequence);
    expect([...sequences].sort((a, b) => a - b)).toEqual(sequences);
  });
});

describe('§20.2 — provenance', () => {
  it('reports support, ancestry and what a retraction would flag', async () => {
    const premise = await acceptedClaim('Provenance premise.');
    const derived = await acceptedClaim('Provenance dependent.', [premise]);

    const provenance = await getClaimProvenance(db.appPool, ctx, derived);
    expect(provenance.depends_on.map((d) => d.claim_id)).toContain(premise);
    expect(provenance.history.map((h) => h.event_type)).toEqual([
      'claim.proposed',
      'claim.accepted',
    ]);

    // From the premise's side: the honest answer to "what breaks if I retract this".
    const premiseProvenance = await getClaimProvenance(db.appPool, ctx, premise);
    expect(premiseProvenance.dependents.map((d) => d.claim_id)).toContain(derived);
  });
});
