import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  createMissionHandler,
  createOpenLoopHandler,
  recordDecisionHandler,
  transitionMissionHandler,
} from '../../services/brain-api/src/modules/missions/application/handlers.js';
import {
  acceptClaimHandler,
  correctClaimHandler,
  flagContradictionHandler,
  proposeClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import { compileContext } from '../../services/brain-api/src/modules/context/application/compiler.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * The Fase 4 gate (spec §27):
 *
 *   "Dos agentes distintos continúan la misma misión usando el mismo estado sin leer el
 *    historial completo."
 *
 * Two different agents continue the same mission from the same state, without reading the
 * full history. That is the payoff of everything before it, and it decomposes into properties
 * that can each be checked: the pack is complete enough to act on, identical state produces an
 * identical manifest for both agents, a second visit returns only what changed, and a
 * correction is reflected rather than remembered.
 */

let db: TestDatabase;
let missionId: string;

const ORG = SEED.alice.organizationId;
const SPACE = SEED.alice.spaceId;
const ctx = { userId: SEED.alice.userId, organizationId: ORG };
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

async function acceptedClaim(
  statement: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const proposed = await run(
    'claim.propose',
    { statement, missionId, ...extra },
    proposeClaimHandler,
  );
  const claimId = (proposed.result as { claimId: string }).claimId;
  await run('claim.accept', { claimId, userAssertion: true }, acceptClaimHandler);
  return claimId;
}

const compile = (overrides: Record<string, unknown> = {}) =>
  compileContext(db.appPool, ctx, {
    mission_id: missionId,
    space_ids: [SPACE],
    consumer: { type: 'codex', model: 'gpt-5' },
    ...overrides,
  } as never);

beforeAll(async () => {
  db = await startTestDatabase();

  const mission = await run(
    'mission.create',
    {
      title: 'Preparar el plan tecnico de Atlas',
      objective: 'Deliver a technical plan the client approves',
      definitionOfDone: 'Plan reviewed by the client and signed off',
    },
    createMissionHandler,
  );
  missionId = (mission.result as { missionId: string }).missionId;
  await run('mission.transition', { missionId, toState: 'active' }, transitionMissionHandler);

  await acceptedClaim('The client budget is fixed at 50k.');
  await acceptedClaim('Retrieval must use reciprocal rank fusion.', { claimType: 'constraint' });
  await acceptedClaim('Deploy with Docker Compose on the client VPS.', { claimType: 'procedure' });

  // A proposal that was never accepted — it must appear as uncertain, not as believed.
  await run(
    'claim.propose',
    { statement: 'The client may want a mobile app.', missionId },
    proposeClaimHandler,
  );

  await run(
    'decision.record',
    {
      missionId,
      title: 'Retrieval approach',
      statement: 'Use reciprocal rank fusion over lexical and vector arms.',
      rationale: 'Rank fusion avoids tuning score normalisation per corpus.',
      options: [
        { label: 'RRF', chosen: true },
        { label: 'Weighted score sum', rejectedBecause: 'needs retuning as the corpus grows' },
      ],
    },
    recordDecisionHandler,
  );

  await run(
    'open_loop.create',
    { missionId, question: 'Which OIDC provider will the client run?', loopType: 'question' },
    createOpenLoopHandler,
  );
}, 240_000);

afterAll(async () => {
  await db?.stop();
});

describe('§13.2 — the pack contains what an agent needs to act', () => {
  it('carries the objective and definition of done', async () => {
    const pack = await compile();
    expect(pack.context!.objective).toContain('technical plan');
    expect(pack.context!.definition_of_done).toContain('signed off');
  });

  it('separates what is believed from what is merely proposed', async () => {
    const pack = await compile();
    const verified = pack.context!.verified_claims.map((c) => c.statement);
    const uncertain = pack.context!.uncertain_claims.map((c) => c.statement);

    expect(verified).toContain('The client budget is fixed at 50k.');
    // §3.4 — a proposal is not a belief, and a pack that blurred them would launder model
    // output into fact.
    expect(uncertain).toContain('The client may want a mobile app.');
    expect(verified).not.toContain('The client may want a mobile app.');
  });

  it('surfaces constraints and procedures in their own sections', async () => {
    const pack = await compile();
    expect(pack.context!.constraints).toContain('Retrieval must use reciprocal rank fusion.');
    expect(pack.context!.relevant_procedures.map((p) => p.statement)).toContain(
      'Deploy with Docker Compose on the client VPS.',
    );
  });

  it('carries decisions with the options that were rejected', async () => {
    const pack = await compile();
    const decision = pack.context!.decisions[0]!;
    expect(decision.title).toBe('Retrieval approach');
    // The rejected option is what stops the next agent reopening a settled debate.
    expect(decision.rejected_options[0]!.label).toBe('Weighted score sum');
    expect(decision.rejected_options[0]!.rejected_because).toContain('retuning');
  });

  it('carries open loops and surfaces questions', async () => {
    const pack = await compile();
    expect(pack.context!.open_loops[0]!.question).toContain('OIDC provider');
    expect(pack.context!.questions).toContain('Which OIDC provider will the client run?');
  });

  it('states what the consumer may and may not do', async () => {
    const pack = await compile();
    expect(pack.context!.allowed_actions).toContain('brain_propose_claim');
    // Stated explicitly, not left as "anything not listed": an absent capability is
    // invisible to a model, a stated prohibition is not.
    expect(pack.context!.forbidden_actions).toContain('execute_action');
    expect(pack.context!.forbidden_actions).toContain('accept_claim_without_human_review');
    expect(pack.context!.allowed_actions).not.toContain('brain_execute');
  });
});

describe('§27 Fase 4 gate — two agents, one mission, no history replay', () => {
  it('gives two different agents the same state', async () => {
    const codex = await compile({ consumer: { type: 'codex', model: 'gpt-5' } });
    const claude = await compile({ consumer: { type: 'claude', model: 'claude-opus-5' } });

    // Different consumers, different cache entries and different packs — but the same
    // underlying state, which is what the manifest attests to.
    expect(codex.compilation_id).not.toBe(claude.compilation_id);
    expect(claude.manifest_hash).toBe(codex.manifest_hash);
    expect(claude.revision).toBe(codex.revision);
    expect(claude.context!.verified_claims.map((c) => c.id).sort()).toEqual(
      codex.context!.verified_claims.map((c) => c.id).sort(),
    );
  });

  it('lets the second agent resume from a revision instead of the whole history', async () => {
    const first = await compile({ consumer: { type: 'codex' } });

    // Agent one does some work.
    await run(
      'decision.record',
      { missionId, title: 'Storage', statement: 'Content-addressed filesystem for now.' },
      recordDecisionHandler,
    );

    // Agent two arrives knowing only what agent one knew.
    const second = await compile({
      consumer: { type: 'claude' },
      known_revision: first.revision,
    });

    expect(second.is_delta).toBe(true);
    expect(second.base_revision).toBe(first.revision);
    expect(second.changed_sections).toContain('decisions');
    // The unchanged sections are reported as unchanged — that is the saving.
    expect(second.changed_sections).not.toContain('definition_of_done');
  });

  it('moves the revision when anything belonging to the mission changes', async () => {
    // The property the delta mechanism rests on. Recording a decision bumps the DECISION
    // aggregate, not the mission row — so a revision taken from `aggregate_versions` would
    // sit still here, serving stale packs from cache and never producing a delta.
    const before = await compile();
    await run(
      'open_loop.create',
      { missionId, question: 'Does the revision move?', loopType: 'question' },
      createOpenLoopHandler,
    );
    const after = await compile();
    expect(after.revision).toBeGreaterThan(before.revision);
  });

  it('reports no changes when nothing moved', async () => {
    const first = await compile();
    const again = await compile({ known_revision: first.revision });
    // A cheap "anything new?" — the same question a resuming agent asks first.
    expect(again.changed_sections ?? []).toEqual([]);
  });

  it('reflects a correction in the next pack without being told', async () => {
    // §28: "el contexto siguiente excluye la afirmación retractada".
    const before = await compile();
    const budget = before.context!.verified_claims.find((c) => c.statement.includes('50k'))!;

    await run(
      'claim.correct',
      {
        claimId: budget.id,
        statement: 'The client budget was raised to 90k.',
        reason: 'Confirmed in the kickoff call.',
      },
      correctClaimHandler,
    );

    const after = await compile();
    const statements = after.context!.verified_claims.map((c) => c.statement);
    expect(statements).toContain('The client budget was raised to 90k.');
    expect(statements).not.toContain('The client budget is fixed at 50k.');
    expect(after.manifest_hash).not.toBe(before.manifest_hash);
  });

  it('keeps a flagged claim visible, carrying its warning', async () => {
    // ADR 0012 — a flag propagates doubt, not falsehood. Hiding the claim would leave the
    // agent with an incomplete picture rather than a cautious one.
    const premise = await acceptedClaim('Deployment target is a single VPS.');
    const dependent = await acceptedClaim('One Compose file is enough.', {
      dependsOn: [premise],
    });
    await run(
      'claim.correct',
      { claimId: premise, statement: 'Deployment spans two hosts.', reason: 'Scope grew.' },
      correctClaimHandler,
    );

    const pack = await compile();
    const flagged = pack.context!.verified_claims.find((c) => c.id === dependent);
    expect(flagged, 'a flagged claim must still appear').toBeDefined();
    expect(flagged!.needs_review_reason).toContain('corrected');

    // And the agent-facing rendering must not file it beside settled claims.
    const markdown = (await compile({ format: 'markdown' })).rendered as string;
    const contestedAt = markdown.indexOf('## Contested');
    expect(contestedAt, 'flagged claims get their own heading').toBeGreaterThan(-1);
    expect(markdown.indexOf('One Compose file is enough.')).toBeGreaterThan(contestedAt);
    const believedAt = markdown.indexOf('## What is believed');
    const believedBlock = markdown.slice(believedAt, contestedAt);
    expect(believedBlock).not.toContain('One Compose file is enough.');
  });
});

describe('§13.3 — contradictions are surfaced, never resolved by the compiler', () => {
  it('includes open contradictions with both sides', async () => {
    const a = await acceptedClaim('The API returns 200 on replay.');
    const b = await acceptedClaim('The API returns 409 on replay.');
    await run(
      'contradiction.flag',
      { claimAId: a, claimBId: b, note: 'Found while writing docs' },
      flagContradictionHandler,
    );

    const pack = await compile();
    const contradiction = pack.context!.contradictions.find(
      (c) => c.claim_a.id === a || c.claim_b.id === a,
    );
    expect(contradiction, 'the contradiction must reach the agent').toBeDefined();
    // Both claims still present: the compiler does not pick a winner (§3.4).
    const statements = pack.context!.verified_claims.map((c) => c.statement);
    expect(statements).toContain('The API returns 200 on replay.');
    expect(statements).toContain('The API returns 409 on replay.');
  });
});

describe('§13.3 — the sensitivity ceiling holds in every section', () => {
  it('keeps a secret claim out of constraints, procedures and contradictions', async () => {
    const secretConstraint = 'SECRET-CONSTRAINT never route this to a hosted model.';
    const secretProcedure = 'SECRET-PROCEDURE rotate the vault key with the root token.';
    const secretSide = 'SECRET-SIDE the acquisition price is 3M.';
    await acceptedClaim(secretConstraint, { claimType: 'constraint', sensitivity: 'secret' });
    await acceptedClaim(secretProcedure, { claimType: 'procedure', sensitivity: 'secret' });
    const secret = await acceptedClaim(secretSide, { sensitivity: 'secret' });
    const visible = await acceptedClaim('The acquisition price is public knowledge.');
    await run(
      'contradiction.flag',
      { claimAId: secret, claimBId: visible, note: 'one side is secret' },
      flagContradictionHandler,
    );

    const pack = await compile();
    const everything = JSON.stringify(pack.context);
    expect(everything).not.toContain('SECRET-');
    // The dispute itself must still reach the agent, with the hidden side withheld.
    const disputed = pack.context!.contradictions.find(
      (c) => c.claim_a.id === visible || c.claim_b.id === visible,
    );
    expect(disputed, 'a dispute over a visible claim must not disappear').toBeDefined();
    expect(JSON.stringify(disputed)).toContain('withheld');
    expect(JSON.stringify(disputed)).not.toContain('one side is secret');
    // The default ceiling is public+internal; widening it must bring them back, so the
    // assertion above is about the filter and not about the claims failing to save.
    const widened = await compile({
      allowed_sensitivity: ['public', 'internal', 'confidential', 'secret'],
    });
    expect(JSON.stringify(widened.context)).toContain('SECRET-CONSTRAINT');
    expect(JSON.stringify(widened.context)).toContain('SECRET-PROCEDURE');
  });
});

describe('§13.3 — token budgets', () => {
  it('fits within a generous budget without truncating', async () => {
    const pack = await compile({ budgets: { max_tokens: 100_000 } });
    expect(pack.truncated_sections).toEqual([]);
  });

  it('drops low-priority sections first under a tight budget', async () => {
    const pack = await compile({ budgets: { max_tokens: 600 } });
    expect(pack.truncated_sections.length).toBeGreaterThan(0);
    // Never the objective or the definition of done: a pack without them is useless, where
    // one without its artifact list is merely thinner.
    expect(pack.truncated_sections).not.toContain('objective');
    expect(pack.truncated_sections).not.toContain('definition_of_done');
    expect(pack.context!.objective).toBeTruthy();
  });

  it('reports truncation rather than silently omitting', async () => {
    const pack = await compile({ budgets: { max_tokens: 600 } });
    for (const section of pack.truncated_sections) {
      const value = (pack.context as unknown as Record<string, unknown>)[section];
      // Emptied, not deleted: a consumer can tell "none" from "not shown" by cross-checking
      // truncated_sections.
      expect(Array.isArray(value) ? value : []).toEqual([]);
    }
  });
});

describe('§13.4 — format projections', () => {
  it('renders Markdown an agent can read directly', async () => {
    const pack = await compile({ format: 'markdown' });
    expect(pack.rendered).toBeTruthy();
    expect(pack.context).toBeUndefined();
    expect(pack.rendered!).toContain('## Objective');
    expect(pack.rendered!).toContain('## Definition of done');
    expect(pack.rendered!).toContain('## What you may not do');
    expect(pack.rendered!).toContain('known_revision');
  });

  it('keeps review warnings visible in Markdown', async () => {
    const pack = await compile({ format: 'markdown' });
    // The renderer must not tidy away uncertainty; that judgement belongs to a person.
    expect(pack.rendered!).toContain('Needs review');
  });

  it('renders a glanceable mobile summary', async () => {
    const pack = await compile({ format: 'mobile' });
    expect(pack.rendered!).toContain('Atlas');
    expect(pack.rendered!.length).toBeLessThan(2000);
  });
});

describe('§13.3 — the compiler records exactly what the consumer received', () => {
  it('stores the compilation and its source items', async () => {
    const pack = await compile();
    const { rows } = await db.migratorPool.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM context_items WHERE compilation_id = $1',
      [pack.compilation_id],
    );
    expect(Number(rows[0]!.n)).toBeGreaterThan(0);
  });

  it('can answer which packs included a given claim', async () => {
    // The query a retraction runs to find stale context.
    const pack = await compile();
    const claimId = pack.context!.verified_claims[0]!.id;
    const { rows } = await db.migratorPool.query<{ compilation_id: string }>(
      `SELECT compilation_id FROM context_items WHERE object_type = 'claim' AND object_id = $1`,
      [claimId],
    );
    expect(rows.length).toBeGreaterThan(0);
  });

  it('meets the §25 latency budget for a model-free pack', async () => {
    const pack = await compile();
    expect(pack.compile_ms).toBeLessThan(2000);
  });
});

describe('§3.6 — scope is explicit here too', () => {
  it('refuses a compile with no spaces', async () => {
    await expect(
      compileContext(db.appPool, ctx, {
        mission_id: missionId,
        space_ids: [],
        consumer: { type: 'codex' },
      } as never),
    ).rejects.toMatchObject({ problem: { status: 400 } });
  });

  it('returns not-found for a mission in another tenant', async () => {
    await expect(
      compileContext(
        db.appPool,
        { userId: SEED.bob.userId, organizationId: SEED.bob.organizationId },
        {
          mission_id: missionId,
          space_ids: [SEED.bob.spaceId],
          consumer: { type: 'codex' },
        } as never,
      ),
    ).rejects.toMatchObject({ problem: { status: 404 } });
  });
});

describe('§13.3 — the budget is measured on what is returned', () => {
  it('fits a rendered Markdown pack to the ceiling, not just its JSON form', async () => {
    const ceiling = 1_000;
    const pack = await compile({ format: 'markdown', budgets: { max_tokens: ceiling } });
    expect(pack.over_budget).toBe(false);
    expect(pack.token_estimate).toBeLessThanOrEqual(ceiling);
  });

  it('says so when required sections alone exceed the ceiling', async () => {
    // Objective, definition of done and current state are never dropped. A mission whose
    // objective is longer than the whole budget cannot honour it, and must not pretend to.
    const big = await run(
      'mission.create',
      {
        title: 'An unusually long brief',
        objective: 'Ship the thing. '.repeat(600),
        definitionOfDone: 'Done.',
      },
      createMissionHandler,
    );
    const bigMissionId = (big.result as { missionId: string }).missionId;
    const pack = await compile({ mission_id: bigMissionId, budgets: { max_tokens: 500 } });
    expect(pack.over_budget).toBe(true);
    expect(pack.token_estimate).toBeGreaterThan(500);
  });
});
