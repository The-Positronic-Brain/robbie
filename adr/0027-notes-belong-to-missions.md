# ADR 0027 — A person says which notes belong to a mission; Robbie suggests

- **Status:** Accepted
- **Date:** 2026-12-21
- **Spec reference:** §3.5, §9.4, §9.5, §13, ADR 0014, ADR 0023, ADR 0025, ADR 0026

## Context

On real use a mission and the notes about it shared nothing. `evidence.mission_id` exists and only a
capture made with a mission id fills it; no client offered that, nothing could add it later, and
one column cannot say that a note covers two missions. The entity a claim names ("the project") was
never tied to the mission of the same name. Two more things stood in the way: transcription spells a
name differently from one note to the next, and many notes never say the name, only the thing.

## Decision

**A link between a note and a mission is a fact a person states.** `mission_evidence` holds one row
per (mission, note) with a standing: `confirmed` or `dismissed`, who decided and when. A note can be
in several missions. Both ends are in the same space, enforced by the database. An agent cannot
write one (ADR 0023). A capture a person makes for a mission creates one, and the ones they made
before become confirmed links; text an agent captured, and imports from before, do not. The column
stays as a record of the capture.

**A newer decision is not undone by an older one.** Each pair counts its decisions. A client says which
one the person was looking at, and is refused with a 409 when there has been another; a client that
does not say is refused when it issued the command before the decision that stands.

**A person can say what a mission is about.** `mission_entities` ties a mission to entities of its
space, also only by a person. It is the strongest signal for suggestions.

**Suggestions are computed when read and never stored.** Nothing goes stale, and a suggestion cannot
be mistaken for a link. Only the person's decision is stored; a dismissed pair is not suggested
again. Suggestions cover open missions in the note's space, and each one carries its reason in terms
a person can check:

| Reason    | What it means                                                                         |
| --------- | ------------------------------------------------------------------------------------- |
| `entity`  | a claim of the note names an entity tied to the mission, through aliases and merges   |
| `name`    | the note says the mission's name, or one that differs by a small spelling change      |
| `topic`   | an accepted claim about the mission's entity names what this note talks about         |
| `wording` | the note shares distinctive words with the mission's title, objective or linked notes |

Reasons are ranked in that order. `topic` and `wording` need at least one distinctive term, one that
is rare among the notes of that space; a common word alone never suggests anything. At most three
missions are suggested for a note. Vector similarity may break ties when the space has a semantic
embedding model; it is never a reason by itself.

**A linked note does not lend its authority to its claims.** The mission shows the claims of its
linked notes with their real standing. An agent's context pack includes the ACCEPTED ones, marked as
coming from a linked note and after the mission's own claims, with the same treatment of doubt
(ADR 0014). Linking accepts nothing.

**Near-identical entity names are pointed out, never merged automatically.** Merging stays a
person's decision (ADR 0025).

## Consequences

- Linking and unlinking change what an agent is given, so both write mission events and move the
  mission's revision. So do merges, splits and names of an entity the mission is about.
- Commands of one space write their events one at a time, so a revision never hides an earlier one that
  committed later.
- A note in a personal space cannot be linked to a mission in a shared one: that would reveal it.
- A suggestion that is wrong costs one tap. One that is missing costs a search, so the manual path is
  always present and never depends on the suggestions.
- The thresholds are guesses until measured; they live in one module with their fixtures.

## Alternatives considered

| Option                               | Verdict                                                                     |
| ------------------------------------ | --------------------------------------------------------------------------- |
| Set `evidence.mission_id` later      | One mission per note, and no record of who decided or of what was rejected. |
| Link automatically above a threshold | A wrong link changes what agents are told without anybody having said so.   |
| Ask a language model for the mission | Slow, needs a model running, and its reason cannot be checked. Later maybe. |
| Treat the entity as the mission      | A project outlives its missions, and several missions share one project.    |
