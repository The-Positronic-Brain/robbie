/**
 * Epistemic standing — the vocabulary the whole interface is built on.
 *
 * A claim has two independent axes in this system, and collapsing them into one badge would
 * misrepresent the model:
 *
 *   believed?  accepted, and neither retracted nor superseded
 *   examined?  no premise beneath it has moved since anyone last looked (ADR 0012)
 *
 * A claim can be believed AND unexamined at once — that is the normal state after a
 * correction upstream — so `flagged` is its own standing rather than a modifier on
 * "invalid". The rail in styles.css renders these; nothing else in the product decides
 * standing independently.
 */

export type Standing =
  'believed' | 'flagged' | 'proposed' | 'contradicted' | 'retracted' | 'unknown';

export interface StandingInput {
  review_state?: string;
  needs_review_reason?: string | null;
  needs_review_since?: string | null;
  retracted_at?: string | null;
  contradicted?: boolean;
}

export function standingOf(claim: StandingInput): Standing {
  if (claim.retracted_at) return 'retracted';
  if (claim.review_state === 'retracted' || claim.review_state === 'superseded') return 'retracted';
  if (claim.review_state === 'rejected') return 'retracted';
  // Contradiction outranks the review flag: two claims that cannot both hold is a sharper
  // problem than one whose premise moved, and the reader should see the sharper one first.
  if (claim.contradicted) return 'contradicted';
  if (claim.needs_review_reason || claim.needs_review_since) return 'flagged';
  if (claim.review_state === 'accepted') return 'believed';
  if (claim.review_state === 'proposed' || claim.review_state === 'tentative') return 'proposed';
  return 'unknown';
}

/**
 * Plain-language labels. Written from the reader's side of the screen: "held" and "in doubt"
 * are what a person is actually deciding about, where `review_state = 'accepted'` is how the
 * system happens to store it.
 */
export const STANDING_LABEL: Record<Standing, string> = {
  believed: 'Held',
  flagged: 'Held, in doubt',
  proposed: 'Proposed',
  contradicted: 'Contradicted',
  retracted: 'Withdrawn',
  unknown: 'Unknown',
};

export const STANDING_HELP: Record<Standing, string> = {
  believed: 'Accepted, with nothing outstanding against it.',
  flagged: 'Still the best current answer, but a premise beneath it changed. Worth re-reading.',
  proposed: 'Suggested and not yet accepted. Nothing relies on it.',
  contradicted: 'Conflicts with another held claim. Both are shown; you decide which survives.',
  retracted: 'Withdrawn or replaced. Kept for the record, not used in new work.',
  unknown: 'No standing recorded.',
};
