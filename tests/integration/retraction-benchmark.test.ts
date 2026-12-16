import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED } from '@robbie-brain/db';
import { buildScenarios } from '../../evals/retraction/scenarios.js';
import {
  formatSummary,
  runScenario,
  summarize,
  type PolicySummary,
  type ScenarioOutcome,
} from '../../evals/retraction/harness.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Retraction benchmark v1 (docs/review-2026-12.md §3). Model-free and deterministic: it scores
 * what the memory layer tells an agent after a premise is withdrawn, against justification-based
 * ground truth. Run with `ROBBIE_BENCH_OUT=path` to also write the per-scenario rows as JSON.
 */

let db: TestDatabase;
const outcomes: ScenarioOutcome[] = [];
let summary: PolicySummary[];

beforeAll(async () => {
  db = await startTestDatabase();
  const who = { ...SEED.alice, spaceId: SEED.alice.spaceId };
  for (const scenario of buildScenarios()) {
    outcomes.push(...(await runScenario(db.appPool, who, scenario)));
  }
  summary = summarize(outcomes);
  console.log('\n' + formatSummary(summary));
  if (process.env.ROBBIE_BENCH_OUT) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(process.env.ROBBIE_BENCH_OUT, JSON.stringify({ summary, outcomes }, null, 2));
  }
}, 600_000);

afterAll(async () => {
  await db?.stop();
});

const of = (policy: string) => summary.find((s) => s.policy === policy)!;

describe('retraction benchmark v1', () => {
  it('shows a memory with no dependency tracking presents withdrawn premises as settled', () => {
    expect(of('flat').staleEmissionRate).toBeGreaterThan(0.5);
  });

  it('shows auto-invalidation destroys knowledge that was independently supported', () => {
    expect(of('closure').falseWithdrawalRate).toBeGreaterThan(0);
  });

  it('never destroys independently supported knowledge', () => {
    expect(of('robbie').falseWithdrawalRate).toBe(0);
  });

  it('does not ask for review of claims that have evidence of their own', () => {
    expect(of('robbie').overFlagRate).toBe(0);
  });

  it('never presents a claim derived from a withdrawn premise as settled', () => {
    const offenders = outcomes.filter((o) => o.policy === 'robbie' && o.staleEmission > 0);
    expect(
      offenders.map((o) => `${o.scenario}: ${o.staleEmission} stale`),
      'stale emission by Robbie',
    ).toEqual([]);
  });
});
