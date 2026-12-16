# ADR 0003 — A journal alongside current state, not pure event sourcing

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §3.2, §3.3, §10.1, §10.2

## Context

The system must answer "how did we get here" — provenance, correction, retraction, audit
(§1). Event sourcing answers that natively. It also requires every read to go through a
projection, makes schema evolution a replay problem, and puts an eventually-consistent step
between a write and the read that follows it.

## Decision

Every write is a command; every relevant mutation emits an event; and current-state tables are
updated **in the same transaction** (§10.1). The journal is authoritative history, not the
only source of state.

One `executeCommand` implements the §10.2 sequence — idempotency check, version load,
authorization, command row, events, state update, outbox jobs, audit entry, commit — so a
handler cannot skip a step. Publication happens after commit, so no subscriber can observe a
change that a rollback erased.

## Consequences

Easier: reads are direct queries. A capture is visible to the next request, with no projection
lag. Schema changes are migrations, not replays.

Harder: state and events can drift if a handler updates a table without emitting an event.
Routing every write through one command bus is what keeps that from happening.

Given up: rebuilding arbitrary historical state by replay. The journal records what happened
and audit records who did it; reconstructing the full world at an arbitrary past instant is
not supported, and no requirement in §26 asks for it.

## Alternatives considered

**Pure event sourcing.** Rejected per §10.1 — the cost lands on every read for a benefit only
a few features need.

**CRUD with an audit trigger.** Rejected: triggers capture rows changed, not intent. "The maintainer
retracted this premise because the client changed scope" is not recoverable from a row diff.
