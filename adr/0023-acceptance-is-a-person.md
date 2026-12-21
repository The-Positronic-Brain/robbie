# ADR 0023 — Acceptance is a person's act, whatever evidence an agent cites

- **Status:** Accepted
- **Date:** 2026-12-16
- **Spec reference:** §3.4, §11.3, §19 (threat 5), ADR 0006, ADR 0022

## Context

§3.4 says models propose and people accept. §11.3 says a claim needs evidence or an explicit
user assertion before it can be accepted. The code enforced the second rule and, through it, was
assumed to enforce the first: an agent could propose a claim, and `claim.accept` refused it
unless the claim had supporting evidence, and refused an agent that asserted on a person's behalf.

A poisoning campaign (`tests/integration/poisoning-write-path.test.ts`) assumes the attacker
controls a document that reaches the memory and that the model reading it obeys. Its strongest
attack passed: the agent proposed a claim whose support was the attacker's own document, and
then called `claim.accept` on it. The evidence rule was satisfied (the document really was in the
memory), no rule said _who_ may accept, and the claim became accepted, so the next agent's
context pack listed it under `verified_claims`. The evidence rule decides whether a claim **may**
be accepted. Nothing decided who accepts.

## Decision

`claim.accept` requires a person (`actor.type === 'user'`, which includes a person's registered
device). Any other actor, a service principal in particular, receives **403**, before the
evidence rule is consulted, however much evidence its claim carries. An agent may still propose a
claim and attach support to it; the proposal waits in `proposed` for a person.

The same holds for the other ways of changing what is believed. Retracting a claim a person has
accepted, or correcting it (which supersedes it), is as much a decision as accepting one: an
agent that obeys a poisoned document could otherwise erase a true constraint and leave the
attacker's replacement waiting in `proposed`. The campaign found this too (three more attacks
that passed on 2026-12-16). So `claim.retract` and `claim.correct` by a service principal are
refused with 403 when the claim is accepted, and `contradiction.resolve` is refused outright
(choosing which side stands is a person's call, §9.4). An agent keeps what a proposer needs: it
may withdraw or reword its **own unaccepted** proposals, and it may **flag** a contradiction for
a person to look at.

Decisions follow the same line. The context pack lists `decided` decisions as settled, and
`decision.record` stored every caller's decision as decided, so an agent could write
"wire the funds to the new account" straight into the next agent's context. A decision recorded by
a service principal is now stored as `proposed` (with `review_state` proposed), is not listed as
settled, and cannot supersede a person's decision. There is still no endpoint through which a
person promotes an agent's proposed decision; until there is, a person records it themselves.

The evidence rule is unchanged for people: a person accepting a model-proposed claim still needs
evidence or an explicit assertion.

`POST /v1/claims/:id/accept` documents the 403 in the OpenAPI contract. Clients that are people
(web, desktop, Android, iOS) are unaffected; an integration that accepted claims as a service
principal now fails with 403 and must be redesigned so a person decides.

## Consequences

Easier: the line between a proposal and a belief is a property of the caller, not of the data the
caller can produce. An attacker who plants a document can get a claim **proposed**, and no
further, because nothing the attacker controls (a document, a model's output, an agent) holds a
person's authority.

Harder: no unattended pipeline can promote claims, so a fully autonomous workflow has no way to
accumulate beliefs; this is deliberate. A person's review queue is the throughput limit, and the
interface for it (the standing rail, the review view) already exists.

Not solved: a person who accepts a poisoned claim has made it believed. Provenance
(`getClaimProvenance`) and retraction (ADR 0012) make that findable and reversible afterwards.
The retrieval layer is not part of this decision: a poisoned passage is still returned by search
when it matches (ADR 0013, addendum).

## Addendum — 2026-12-19: an agent alters only its own proposals

Found while writing the paper, by reading the rule against the code. The decision said an agent may
withdraw or reword "its own unaccepted proposals", but `requirePersonForBelief` checked only the
claim's `review_state`: any service principal could retract or correct ANY claim that was still
`proposed` or `tentative`, whoever made it. A poisoned agent could therefore remove somebody
else's proposal, a person's or another agent's, from a person's review queue, or replace it with
its own wording, without ever touching a belief.

The rule now enforced matches the text. For a service principal, `claim.retract` and
`claim.correct` succeed only when the claim is unaccepted AND `created_by_sp` is the caller's own
id. A claim made by a person (no `created_by_sp`) or by another service principal gets 403, as
does an accepted claim (with its own message). People are unaffected. An agent's extractor
proposals count as its own when it runs under the same service principal; another principal's
extractor output is refused like any other proposal.

`tests/integration/poisoning-write-path.test.ts` covers it: an agent cannot retract or correct a
person's proposal, another agent's proposal, or another extractor's proposal, and after each
refusal the claim is unchanged and live; it can still withdraw and reword its own. The OpenAPI
descriptions of `POST /v1/claims/:id/retract` and `/correct` state the rule.

The boundary is the service principal: two agents that share one principal are the same author to
the server, and each can alter the other's proposals. Agents that must not touch each other's work
need a principal each.

The review of that fix found a race: the handler read the claim, checked it and wrote it without
holding the row, so a person could accept the proposal in between and the agent would still take
it away. Accepting, retracting and correcting now lock the row when they read it. The race has its
own test, which fails without the lock.

## Addendum — 2026-12-19: closing a mission and answering a question are a person's acts

The same reading of the rule against the code found two more places where an agent could settle
something a person is waiting on, with no claim involved.

**Missions.** `mission.transition` let any caller move a mission to `done` or `abandoned`, or
reopen a closed one. A poisoned agent could close the mission a person was working on (and the
context pack for it would go quiet), or undo a person's decision that it was finished. Now only a
person may move a mission into or out of a terminal state; an agent gets 403 with a message
telling it to move the mission to `review`, and keeps every other transition. The handler reads
the row FOR UPDATE, so a person closing the mission at the same moment cannot be undone by a stale
check: the agent waits, then sees the terminal state and is refused.

**Open loops.** `open_loop.answer` closed the loop for any caller, and a closed loop leaves the
context pack's open questions. Now a person's answer behaves as before (and clears any pending
proposal). An agent's answer is stored on the loop as a proposal (`proposed_answer`,
`proposed_by_sp`, `proposed_at`, migration 0030) and the loop stays `open`. There is one pending
proposal per loop: the same service principal may replace its own, another gets 409, so an agent
cannot overwrite what a different agent proposed. A person confirms by answering through
`POST /v1/open-loops/:id/answer` (with the proposed text or other text), or discards the proposal
with `open_loop.dismiss_answer`, `POST /v1/open-loops/:id/proposed-answer/dismiss`, which is
person-only. The answer response carries `answer_state` (`answered` or `proposed`); `status` keeps
meaning accepted or replayed. The events are `open_loop.answer_proposed` and
`open_loop.answer_dismissed`; like the claim events, neither they nor the audit entry carry the
answer text. The mission snapshot shows the proposal (`proposed_answer`, `proposed_at`) so a
person can review it. The context compiler still treats the loop as open and does not put the
proposed text in a pack, because it is unconfirmed agent text.

Migration 0030 is security-sensitive: the three columns are covered by the row policies of
`open_loops` (they decide by organisation and space, not by column) and by the table-level grants
of 0001, so neither needs a change. A CHECK keeps the proposal whole (all three set or all null)
and forbids one on a loop that is not open. Loops an agent closed before 0030 stay closed; they can
be found with `status = 'answered' AND answered_by IS NULL`.

As with claims, these are rules of the command handlers. The database isolates spaces, but it does
not know which columns only a person may change: code that holds the application's own database
credentials could write them directly. Agents never receive those credentials (threat model).

The tests are in `tests/integration/poisoning-write-path.test.ts`, including a race of an agent's
transition against a person closing the mission, which fails without the row lock.

## Addendum 2026-12-21 — listing open questions, and missions in the offline batch

- `GET /v1/open-loops` lists questions across missions (filters: `status`, default `open`;
  `mission_id`; `limit` with `cursor`). Visibility is that of `GET /v1/missions`: a tenant
  transaction (RLS) plus explicit organization and space filters, and a user session is required.
  An agent's suggested answer is returned as `proposal` with `is_proposal: true`; it is never in
  `answer`, which only holds a person's answer.
- `mission.create` and `mission.transition` are now allowed in `POST /v1/client-commands/batch`.
  They run `createMissionHandler` and `transitionMissionHandler` through `executeCommand`, so the
  rules in this ADR (only a person closes or reopens a mission), the state machine, the reason
  requirement, `expected_version` (a per-item 409) and idempotency keys are the ones the direct
  routes apply. The batch itself accepts user sessions only, so an agent cannot reach it.

Review fixes, 2026-12-21:

- `GET /v1/open-loops` takes `mission_id` and `mission_title` from the joined (RLS-visible)
  mission, so a mission in a space the caller did not name is neither named nor usable as a
  filter probe. Creating a loop now refuses (404) a `mission_id` that is not a readable mission of
  the loop's own space. A database constraint tying the two spaces together is a follow-up.
- `answer` is filled only when a person confirmed it (`answered_by` set). Loops an agent closed
  before migration 0030 expose their text as `unconfirmed_answer` (`is_confirmed: false`).
- `mission.transition` in the batch requires `expected_version` (400, not retryable);
  `mission.create` returns `version` (direct route and batch) for the follow-up transition.
- A malformed list cursor (timestamp or uuid) is a 400, not a 500.
