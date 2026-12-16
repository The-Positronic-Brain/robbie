# ADR 0012 — A retraction flags dependents; it does not retract them

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §1, §3.4, §9.4, §27 Fase 2

## Context

When a claim is withdrawn, something must happen to the claims derived from it. A system that
does nothing keeps reasoning from a premise it no longer holds. A system that does too much
destroys knowledge that was never in question.

The Fase 2 gate in §27 states the requirement precisely:

> "Una premisa corregida aparece como retractada, conserva historial y **marca** las claims
> dependientes."

Marks — not retracts. This ADR records why that word is the right one, because the
alternative is the more obvious implementation.

## Decision

Retracting or correcting a claim:

1. marks the claim itself `retracted` or `superseded`, keeping the row and its statement;
2. walks `claim_dependencies` breadth-first to a bounded depth;
3. sets `needs_review_reason` and `needs_review_since` on every dependent found;
4. **changes no dependent's `review_state`**, and retracts nothing else;
5. returns the flagged set with each claim's depth, so the caller sees the blast radius.

A flagged claim is still believed. It appears in mission snapshots and will appear in context
packs; it is simply also listed as needing review. `isCurrentlyBelieved` in `@robbie/domain`
deliberately ignores the flag.

The traversal is bounded (default depth 5) and reports `truncated`, so "nothing further" is
distinguishable from "we stopped looking" (§12.3 limits recursive traversal generally).

## Consequences

Easier: one correction cannot empty a knowledge base. A claim that is also true for
independent reasons survives the retraction of one path to it. The review queue gives a person
a concrete, ordered list of what to re-examine, with depth as a natural priority.

Harder: doubt accumulates if nobody works the queue. A claim can sit flagged indefinitely and
still be used — believed, but stale. §24's dashboards should track flagged-claim age, and a
future attention engine (§2.1 Attention) is the right place to surface it.

Also accepted: the cascade is transitive, so retracting a heavily-used premise can flag a lot
at once. That is honest — it is the real blast radius, and reporting it is better than hiding
it. `GET /v1/claims/{id}/provenance` shows the same dependent set _before_ a retraction, so
the consequence is previewable.

## Alternatives considered

**Auto-retract the transitive closure.** The obvious implementation, and wrong in two ways.
First, derivation is not implication: a claim may be independently true, and destroying it
because one supporting path was withdrawn loses real knowledge. Second, it makes a single
correction to a widely-used premise silently rewrite large parts of the belief store — the
kind of automated authority §3.4 keeps out of the system. It also cannot be undone
meaningfully, since "un-retract everything that was auto-retracted" needs the very provenance
the cascade would have to invent.

**Do nothing to dependents.** Cheap and dishonest. The system would keep asserting things it
reached through a premise it has abandoned, and §28's slice — where a corrected premise must
change what the next context contains — could not be satisfied.

**Recompute belief on read, from the dependency graph.** Elegant: no stored flag, just derive
believability at query time. Rejected for now on cost and semantics — every retrieval would
walk the graph, and it still needs a rule for what a broken derivation implies, which is the
same judgement call. The stored flag is a materialization of that decision, and can be
replaced later without a schema change to claims.

**Ask a model to judge whether each dependent still holds.** Rejected outright: §3.4 does not
let a model decide what the system believes. A model may _propose_ that a flagged claim still
holds; a person accepts it.

## Addendum — 2026-12-16: flagged claims are rendered as contested

The December review found that a flagged claim sat under "What is believed" beside settled
ones, so an agent reading the Markdown pack gave it the same confidence — indefinitely, since
nothing expires a flag. The decision above stands (a flagged claim is still believed, and the
JSON `verified_claims` still carries it with `needs_review_reason`), but the Markdown projection
now files flagged claims under their own heading, "Contested — a premise changed", after the
settled ones and with an instruction to re-verify before acting. Still open: a review deadline
for consequential claims, and continuing a cascade truncated at depth 5 in a background job.

## Addendum — 2026-12-16 (b): what the retraction benchmark changed

`evals/retraction/` replays 40 scenarios (chains of 2–12, fan-out, diamonds, independent
support, a control, 30 seeded random DAGs) through the real handlers and context compiler, and
scores what an agent is told against justification-based ground truth. Two defects surfaced
and are fixed:

1. **The depth-5 bound let stale claims through.** Claims six or more steps downstream of a
   retracted premise were presented as settled (7.0% of withdrawn claims, all in chains of 6+).
   The bound guarded a recursion that does not exist — the traversal is over an in-memory graph
   with a visited set — so the cap is now 1000, kept only as a backstop that still reports
   `truncated`.
2. **A claim with evidence of its own was flagged anyway.** It has an alternative
   justification, so a withdrawn premise does not make it doubtful; flagging it asked a person
   to confirm what the evidence already confirmed, 20.3% of all independently supported claims.
   Such claims are now neither flagged nor walked through.

Result on the suite, same run for all three policies:

| policy                                 | stale emission | false withdrawal | over-flag |
| -------------------------------------- | -------------: | ---------------: | --------: |
| flat (remove only the retracted claim) |          74.5% |             0.0% |      0.0% |
| closure (remove everything downstream) |           0.0% |            20.3% |      0.0% |
| robbie (flag, keep, show as contested) |           0.0% |             0.0% |      0.0% |

**Limits, stated plainly.** The ground truth and the mechanism share a model of justification,
so this shows the implementation is faithful to its semantics and quantifies two baselines; it
does not show the semantics are right. It also assumes the dependency edges and the support
rows are correct, which is the open problem in the literature when a model proposes them.
Review burden is 117 contested claims across the suite — every one genuinely downstream of the
withdrawn premise.
