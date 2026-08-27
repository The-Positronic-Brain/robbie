# ADR 0006 — Models propose; they never write

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §3.4, §11.3, §16, §19.3

## Context

A memory system that lets a model write directly into it is a memory system that can be
talked into anything. The threat is not hypothetical: §19.1 lists prompt injection in
documents and memory poisoning, and a captured document is untrusted input by definition —
someone else wrote it.

## Decision

Model output is **untrusted data**. Every model result is a proposal that:

- is validated against a schema before it is stored;
- carries provenance — model id, prompt version, job id, source segments and offsets;
- cannot change permissions, approve an action, alter the audit trail, or widen its own scope;
- becomes accepted state only through an explicit policy or a human review.

A claim is not accepted without evidence or an explicit "user assertion" marker (§11.3).
Actions follow the §16 pipeline — propose, classify risk, evaluate policy, approve, issue a
scoped grant, execute, verify, receipt.

There is no generic `brain_execute` MCP tool (§14.1).

## Consequences

Easier: a poisoned document can produce a bad _proposal_, but not a bad _fact_. Provenance
means a later discovery of poisoning is a query — find everything derived from that source —
rather than an archaeology project.

Harder: a review path is needed everywhere, and auto-accept policies must be written
deliberately per class of proposal rather than assumed.

## Alternatives considered

**Trust the model for low-risk writes.** Rejected: the risk of a write is not a property of
the write, it is a property of what later reads it. A "low-risk" note becomes a premise in a
context pack that drives a level-2 action.

**Human review of everything.** Rejected as unusable — it makes the system a queue, not a
brain. Hence explicit auto-accept policies, which are auditable and revocable.
