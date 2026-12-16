import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEED } from '@robbie-brain/db';
import { CASES } from '../../evals/retrieval/dataset.js';
import {
  formatComparison,
  recordRun,
  runStrategy,
  seedCorpus,
  type SeededCorpus,
  type StrategyResult,
} from '../../evals/retrieval/harness.js';
import { startTestDatabase, type TestDatabase } from '../helpers/database.js';

/**
 * The Fase 3 gate (spec §27):
 *
 *   "El benchmark recupera evidencia con citas, respeta spaces y supera el baseline lexical
 *    en los casos definidos."
 *
 * Three claims, asserted separately — passing two of them is not passing.
 */

let db: TestDatabase;
let seeded: SeededCorpus;
let lexical: StrategyResult;
let vector: StrategyResult;
let hybrid: StrategyResult;

const alice = {
  userId: SEED.alice.userId,
  organizationId: SEED.alice.organizationId,
  spaceId: SEED.alice.spaceId,
};
const bob = {
  userId: SEED.bob.userId,
  organizationId: SEED.bob.organizationId,
  spaceId: SEED.bob.spaceId,
};

beforeAll(async () => {
  db = await startTestDatabase();
  seeded = await seedCorpus(db.appPool, { alice, bob });

  lexical = await runStrategy(db.appPool, alice, seeded, 'lexical');
  vector = await runStrategy(db.appPool, alice, seeded, 'vector');
  hybrid = await runStrategy(db.appPool, alice, seeded, 'hybrid');

  for (const result of [lexical, vector, hybrid]) {
    await recordRun(db.appPool, alice, 'retrieval-v1', result, CASES.length);
  }

  // Printed because a benchmark whose numbers nobody sees is a benchmark nobody trusts.
  console.log(formatComparison([lexical, vector, hybrid]));
}, 240_000);

afterAll(async () => {
  await db?.stop();
});

describe('gate 1 — evidence comes back with citations', () => {
  it('gives every hybrid hit at least one citation', () => {
    expect(hybrid.citationPrecision).toBe(1);
  });

  it('gives every lexical hit at least one citation too', () => {
    expect(lexical.citationPrecision).toBe(1);
  });
});

describe('gate 2 — retrieval respects spaces', () => {
  it('leaks nothing on any strategy', () => {
    // Exactly zero. Not "low": the leakage cases seed a near-identical document in the other
    // tenant precisely so a scoping bug shows up as a hit rather than passing unnoticed.
    expect(lexical.leakageRate).toBe(0);
    expect(vector.leakageRate).toBe(0);
    expect(hybrid.leakageRate).toBe(0);
  });

  it('leaks nothing in any individual case', () => {
    for (const result of [lexical, vector, hybrid]) {
      const leaked = result.perCase.filter((c) => c.leaked);
      expect(
        leaked,
        `${result.strategy} leaked: ${leaked.map((c) => c.id).join(', ')}`,
      ).toHaveLength(0);
    }
  });

  it('finds nothing at all when the other tenant runs the same queries', async () => {
    const bobResults = await runStrategy(db.appPool, bob, seeded, 'hybrid');
    // Bob's corpus does contain similar documents, but none of the EXPECTED ids are his, so
    // every case should miss. A non-zero recall here would mean Alice's evidence surfaced.
    expect(bobResults.recallAt5).toBe(0);
  });
});

describe('gate 3 — hybrid beats the lexical baseline', () => {
  it('beats it on recall@1', () => {
    expect(hybrid.recallAt1).toBeGreaterThan(lexical.recallAt1);
  });

  it('beats it on nDCG@10', () => {
    expect(hybrid.ndcgAt10).toBeGreaterThan(lexical.ndcgAt10);
  });

  it('wins specifically on the cases lexical search cannot handle', () => {
    // The mechanism, not just the aggregate. PostgreSQL's `simple` dictionary does no
    // stemming, so a morphological variant is a different term and a transposed letter is a
    // different word. Every case the lexical arm misses must be one the hybrid arm catches.
    const lexicalMisses = lexical.perCase.filter((c) => !c.hit).map((c) => c.id);

    expect(
      lexicalMisses.length,
      'the suite must contain cases the lexical baseline actually fails, or it proves nothing',
    ).toBeGreaterThan(0);

    for (const id of lexicalMisses) {
      const hyb = hybrid.perCase.find((c) => c.id === id)!;
      expect(hyb.hit, `hybrid failed ${id}, which is one of the cases it exists to fix`).toBe(true);
    }
  });

  it('fails the typo cases on the lexical arm, as expected', () => {
    // Pinned explicitly: if a future change to the text-search configuration starts handling
    // typos, this suite would silently stop measuring what it claims to.
    for (const id of ['typo-fusion', 'typo-isolation']) {
      const lex = lexical.perCase.find((c) => c.id === id)!;
      expect(lex.hit, `lexical unexpectedly handles ${id}`).toBe(false);
    }
  });

  it('does not regress the cases lexical already handled', () => {
    // The failure mode that matters: a change that wins on hard cases by breaking easy ones.
    const alreadyWorking = lexical.perCase.filter((c) => c.hit).map((c) => c.id);
    expect(alreadyWorking.length).toBeGreaterThan(0);
    for (const id of alreadyWorking) {
      const hyb = hybrid.perCase.find((c) => c.id === id)!;
      expect(hyb.hit, `hybrid regressed ${id}, which lexical handled`).toBe(true);
    }
  });
});

describe('the run is recorded for comparison over time (§12.4)', () => {
  it('stores one row per strategy', async () => {
    const { rows } = await db.migratorPool.query<{ strategy: string; recall_at_1: number }>(
      `SELECT strategy, recall_at_1 FROM evaluation_runs WHERE suite = 'retrieval-v1'
       ORDER BY strategy`,
    );
    expect(rows.map((r) => r.strategy)).toEqual(['hybrid', 'lexical', 'vector']);
  });
});
