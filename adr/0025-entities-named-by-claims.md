# ADR 0025 — Entities named by claims

- **Status:** Accepted
- **Date:** 2026-12-17
- **Spec reference:** §9.4 (entities and relations), §11.3, §8.4, ADR 0022, migration 0026

## Context

The belief graph (`GET /v1/graph`) drew claims, the evidence under them and their missions. On
real use every note came out as its own island: a voice note about a project and a typed note
about the same project shared no point, because nothing recorded that they were about the same
thing. `entities` had existed since migration 0008, with nothing writing to it.

## Decision

**Extraction proposes, for each claim, the people, organisations, projects and places it names.**
`extract-v5` adds an `entities` list to every claim (`{name, kind}`, kind one of `person`,
`organization`, `project`, `place`), and the prompt says an entity is a proper name: no pronouns,
no note-taker, no dates or amounts, no "the team".

**A name the segment does not contain is not kept.** The same rule as for quotations (ADR 0022):
the Brain Server keeps an entity only if its name occurs in the cited segment as whole words,
ignoring case and accents (`entityIsGrounded`). Injected text can make the model name someone;
it cannot make the server record a person the note never mentioned. Unknown kinds are dropped;
the dropped count is recorded in the job attempt (`entitiesUngrounded`).

**Two mentions are one entity when their keys match, and only then.** The key ignores case,
accents, spacing and edge punctuation (`entityKey`). Spelling variants ("Robby", "Robbie") stay
two entities until a person merges them: deciding that two names are one person is an inference
that has to be visible and reversible, so the system does not make it silently. Matching is per
space; the kind of the first mention is kept.

**Entities link to claims, not to evidence.** `claim_entities` (migration 0026) joins a claim to
each entity it names. The graph shows an entity only through a claim it returns, so withdrawing
the only claim that named someone takes them off the graph, and an entity has no existence on
screen apart from something the person accepted.

**Clients ask for entities.** `GET /v1/graph?entities=true` adds `entity` nodes and `mentions`
edges; without it the response is unchanged. The web app's graph view, shipped before this,
keys its styles by node kind and would fail on a kind it does not know.

## Security

Migration 0026 is security-sensitive:

- `claim_entities` has ENABLE + FORCE row level security and the same read/insert/update
  policies as the other cognitive tables (0010); `tests/rls/cognition-isolation.test.ts` checks
  the flag and cross-tenant reads.
- RLS cannot stop a link across spaces when both ids are visible to the writer. A trigger
  (`claim_entities_integrity`, the 0022 pattern) refuses a link unless the claim, the entity and
  the link share one organisation and space.
- `name_key` is unique per space, never across spaces, so an insert that collides says nothing
  about another tenant.
- Entities are names of people. They do not enter context packs or retrieval; if they ever do,
  each must carry the sensitivity of the most restricted claim that names it, as claims do of
  their sources.

## Measurement

See `evals/README.md` (extraction, `extract-v5` row). Entity quality is not scored against a
reference: LoCoMo has no entity annotations. What is reported is how many entities each claim
carries and how many survive the grounding check.

## Not done

- Merging and renaming entities (web): the reversible correction the key rule above relies on.
- Relations between entities (`relations`, 0008) stay unused.
- Entities for claims a person writes by hand: user routes do not accept `entities` yet.
