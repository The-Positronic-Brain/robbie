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
