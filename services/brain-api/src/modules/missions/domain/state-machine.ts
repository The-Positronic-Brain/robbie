/**
 * Mission lifecycle (spec §9.5, F02).
 *
 * An explicit state machine rather than a free `state` column, because the transitions carry
 * meaning: `blocked` should be reachable from `active` but not from `draft`, and a `done`
 * mission that silently returns to `active` erases the fact that it was ever finished.
 *
 * Reopening is permitted — work genuinely does come back — but it is a transition with a
 * reason attached, so the timeline shows it happened.
 */

export type MissionState = 'draft' | 'active' | 'blocked' | 'review' | 'done' | 'abandoned';

const TRANSITIONS: Record<MissionState, readonly MissionState[]> = {
  draft: ['active', 'abandoned'],
  active: ['blocked', 'review', 'done', 'abandoned'],
  blocked: ['active', 'abandoned', 'review'],
  review: ['active', 'done', 'blocked', 'abandoned'],
  // Terminal states are reachable again, deliberately: a mission that turned out not to be
  // finished is a normal event, and forcing a duplicate mission would break continuity.
  done: ['active'],
  abandoned: ['active'],
};

/** States that require a reason, because "why" is not recoverable from the state alone. */
const REQUIRES_REASON: ReadonlySet<MissionState> = new Set(['blocked', 'abandoned', 'done']);

export type TransitionCheck =
  { allowed: true; requiresReason: boolean } | { allowed: false; reason: string };

export function canTransition(from: MissionState, to: MissionState): TransitionCheck {
  if (from === to) {
    return { allowed: false, reason: `Mission is already in state '${to}'.` };
  }
  if (!TRANSITIONS[from].includes(to)) {
    return {
      allowed: false,
      reason:
        `Cannot move a mission from '${from}' to '${to}'. ` +
        `Allowed from '${from}': ${TRANSITIONS[from].join(', ')}.`,
    };
  }
  return { allowed: true, requiresReason: REQUIRES_REASON.has(to) };
}

export const isTerminal = (state: MissionState): boolean =>
  state === 'done' || state === 'abandoned';
