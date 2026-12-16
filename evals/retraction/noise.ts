import { mulberry32, type Scenario } from './scenarios.js';

/**
 * Corrupt the dependency graph the memory is told about, the way a model proposing edges would.
 *
 * - **drop**: a true edge goes unrecorded. The memory does not know the claim depended on the
 *   premise, so a retraction cannot reach it. This is the dangerous direction — it is silent.
 * - **spurious**: an edge that is not true is recorded between existing claims (always from a
 *   later claim to an earlier one, so the graph stays acyclic). This costs review, and, if the
 *   claim sits on a retracted premise it did not need, an unnecessary doubt.
 *
 * Ground truth is never perturbed; only what the memory is given.
 */
export function perturbEdges(
  scenario: Scenario,
  rates: { drop: number; spurious: number },
  seed: number,
): Scenario {
  const rng = mulberry32(seed);
  const claims = scenario.claims.map((claim, index) => {
    const dependsOn = claim.dependsOn.filter(() => rng() >= rates.drop);
    if (index > 0 && rng() < rates.spurious) {
      const candidate = scenario.claims[Math.floor(rng() * index)]!.id;
      if (!dependsOn.includes(candidate)) dependsOn.push(candidate);
    }
    return { ...claim, dependsOn };
  });
  return { ...scenario, claims };
}
