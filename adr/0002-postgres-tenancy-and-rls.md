# ADR 0002 — PostgreSQL tenancy enforced by Row-Level Security

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §3.5, §3.6, §8

## Context

The system holds a person's private memory, their employer's, and their clients' — in one
database. §8.4 sets the bar: user A must never retrieve ids, titles, embeddings or snippets
belonging to B, and errors and metrics must not reveal that B's objects exist.

Handler-level authorization alone cannot meet that bar. The failure mode that leaks tenants
in practice is not a missing permission check; it is a query that forgot a `WHERE`, in a code
path nobody was thinking about — an admin script, a metrics job, a new endpoint.

## Decision

Every cognitive row carries a non-nullable `organization_id` and `space_id`, and every such
table has `ENABLE` plus `FORCE ROW LEVEL SECURITY`.

Request context arrives as `SET LOCAL app.user_id / app.organization_id / app.space_ids`
inside the transaction, so it cannot outlive the request or contaminate a pooled connection.
Policies are built from `app_can_access_space(space_id, permission)`, which requires the space
to be **both** in the explicitly requested scope and permitted to the user.

Three database roles: `robbie_migrator` owns the schema; `robbie_app` is a non-owner with
`NOBYPASSRLS` and no DDL; `robbie_worker` is the same plus one policy allowing it to lease
from the installation-wide queue.

`FORCE` matters specifically: without it a table owner bypasses its own policies, so an
application that connected as the owner would silently see everything.

## Consequences

Easier: isolation holds even where a handler is wrong. Unscoped context returns zero rows
rather than everything, so the failure mode is a visible bug rather than a silent breach.

Harder: policies must be read as part of any query review, and a few operations legitimately
precede tenant context — authenticating a token, listing a user's organizations. Those go
through narrow `SECURITY DEFINER` resolvers (migration 0006) rather than relaxed policies.

Cost: a policy evaluation per row. Not measured as a problem at MVP scale (§25: 1–20 users);
§3.14 requires a real metric before optimizing.

## Alternatives considered

**Database per tenant.** Strong isolation, but cross-space publishing (§7.3), installation-wide
queues and shared search become cross-database problems, and a personal installation would
provision databases per organization.

**Handler-level filtering only.** Rejected: one forgotten predicate is a breach, and there is
no second line of defence.

**Schema per tenant.** Rejected: migrations multiply by tenant count and `search_path` becomes
security-critical, which is a subtler footgun than a policy.
