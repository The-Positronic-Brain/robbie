/**
 * Retraction scenarios with known ground truth.
 *
 * Every other agent-memory system claims to handle a stale premise; none publishes a benchmark
 * for it. This one is model-free and deterministic on purpose: the question is not whether a
 * model can *notice* that a belief is stale, but what the memory layer *tells the agent* once a
 * premise is withdrawn — which is decidable from the dependency structure alone.
 *
 * Ground truth is justification-based (Doyle 1979): a claim is IN when it has independent
 * evidence of its own, or when it has premises and all of them are IN, or when it is a bare
 * assertion with neither. The retracted claim is OUT. Nothing else is a judgement call, which
 * is what lets the metrics be exact.
 */

export interface ClaimSpec {
  id: string;
  /** Independent evidence, unaffected by anything else being withdrawn. */
  ownEvidence: boolean;
  /** Premises it was derived from. All of them, unless `ownEvidence` gives it another route. */
  dependsOn: string[];
}

export interface Scenario {
  name: string;
  family: 'chain' | 'fanout' | 'independent-support' | 'diamond' | 'control' | 'random';
  claims: ClaimSpec[];
  retract: string;
}

/** Ids of the claims that remain believed after `retract` is withdrawn. */
export function groundTruth(scenario: Scenario): Set<string> {
  const byId = new Map(scenario.claims.map((c) => [c.id, c]));
  const memo = new Map<string, boolean>();
  const isIn = (id: string): boolean => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (id === scenario.retract) result = false;
    else {
      const claim = byId.get(id)!;
      result =
        claim.ownEvidence || claim.dependsOn.length === 0 || claim.dependsOn.every((d) => isIn(d));
    }
    memo.set(id, result);
    return result;
  };
  return new Set(scenario.claims.filter((c) => isIn(c.id)).map((c) => c.id));
}

/** Transitive dependents of `root` — what an auto-retracting memory would remove. */
export function transitiveDependents(scenario: Scenario, root: string): Set<string> {
  const out = new Set<string>();
  let frontier = [root];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const claim of scenario.claims) {
      if (!out.has(claim.id) && claim.dependsOn.some((d) => frontier.includes(d))) {
        out.add(claim.id);
        next.push(claim.id);
      }
    }
    frontier = next;
  }
  return out;
}

const claim = (id: string, dependsOn: string[] = [], ownEvidence = false): ClaimSpec => ({
  id,
  dependsOn,
  ownEvidence,
});

/** Seeded PRNG, so a "random" suite is the same suite on every machine. */
export function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildScenarios(randomCount = 30, seed = 20261216): Scenario[] {
  const scenarios: Scenario[] = [];

  // A derivation chain of increasing length. Past the cascade's depth bound the question is
  // whether the memory admits it stopped looking, or presents the far end as settled.
  for (const length of [2, 3, 5, 6, 8, 12]) {
    const claims = [claim('c0')];
    for (let i = 1; i <= length; i++) claims.push(claim(`c${i}`, [`c${i - 1}`]));
    scenarios.push({ name: `chain-${length}`, family: 'chain', claims, retract: 'c0' });
  }

  scenarios.push({
    name: 'fanout-8',
    family: 'fanout',
    claims: [claim('root'), ...Array.from({ length: 8 }, (_, i) => claim(`leaf${i}`, ['root']))],
    retract: 'root',
  });

  // Derived from the retracted premise but also grounded in its own evidence: still true.
  scenarios.push({
    name: 'independent-support',
    family: 'independent-support',
    claims: [claim('p'), claim('both', ['p'], true), claim('only', ['p'])],
    retract: 'p',
  });

  // Needs two premises; one survives, one is withdrawn. Conjunctive, so it falls.
  scenarios.push({
    name: 'diamond',
    family: 'diamond',
    claims: [
      claim('a'),
      claim('b'),
      claim('ab', ['a', 'b']),
      claim('abc', ['ab']),
      claim('b-only', ['b']),
    ],
    retract: 'a',
  });

  // Nothing depends on the retracted claim. Anything flagged here is a false alarm.
  scenarios.push({
    name: 'control-unrelated',
    family: 'control',
    claims: [claim('x'), claim('y'), claim('z', ['y']), claim('victim')],
    retract: 'victim',
  });

  const rng = mulberry32(seed);
  for (let s = 0; s < randomCount; s++) {
    const size = 6 + Math.floor(rng() * 10);
    const claims: ClaimSpec[] = [];
    for (let i = 0; i < size; i++) {
      const candidates = claims.map((c) => c.id);
      const dependsOn: string[] = [];
      if (candidates.length > 0 && rng() < 0.75) {
        const k = 1 + Math.floor(rng() * Math.min(2, candidates.length));
        while (dependsOn.length < k) {
          const pick = candidates[Math.floor(rng() * candidates.length)]!;
          if (!dependsOn.includes(pick)) dependsOn.push(pick);
        }
      }
      claims.push(claim(`n${i}`, dependsOn, dependsOn.length > 0 && rng() < 0.25));
    }
    scenarios.push({
      name: `random-${s}`,
      family: 'random',
      claims,
      retract: claims[Math.floor(rng() * Math.min(claims.length, 4))]!.id,
    });
  }
  return scenarios;
}
