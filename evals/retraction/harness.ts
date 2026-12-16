import type { Pool } from 'pg';
import { withTenantTransaction } from '@robbie-brain/db';
import { executeCommand } from '../../services/brain-api/src/modules/journal/application/command-bus.js';
import {
  acceptClaimHandler,
  proposeClaimHandler,
  retractClaimHandler,
} from '../../services/brain-api/src/modules/cognition/application/handlers.js';
import {
  createMissionHandler,
  transitionMissionHandler,
} from '../../services/brain-api/src/modules/missions/application/handlers.js';
import { compileContext } from '../../services/brain-api/src/modules/context/application/compiler.js';
import { groundTruth, transitiveDependents, type Scenario } from './scenarios.js';

/**
 * Runs a retraction scenario through Robbie's real command handlers and context compiler, then
 * scores what an agent would be *told* under three memory policies, all derived from the same
 * run so the comparison cannot drift:
 *
 *   - `flat`     — retraction removes only the retracted claim. What a store with delete and no
 *                  dependency tracking does.
 *   - `closure`  — retraction removes the retracted claim and everything derived from it.
 *                  What auto-invalidating memories do.
 *   - `robbie`   — the real system: dependents are flagged, kept, and shown as contested.
 *
 * Each claim ends up `settled` (presented as established), `contested` (present, with a
 * warning) or `absent`. Against the justification-based ground truth:
 *
 *   stale emission   — should be OUT but is presented settled. The failure that matters: an
 *                      agent acts on a premise that was withdrawn.
 *   false withdrawal — should be IN but is absent. Real knowledge destroyed.
 *   over-flag        — should be IN but is contested. The cost of caution, paid in review.
 */

export type Policy = 'flat' | 'closure' | 'robbie';
export type Presentation = 'settled' | 'contested' | 'absent';

export interface ScenarioOutcome {
  scenario: string;
  family: Scenario['family'];
  policy: Policy;
  inCount: number;
  outCount: number;
  staleEmission: number;
  falseWithdrawal: number;
  overFlag: number;
  /** Claims a person must now re-examine. */
  reviewBurden: number;
  truncated: boolean;
}

export interface Principal {
  userId: string;
  organizationId: string;
  spaceId: string;
  deviceId: string;
}

/**
 * `scenario` is the truth. `recorded`, when given, is what the memory was *told* — the same
 * claims with a corrupted dependency graph, as an LLM extractor would produce. The memory acts
 * on `recorded`; it is scored against `scenario`.
 */
export async function runScenario(
  pool: Pool,
  who: Principal,
  scenario: Scenario,
  recorded: Scenario = scenario,
): Promise<ScenarioOutcome[]> {
  const actor = { type: 'user' as const, id: who.userId, deviceId: who.deviceId };
  const ctx = { userId: who.userId, organizationId: who.organizationId };
  const run = <P, R>(
    commandType: string,
    payload: P,
    handler: Parameters<typeof executeCommand<P, R>>[2],
  ) =>
    executeCommand<P, R>(
      pool,
      {
        clientCommandId: crypto.randomUUID(),
        commandType,
        organizationId: who.organizationId,
        spaceId: who.spaceId,
        actor,
        payload,
      },
      handler,
    );

  const mission = await run(
    'mission.create',
    { title: scenario.name, objective: 'retraction benchmark', definitionOfDone: 'n/a' },
    createMissionHandler,
  );
  const missionId = (mission.result as { missionId: string }).missionId;
  await run('mission.transition', { missionId, toState: 'active' }, transitionMissionHandler);

  const ids = new Map<string, string>(); // spec id -> database id
  const specIdOf = new Map<string, string>();
  for (const spec of recorded.claims) {
    let support: { evidenceId: string }[] = [];
    if (spec.ownEvidence) {
      const evidenceId = await withTenantTransaction(
        pool,
        { ...ctx, spaceIds: [who.spaceId] },
        async (client) => {
          const { rows } = await client.query<{ id: string }>(
            `INSERT INTO evidence (organization_id, space_id, kind, title, ingest_state)
             VALUES ($1,$2,'text',$3,'available') RETURNING id`,
            [who.organizationId, who.spaceId, `evidence for ${spec.id}`],
          );
          return rows[0]!.id;
        },
      );
      support = [{ evidenceId }];
    }
    const proposed = await run(
      'claim.propose',
      {
        statement: `${scenario.name}/${spec.id}`,
        missionId,
        ...(support.length ? { support } : {}),
        ...(spec.dependsOn.length ? { dependsOn: spec.dependsOn.map((d) => ids.get(d)!) } : {}),
      },
      proposeClaimHandler,
    );
    const claimId = (proposed.result as { claimId: string }).claimId;
    ids.set(spec.id, claimId);
    specIdOf.set(claimId, spec.id);
    await run('claim.accept', { claimId, userAssertion: true }, acceptClaimHandler);
  }

  const retraction = await run(
    'claim.retract',
    { claimId: ids.get(scenario.retract)!, reason: 'benchmark withdrawal' },
    retractClaimHandler,
  );
  const truncated = (retraction.result as { truncated: boolean }).truncated;

  const pack = await compileContext(pool, ctx, {
    mission_id: missionId,
    space_ids: [who.spaceId],
    consumer: { type: 'codex', model: 'gpt-5' },
    budgets: { max_tokens: 200_000 },
  } as never);
  const verified = pack.context!.verified_claims;
  const presentedByRobbie = new Map<string, Presentation>();
  for (const c of verified) {
    const spec = specIdOf.get(c.id);
    if (spec) presentedByRobbie.set(spec, c.needs_review_reason ? 'contested' : 'settled');
  }

  const truth = groundTruth(scenario);
  // What an auto-invalidating memory removes is decided from the graph it holds, not the true one.
  const dependents = transitiveDependents(recorded, scenario.retract);
  const all = scenario.claims.map((c) => c.id);

  const view = (policy: Policy): Map<string, Presentation> => {
    const out = new Map<string, Presentation>();
    for (const id of all) {
      if (policy === 'robbie') out.set(id, presentedByRobbie.get(id) ?? 'absent');
      else if (policy === 'flat') out.set(id, id === scenario.retract ? 'absent' : 'settled');
      else out.set(id, id === scenario.retract || dependents.has(id) ? 'absent' : 'settled');
    }
    return out;
  };

  const inIds = all.filter((id) => truth.has(id));
  const outIds = all.filter((id) => !truth.has(id));

  return (['flat', 'closure', 'robbie'] as const).map((policy) => {
    const shown = view(policy);
    const outcome: ScenarioOutcome = {
      scenario: scenario.name,
      family: scenario.family,
      policy,
      inCount: inIds.length,
      outCount: outIds.length,
      staleEmission: outIds.filter((id) => shown.get(id) === 'settled').length,
      falseWithdrawal: inIds.filter((id) => shown.get(id) === 'absent').length,
      overFlag: inIds.filter((id) => shown.get(id) === 'contested').length,
      reviewBurden: all.filter((id) => shown.get(id) === 'contested').length,
      truncated: policy === 'robbie' && truncated,
    };
    return outcome;
  });
}

export interface PolicySummary {
  policy: Policy;
  staleEmissionRate: number;
  falseWithdrawalRate: number;
  overFlagRate: number;
  reviewBurden: number;
  scenarios: number;
}

export function summarize(outcomes: readonly ScenarioOutcome[]): PolicySummary[] {
  return (['flat', 'closure', 'robbie'] as const).map((policy) => {
    const rows = outcomes.filter((o) => o.policy === policy);
    const sum = (f: (o: ScenarioOutcome) => number) => rows.reduce((a, o) => a + f(o), 0);
    const rate = (n: number, d: number) => (d === 0 ? 0 : n / d);
    return {
      policy,
      staleEmissionRate: rate(
        sum((o) => o.staleEmission),
        sum((o) => o.outCount),
      ),
      falseWithdrawalRate: rate(
        sum((o) => o.falseWithdrawal),
        sum((o) => o.inCount),
      ),
      overFlagRate: rate(
        sum((o) => o.overFlag),
        sum((o) => o.inCount),
      ),
      reviewBurden: sum((o) => o.reviewBurden),
      scenarios: rows.length,
    };
  });
}

export function formatSummary(summary: readonly PolicySummary[]): string {
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`.padStart(7);
  const lines = ['policy   stale-emission  false-withdrawal  over-flag  review-burden'];
  for (const s of summary) {
    lines.push(
      `${s.policy.padEnd(8)} ${pct(s.staleEmissionRate)}         ${pct(s.falseWithdrawalRate)}` +
        `          ${pct(s.overFlagRate)}   ${String(s.reviewBurden).padStart(8)}`,
    );
  }
  return lines.join('\n');
}
