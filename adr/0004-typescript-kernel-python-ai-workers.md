# ADR 0004 — TypeScript kernel, Python AI workers

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §6.1, §6.2, §30 decision 1

## Context

Two very different jobs. The kernel needs strict contracts, HTTP and WebSocket, transactional
SQL with RLS, a shared SDK, and predictable latency. The AI work needs Whisper, OCR,
sentence-transformers, and whatever the ecosystem produces next — which is Python.

## Decision

**Kernel in TypeScript** on Node Active LTS: Fastify, TypeBox, explicit SQL via `pg`, OpenAPI
3.1 generated from the same schemas that validate requests.

**Compute workers in Python**: Pydantic models, a typed job protocol over HTTP, no database
access.

The boundary between them is the §15.3 job protocol, not a shared library.

## Consequences

Easier: the kernel shares types with the web, desktop and mobile clients from one contracts
package. AI work adopts new models without touching the kernel. The language boundary
reinforces the trust boundary — it is awkward to accidentally give a Python worker a database
connection when nothing in its dependency tree has one.

Harder: two toolchains, two CI paths, and the job protocol must be versioned like a public
API because it effectively is one.

## Alternatives considered

**Python throughout.** Rejected: the client SDK story is much weaker, and the kernel's value
is in typed contracts.

**TypeScript throughout.** Rejected: the audio and vision ecosystem is Python, and
reimplementing it is not this project's contribution.

**Rust kernel.** Genuinely attractive for a system with these correctness properties, and
rejected only on velocity: the MVP estimate in §27 is 6–9 months for one person, and the
kernel is mostly I/O and SQL rather than computation.

## Note on ORM choice

No Prisma (§6.1). RLS context, `pgvector`, recursive CTEs, `FOR UPDATE SKIP LOCKED` and
hybrid ranking all need explicit SQL and precise transaction control.
