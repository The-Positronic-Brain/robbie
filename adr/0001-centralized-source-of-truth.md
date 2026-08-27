# ADR 0001 — A centralized, owner-controlled source of truth

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §1, §31

## Context

An earlier design was local-first: a journal replicated across devices, SQLite and CRDTs as a
cognitive replica, PostgreSQL as a projection, and multi-master conflict resolution. That
design promised offline autonomy on every device.

It also made the hardest part of the system — distributed consistency — a prerequisite for
the interesting part. Missions, beliefs, contradiction handling and agent handoff all depend
on there being an answer to "what is currently true", and multi-master replication turns that
question into an ongoing negotiation.

## Decision

One authoritative writer per installation. The **Brain Server** owns the journal and the
current state; PostgreSQL is the transactional system of record, not a projection.

Mobile, desktop and web are interfaces and integration nodes. They capture, query, review and
approve, and they keep a small cache and an offline outbox — but they hold no independent
truth and no full replica.

The property preserved is not locality but **ownership**: the server runs on hardware the
owner controls (§21.1–§21.3) and everything in it is exportable.

## Consequences

Easier: consistency, permissions, deletion, audit, and reasoning about what an agent saw.
There is one place to ask what is true and one place to enforce who may know it.

Harder: availability. When the server is down, clients capture into an outbox and read a
recent cache; they cannot reason over the full memory (§17.3). Centralization also
concentrates blast radius, which §19.4 answers with 3-2-1 backups, restore tests, offline
recovery keys and portable export.

Given up: genuine offline autonomy on every device, and peer-to-peer sync between devices.

## Alternatives considered

**Local-first with CRDTs.** Rejected for the MVP: it spends the project's hardest engineering
on conflict resolution rather than on continuity, and CRDT merge semantics are a poor fit for
claims that contradict each other — the merge is a _judgement_, not a data-structure
operation.

**Stateless cloud service.** Rejected: it contradicts the owner-controlled premise and would
make the model provider, not the person, the locus of continuity.
