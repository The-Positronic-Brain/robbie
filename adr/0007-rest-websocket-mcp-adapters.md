# ADR 0007 — REST for commands and queries, WebSocket for changes, MCP as an adapter

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §14, §17.2, §20

## Context

Consumers are heterogeneous and will keep changing: a phone, a desktop app, a browser, a CLI,
and coding agents that speak MCP today and something else in three years. The one thing that
must not change with them is the domain.

## Decision

**REST + JSON as the primary contract.** Commands are POSTs carrying an idempotency key;
queries are GETs or POSTs with explicit scope; errors are RFC 9457 Problem Details; ids are
UUIDv7; pagination is cursor-based. OpenAPI 3.1 is generated from the same TypeBox schemas
that validate requests, and CI fails on drift.

**WebSocket for the change stream**, with `GET /v1/changes?cursor=` as the authoritative
catch-up path. The socket is an accelerator; a client that misses frames replays from its
cursor and loses nothing.

**MCP is an adapter over that core**, not a parallel implementation. Its tools map onto the
same commands and queries and inherit the same policies.

## Consequences

Easier: every consumer shares one contract and one SDK. When MCP changes — and §14.1 already
tracks a 2026 revision — the adapter changes and the kernel does not.

Harder: an extra layer between an agent and the domain, and MCP semantics must be mapped
rather than exposed directly.

## Alternatives considered

**MCP as the primary interface.** Rejected: it would bind the domain to a protocol that is
younger than the system's intended lifetime, and mobile and desktop clients would be
second-class.

**GraphQL.** Rejected: the hard problem here is scoped authorization, and GraphQL's flexible
selection sets make "which spaces did this query touch" harder to answer, not easier.

**gRPC.** Rejected for the MVP: worse browser story, and no need for its performance yet.
