import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED } from '@robbie-brain/db';
import { buildScenarios, type Scenario } from '../../evals/retraction/scenarios.js';
import { perturbEdges } from '../../evals/retraction/noise.js';
import {
  runScenario,
  summarize,
  type PolicySummary,
  type ScenarioOutcome,
} from '../../evals/retraction/harness.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * Retraction benchmark, noisy edges. The clean suite shares a model of justification with the
 * mechanism, so it can only show the implementation is faithful. Here the memory is given a
 * corrupted dependency graph — edges dropped and invented, as a model extracting them would —
 * and scored against the true one. The question is how fast "never presents a withdrawn premise
 * as settled" degrades, and whether the failure is silent.
 *
 * Opt-in (`pnpm bench:retraction-noise`): about two minutes a seed. `ROBBIE_BENCH_SEEDS=4-6` picks
 * the seeds, so that a long run can be split between processes, and `ROBBIE_BENCH_OUT=path` writes
 * the counts of every seed as JSON.
 */

let db: TestDatabase;
const [first = 1, last = first] = (process.env.ROBBIE_BENCH_SEEDS ?? '1-3').split('-').map(Number);
const SEEDS = Array.from({ length: last - first + 1 }, (_, i) => first + i);
const DROP_RATES = [0, 0.1, 0.2, 0.3, 0.5];
const SPURIOUS_RATES = [0, 0.2, 0.5];

interface Cell {
  drop: number;
  spurious: number;
  summary: PolicySummary[];
}
/** Counts, not rates: seeds run by different processes are added up later. */
const counts: Record<string, string | number>[] = [];

const edgesOf = (scenario: Scenario) =>
  new Set(scenario.claims.flatMap((c) => c.dependsOn.map((on) => `${c.id}>${on}`)));
const cells: Cell[] = [];

const enabled = process.env.ROBBIE_BENCH_NOISE === '1';

beforeAll(async () => {
  if (!enabled) return;
  db = await startTestDatabase();
  const who = { ...SEED.alice, spaceId: SEED.alice.spaceId };
  const scenarios = buildScenarios();
  for (const drop of DROP_RATES) {
    for (const spurious of SPURIOUS_RATES) {
      const outcomes: ScenarioOutcome[] = [];
      for (const seed of SEEDS) {
        const ofSeed: ScenarioOutcome[] = [];
        let edges = 0;
        let kept = 0;
        for (const [index, scenario] of scenarios.entries()) {
          // A stream of its own for every scenario. They used to be seeded by the length of the
          // scenario's name, so most of them shared one and lost the same edges together.
          const recorded =
            drop === 0 && spurious === 0
              ? scenario
              : perturbEdges(scenario, { drop, spurious }, seed * 1000 + index);
          const truth = edgesOf(scenario);
          const told = edgesOf(recorded);
          edges += truth.size;
          kept += [...truth].filter((edge) => told.has(edge)).length;
          ofSeed.push(...(await runScenario(db.appPool, who, scenario, recorded)));
        }
        outcomes.push(...ofSeed);
        for (const policy of ['flat', 'closure', 'robbie'] as const) {
          const rows = ofSeed.filter((o) => o.policy === policy);
          const sum = (
            key: 'inCount' | 'outCount' | 'staleEmission' | 'falseWithdrawal' | 'overFlag',
          ) => rows.reduce((total, row) => total + row[key], 0);
          counts.push({
            drop,
            spurious,
            seed,
            policy,
            scenarios: rows.length,
            edges,
            edges_recorded: kept,
            out: sum('outCount'),
            in: sum('inCount'),
            stale: sum('staleEmission'),
            false_withdrawal: sum('falseWithdrawal'),
            over_flag: sum('overFlag'),
          });
        }
      }
      cells.push({ drop, spurious, summary: summarize(outcomes) });
    }
  }
  const pct = (x: number) => `${(x * 100).toFixed(1)}%`.padStart(6);
  const lines = ['drop  spur | flat-stale  closure(stale/false-wd)  robbie(stale/over-flag)'];
  for (const c of cells) {
    const f = c.summary.find((s) => s.policy === 'flat')!;
    const k = c.summary.find((s) => s.policy === 'closure')!;
    const r = c.summary.find((s) => s.policy === 'robbie')!;
    lines.push(
      `${c.drop.toFixed(1)}   ${c.spurious.toFixed(1)}  | ${pct(f.staleEmissionRate)}     ` +
        `${pct(k.staleEmissionRate)} / ${pct(k.falseWithdrawalRate)}        ` +
        `${pct(r.staleEmissionRate)} / ${pct(r.overFlagRate)}`,
    );
  }
  console.log('\n' + lines.join('\n'));
  if (process.env.ROBBIE_BENCH_OUT) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(process.env.ROBBIE_BENCH_OUT, JSON.stringify(counts, null, 2));
  }
}, 1_200_000);

afterAll(async () => {
  await db?.stop();
});

const at = (drop: number, spurious: number, policy: string) =>
  cells
    .find((c) => c.drop === drop && c.spurious === spurious)!
    .summary.find((s) => s.policy === policy)!;

// Six minutes of containers; opt in with `pnpm bench:retraction-noise`.
describe.skipIf(!enabled)('retraction benchmark — noisy dependency edges', () => {
  it('is exact when the edges are exact', () => {
    expect(at(0, 0, 'robbie').staleEmissionRate).toBe(0);
  });

  it('degrades as edges go missing — the failure is silent', () => {
    const rates = DROP_RATES.map((d) => at(d, 0, 'robbie').staleEmissionRate);
    for (let i = 1; i < rates.length; i++) expect(rates[i]!).toBeGreaterThanOrEqual(rates[i - 1]!);
    expect(rates.at(-1)!).toBeGreaterThan(0.1);
  });

  it('is never worse than a memory with no dependency tracking', () => {
    for (const d of DROP_RATES) {
      expect(at(d, 0, 'robbie').staleEmissionRate).toBeLessThanOrEqual(
        at(d, 0, 'flat').staleEmissionRate,
      );
    }
  });

  it('pays for invented edges in review, not in stale beliefs', () => {
    expect(at(0, 0.5, 'robbie').staleEmissionRate).toBe(0);
    expect(at(0, 0.5, 'robbie').overFlagRate).toBeGreaterThan(at(0, 0, 'robbie').overFlagRate);
  });
});
