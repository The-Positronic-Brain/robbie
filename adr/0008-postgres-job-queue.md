# ADR 0008 — PostgreSQL is the job queue

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §15.4, §3.13, §3.14

## Context

Capture triggers parsing, segmentation, embeddings and enrichment. Those are slow, retryable,
and must not run inside the request that accepted the capture (§25 budgets text capture at
p95 < 300 ms).

The usual answer is a dedicated broker. The usual cost is that the broker and the database
can disagree: a job enqueued for a transaction that later rolled back, or a committed row
whose job was never enqueued.

## Decision

`outbox_jobs` is a PostgreSQL table. Jobs are enqueued **in the same transaction** as the
state they describe — the transactional outbox pattern — so the two can never disagree.

Workers claim jobs with `FOR UPDATE SKIP LOCKED` and hold a time-bounded lease with
`lease_until`, a heartbeat, an attempt count, exponential backoff with jitter, and a
dead-letter state. A worker that dies has its lease expire; the job returns to the pool rather
than being stranded.

PostgreSQL's documentation notes that `SKIP LOCKED` gives an inconsistent view for general
queries and is appropriate for queue tables. This is a queue table.

## Consequences

Easier: exactly-once enqueueing, one backup covering both state and queue, one thing to
operate. A personal installation (§21.1) does not need a broker on the machine.

Harder: polling latency (500 ms by default) instead of push, and queue throughput bounded by
the database. Neither matters at §25's targets — up to 100 concurrent jobs.

Migration path: keep the table as the authority and expose a lease API, which is exactly what
remote compute workers already use (§15.3). NATS or Temporal only if a measured need appears
(§3.14).

## Alternatives considered

**Redis / BullMQ.** Rejected: another stateful service to back up, and the atomic-enqueue
property is lost.

**NATS JetStream or Temporal.** Rejected as premature (§3.13, §3.14). Temporal becomes
compelling when long-running action workflows with compensation arrive (§16.2) — that is a
decision for Fase 6, with evidence.
