import { createHash } from 'node:crypto';
import { canonicalize } from './hashing.js';

/**
 * Token estimation and section budgeting for the Context Compiler (spec §13.3).
 *
 * §13.1 gives the compiler a hard `max_tokens`. Exceeding it is not a soft failure — the
 * consumer's model will truncate, and it will truncate from wherever the text happens to end,
 * which is the worst possible place. So the compiler decides what to drop, deliberately, and
 * records what it dropped.
 */

/**
 * Estimate tokens without a model-specific tokenizer.
 *
 * A real tokenizer is per-model (cl100k, o200k, SentencePiece …), and the compiler serves
 * several consumers at once, so it cannot use one. The estimate below is deliberately
 * conservative — it OVER-estimates slightly — because under-estimating means a pack that
 * silently overflows the model's window and loses its tail, while over-estimating means a
 * pack that is a little smaller than it needed to be.
 *
 * The heuristic: roughly one token per 4 characters for prose, plus a token for each
 * whitespace-separated word boundary, since real tokenizers split on those. Punctuation and
 * digits tokenize more densely than letters, so they are counted separately.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  const words = text.split(/\s+/).filter(Boolean).length;
  const punctuation = (text.match(/[^\w\s]/g) ?? []).length;
  const digits = (text.match(/\d/g) ?? []).length;
  const base = Math.ceil(text.length / 4);
  // The max keeps short, dense strings (an id, a hash) from being under-counted.
  return Math.max(base, words) + Math.ceil(punctuation / 2) + Math.ceil(digits / 3);
}

/** Estimate the tokens of a JSON-serialisable value as the consumer would receive it. */
export function estimateJsonTokens(value: unknown): number {
  return estimateTokens(canonicalize(value));
}

export interface BudgetSection {
  name: string;
  /** Lower is more important. Section 0 survives every truncation. */
  priority: number;
  tokens: number;
  /** A section that must never be dropped, whatever the budget. */
  required?: boolean;
}

export interface BudgetPlan {
  included: string[];
  dropped: string[];
  totalTokens: number;
  /** True when something had to be dropped. */
  truncated: boolean;
}

/**
 * Decide which sections fit.
 *
 * Strictly by priority, not by any packing heuristic. A greedy "fit the most sections"
 * strategy would sometimes keep three cheap low-priority sections instead of one expensive
 * high-priority one — and an agent that received `artifacts` and `procedures` but not
 * `contradictions` has been actively misled, not merely under-informed.
 *
 * Required sections are included even if that exceeds the budget. Returning a pack with no
 * objective would be worse than returning one slightly over budget, and the overflow is
 * visible in `totalTokens` for the caller to act on.
 */
export function planBudget(sections: readonly BudgetSection[], maxTokens: number): BudgetPlan {
  const ordered = [...sections].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.name < b.name ? -1 : 1;
  });

  const included: string[] = [];
  const dropped: string[] = [];
  let total = 0;

  for (const section of ordered) {
    if (section.required) {
      included.push(section.name);
      total += section.tokens;
      continue;
    }
    // An empty section costs nothing and carries meaning — "no open contradictions" is
    // information — so it is never counted as dropped.
    if (section.tokens === 0) {
      included.push(section.name);
      continue;
    }
    if (total + section.tokens <= maxTokens) {
      included.push(section.name);
      total += section.tokens;
    } else {
      dropped.push(section.name);
    }
  }

  return {
    included,
    dropped,
    totalTokens: total,
    truncated: dropped.length > 0,
  };
}

/**
 * A stable digest of the objects a pack was built from (§13.3).
 *
 * Keyed on object identity and content hash, deliberately NOT on the rendered text. Two
 * compilations that drew on identical state produce the same manifest even if formatting
 * differs, which is what lets a consumer distinguish "nothing I depend on changed" from "the
 * wording changed". Sorted, so ordering never affects the digest.
 */
export interface ManifestEntry {
  objectType: string;
  objectId: string;
  contentHash?: string | null;
}

export function manifestHash(entries: readonly ManifestEntry[]): string {
  const normalised = entries
    .map((e) => `${e.objectType}:${e.objectId}:${e.contentHash ?? ''}`)
    .sort();
  return createHash('sha256').update(normalised.join('\n'), 'utf8').digest('hex');
}

/**
 * The §13.5 cache key:
 *
 *     hash(mission_revision, consumer_profile, task_fingerprint, scopes, policy_revision,
 *          token_budget)
 *
 * Every input that can change the output is in it, which is what makes serving a hit safe. A
 * correction, a retraction or a permission change moves `missionRevision` or
 * `policyRevision`, so dependent packs are invalidated without anything having to hunt them
 * down (§13.5: "Una corrección, cambio de permisos o retractación invalida los packs
 * dependientes").
 */
export interface CacheKeyInput {
  missionRevision: number;
  consumerType: string;
  consumerModel?: string | null;
  task?: string | null;
  spaceIds: readonly string[];
  policyRevision: string;
  maxTokens: number;
  format: string;
  allowedSensitivity: readonly string[];
}

export function contextCacheKey(input: CacheKeyInput): string {
  return createHash('sha256')
    .update(
      canonicalize({
        mission_revision: input.missionRevision,
        consumer: { type: input.consumerType, model: input.consumerModel ?? null },
        // The task is fingerprinted rather than included verbatim: two callers phrasing the
        // same request differently should not each pay for a compilation, and the task does
        // not change which objects are retrieved in this implementation.
        task_fingerprint: input.task
          ? createHash('sha256').update(input.task.trim().toLowerCase()).digest('hex').slice(0, 16)
          : null,
        scopes: [...input.spaceIds].sort(),
        policy_revision: input.policyRevision,
        token_budget: input.maxTokens,
        format: input.format,
        allowed_sensitivity: [...input.allowedSensitivity].sort(),
      }),
      'utf8',
    )
    .digest('hex');
}

/**
 * Which sections changed between two ContextIRs (§13.3 delta).
 *
 * Compares canonical JSON per section, so a delta reports real changes rather than
 * reserialisation noise. This is what lets a second agent pick up a mission by receiving only
 * what moved — the mechanism behind §26's handoff requirement.
 */
export function diffSections(
  previous: Record<string, unknown>,
  current: Record<string, unknown>,
): string[] {
  const names = new Set([...Object.keys(previous), ...Object.keys(current)]);
  const changed: string[] = [];
  for (const name of names) {
    if (canonicalize(previous[name]) !== canonicalize(current[name])) changed.push(name);
  }
  return changed.sort();
}
