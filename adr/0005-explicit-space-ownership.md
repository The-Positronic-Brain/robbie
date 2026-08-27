# ADR 0005 — Every object belongs to exactly one space, and scope is always explicit

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §3.5, §3.6, §7.2, §7.3

## Context

One person's memory spans a personal life, an employer, clients, and a household. These must
not blend. The tempting model — tag an object with several spaces, or let a query default to
"everything I can see" — fails in a specific way: knowledge leaks _upward_ into shared
contexts by default, and the person only discovers it after the fact.

## Decision

**Exactly one `space_id` per object.** No multi-space rows. Sharing is an explicit act:
`memory.publish` creates a _new_ object in the destination space, keeping a provenance
reference without granting access to the origin (§7.3).

**No implicit cross-space search.** `space_ids` is required, with `minItems: 1`. A request
without it is refused with a 400, never quietly narrowed. The rule is enforced in the schema,
again in the handler, and again by RLS.

## Consequences

Easier: reasoning about exposure. "Which spaces did this context pack read from" has an exact
answer, and a context pack cannot contain a space the caller did not name.

Harder: sharing takes an explicit step, and the same fact may exist as several objects in
several spaces. §7.3's published-view mechanism exists so those copies can stay in sync where
that is genuinely wanted.

## Alternatives considered

**Multi-space membership.** Rejected: it makes permission evaluation a set-intersection
problem on every row, and makes deletion ambiguous — removing an object from one space while
it lives in another is a question with no good default.

**Default scope = all readable spaces.** Rejected explicitly by §3.6. Convenient, and exactly
how private context ends up in a shared mission.
