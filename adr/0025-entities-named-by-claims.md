# ADR 0025 — Entities named by claims

- **Status:** Accepted
- **Date:** 2026-12-17
- **Spec reference:** §9.4 (entities and relations), §11.3, §8.4, ADR 0022, migrations 0026, 0029

## Context

The belief graph (`GET /v1/graph`) drew claims, the evidence under them and their missions. On
real use every note came out as its own island: a voice note about a project and a typed note
about the same project shared no point, because nothing recorded that they were about the same
thing. `entities` had existed since migration 0008, with nothing writing to it.

## Decision

**Entities come from a second, small call; the claims prompt is unchanged.** After the claims
are extracted with `extract-v4`, the worker sends only their statements to a second prompt
(`entities-v1`), which lists the proper names in them, each once, as `{name, kind}` with kind one
of `person`, `organization`, `project`, `place`: no pronouns, dates, amounts or common nouns. The
job reports `extract-v4+entities-v1`. If the entity call fails, the claims go through without
entities: the claims are the point, the entities only connect them.

Two single-call designs were measured first on the held-out split (40 sessions, Qwen3-14B Q6_K,
temperature 0) and rejected:

- the entity list on every claim broke the model's JSON in 3 of the first 19 sessions (v4: none),
  losing every claim in them;
- one list for the whole reply (`extract-v5`, never shipped) still failed in 4 of 40 sessions,
  and kept 277 claims against v4's 348: 31 lost in the failed sessions, and 317 → 277 (−13%) in
  the other 36. Recall by citation fell from 65.7% to 58.3%. Asking for the names changed which
  claims the model wrote down.

The entities themselves were good in that run: 94.6% of claims were linked to at least one, and
8% of listed names were linked to none. Separating the calls keeps that and costs no claim: the
claims prompt is byte for byte the one measured in `evals/README.md`.

**A link needs the statement and the source to agree.** An entity is linked to a claim only when
the claim's statement names it AND the cited segment contains it — in its text, or in its
speaker label, since a diarized "I" is written with the speaker's name (extract-v4) — as whole
words, ignoring case and accents (`entityIsGrounded`). The same rule as for quotations (ADR
0022): injected text can make the model list someone; it cannot make the server record a person
the note never mentioned, nor attach one to a claim that does not name them. Unknown kinds are
dropped; listed entities that end up linked to nothing are counted in the job attempt
(`entitiesUnlinked`).

**Two mentions are one entity when their keys match, and only then.** The key ignores case,
accents, spacing and edge punctuation (`entityKey`). Spelling variants ("Robby", "Robbie") stay
two entities until a person merges them or adds one as another name of the other: deciding that
two names are one person is an inference that has to be visible and reversible, so the system
does not make it silently. Matching is per
space; the kind of the first mention is kept.

**A person can say two names are one thing: `merged_into` (migration 0029).** An entity with
`merged_into` NULL is a root; any other row is another name for the entity it points to. A
merge sets the pointer on a root so that it points at another root, and nothing else: the
`claim_entities` rows are never rewritten. That is what makes it reversible. A split clears the
pointer and every claim is exactly where it was, and a chain (A → B, later B → C) unwinds one
link at a time, so undoing B → C brings A back along with B. Readers resolve each row to its
root with a recursive query: the graph shows the root (id, name, kind) with at most one
`mentions` line per claim and root, and `GET /v1/entities` lists roots only, each with its other
names and the number of distinct live claims across the group (the same belief set the graph
draws). `linkEntities` is unchanged: a new claim still links to the row whose key its text
matched, merged or not, so a merge needs no migration of links and a split loses nothing.

Four commands change entities, all for people only (a worker is refused), all needing write
access to the space, and all through the same command, idempotency and audit path as retracting
a claim: `POST /v1/entities/{id}/merge`, `/split`, `/names` and `/rename`.

- **Another name** (`/names`) is cleaned and keyed like any mention. A key nobody uses becomes a
  new row of the root's kind pointing at it; a key that already resolves to this root is a
  successful no-op; a key that resolves to a different root is a `409` that carries that
  root's `entity_id` and `entity_name`, so a client can offer the merge instead of just failing.
- **Rename** (`/rename`) sets `canonical_name` and leaves the row's key alone, so claims that
  used the old name keep landing on it. The new name's key is registered exactly as above (and
  may 409). Renaming back to an earlier name works because that key already resolves here.
  `UNIQUE (space_id, entity_type, canonical_name)` from 0008 is dropped for this: a renamed root
  and the row registering its new name carry the same display name on purpose, and the key index
  from 0026 is what keeps one entity per name.
- **A split that would strand the current name is refused** (`409`, "rename the entity first").
  A rename registers the new name on a row under the entity; splitting that row, or an ancestor
  holding it, would leave the entity displaying (and grounding on) a name whose key belongs to
  another root. The rule: for any ancestor of the row being split, if the row owning the key of
  the ancestor's display name is in the subtree being detached, refuse. Rename back, then split.

**Names a person declared to be one thing ground each other.** The grounding rule above gains
one case. The statement must still contain the listed name. The source may contain that name
or, when the listed name's key already exists in the space, any name in its group (the root and
every name that resolves to it, by display name and by key). A person asserted that these are the
same thing, so a claim that says "Robby" is grounded by a transcript that says "Robbie" once
"Robby" is another name of "Robbie". A name with no existing group behaves exactly as before,
and a group is only ever read from the claim's own space. This applies to fresh extraction and
to the backfill alike (`entitiesForClaim` in `@robbie-brain/domain`). The group names are not
part of the extraction command key, which hashes only the entities actually kept; a retry finds
the claim it already proposed (the duplicate check runs first), so changing a group between
attempts cannot propose it twice.

**Entities link to claims, not to evidence.** `claim_entities` (migration 0026) joins a claim to
each entity it names. The graph shows an entity only through a claim it returns, so withdrawing
the only claim that named someone takes them off the graph, and an entity has no existence on
screen apart from something the person accepted.

**Clients ask for entities.** `GET /v1/graph?entities=true` adds `entity` nodes and `mentions`
edges; without it the response is unchanged. The web app's graph view, shipped before this,
keys its styles by node kind and would fail on a kind it does not know.

**Claims made before entities get them from a job of their own.** `POST /v1/entities/backfill`
queues `extract_entities` jobs for the live claims in the person's spaces that cite a segment
and have no entity yet. The worker is sent only the statements (redacted like egress text) and
returns the names; the server links them under the same rule, reading the sources from the
database. No claim is created or changed. Re-running extraction instead would not work: a claim
already held comes back as a duplicate and is dropped, entities with it. The job needs its own capability, `extract_entities` (migration 0027, granted only to
principals that already hold `extract_claims`): a worker from before this change announces only
`extract_claims`, and if it were handed the job it would have no handler and fail it for good.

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
- Migration 0027 changes grants: it adds `extract_entities` only where `extract_claims` was
  already granted, so no principal gains access to anything it could not already read.
  Migration 0028 then routes every entity job, in any state, to `extract_entities`: 0027 moved
  only waiting ones, and a leased job whose lease expires, or a failed one retried, would
  otherwise come back asking for the old capability. Rolling 0027 back cancels every unfinished entity job
  instead of routing it anywhere: below 0027 no worker can run one.
- Migration 0029 is security-sensitive too. RLS cannot stop a merge across spaces when both rows
  are visible to the writer, so a trigger (`entities_merge_integrity`) refuses a pointer unless
  source and target share organisation and space, and the target is live and itself a root; an
  invisible target reads as missing. Cycles are impossible because a target must be a root at
  the moment of merging, which is only sound if two merges cannot both read each other as
  roots (A into B while B into A). The trigger therefore takes one transaction-scoped advisory
  lock per space before reading the target, which serialises pointer writes in that space;
  the second writer then sees the first one's committed row and is refused. One lock, not row
  locks on both ends, because two opposite merges would each hold their own row and wait for
  the other's. Re-pointing (X → Y) is refused as well, and an entity that others point at
  cannot be deleted or moved; the same lock covers that check (so delete racing merge is safe,
  and a move between spaces locks both spaces in sorted order), and restoring a deleted name
  needs a live target. Chains have no depth limit (`UNION` makes even an impossible cycle
  terminate). The trigger pins its search path and qualifies its tables. `tests/integration/entity-merge-integrity.test.ts` runs two real
  concurrent transactions against it. The down migration makes every merged entity separate
  again; no claim link is lost (a duplicate display name gets its full id appended).
- Entities are names of people. They do not enter context packs or retrieval; if they ever do,
  each must carry the sensitivity of the most restricted claim that names it, as claims do of
  their sources.

## Measurement

On the same split, `entities-v1` over the `extract-v4` claims listed 2.7 entities per session
with no failed call; 93.7% of claims linked to at least one, and 3.7% of listed names linked to
none (`evals/README.md`). LoCoMo has no entity annotations, so that is coverage, not accuracy.
The cost is a second model call, about 31 s per session on the GPU used.

## Not done

- The web app's screens for merging, renaming and other names (the API above is done).
- A renamed root's original key name is not listed among its other names (only its own key
  holds it, with no display text of its own); it still links and still grounds.
- Relations between entities (`relations`, 0008) stay unused.
- Entities for claims a person writes by hand: user routes do not accept `entities` yet.
