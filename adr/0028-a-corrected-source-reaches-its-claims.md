# ADR 0028 — A corrected source reaches the claims made from it

- **Status:** Accepted
- **Date:** 2026-12-21
- **Spec reference:** §3.9, §11.3, ADR 0012, ADR 0018, ADR 0022, ADR 0023, ADR 0025

## Context

A person can correct a transcript. The search index, the embeddings and the derived title followed;
the claims extracted from the old words did not. A proposal kept the misheard name and waited to be
accepted, still linked to an entity spelled the old way. An accepted claim could go on quoting a
sentence that its source no longer contained, with nothing to show for it.

## Decision

**The correction marks what it touches, in the same transaction.** Every live claim that cites a
changed line is examined:

- **A proposal nobody has decided** is marked as made from words since corrected, and cannot be
  accepted by a tap that was aimed at the old wording: accepting names the version the person saw.
- **An accepted claim** is never rewritten, withdrawn or replaced by the system (ADR 0023). When the
  passage it quotes is no longer in the line, it is put in doubt with that reason, and its dependents
  are treated as ADR 0012 treats any doubt. When the passage is intact, the claim stands.
- **Rejected and retracted claims** stay as they are.

**The note is then read again, once, from the corrected words**, if extraction is on. When that
result arrives, the undecided proposals of the note give way to the new ones:

- a new claim that says the same thing keeps the old proposal and its id;
- otherwise the old proposal is superseded, linked to what replaced it, and kept in the history;
- a claim the person already accepted or rejected is not proposed to them again;
- a new wording of something already accepted is offered as a proposed correction of that claim, for
  the person to decide.

If extraction is off or fails, the marked proposals remain, with the warning.

**A reading of old words never lands.** An extraction result carries the text version it was made
from; the server refuses one older than the current lines. Several quick corrections end in one
reading of the last text.

**Undoing a correction is a correction.** The same rules apply, and a doubt raised only because the
passage had disappeared is cleared when the passage returns.

## Consequences

- Entities follow the claims: a name that only existed in superseded proposals stops appearing in the
  graph, without deleting the entity.
- A person who edits a claim keeps the edit; it is theirs and no longer an undecided model proposal.
- Correcting a comma costs a model call. A change that leaves the words the same after normalising
  case, accents, spacing and punctuation does not start a new reading.

## Alternatives considered

| Option                                 | Verdict                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------ |
| Replace the misheard word in the claim | Fails when the correction changes the meaning, and writes unseen claims. |
| Delete the proposals and start over    | Loses history and the person's place in the queue; empty if it fails.    |
| Only warn                              | Leaves the person to redo by hand what the note now says plainly.        |
