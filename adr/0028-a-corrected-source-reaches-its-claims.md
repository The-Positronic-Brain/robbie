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
changed line is examined. A citation that names the note and no line cites the whole note, and
which of its lines bear on the claim is decided below:

- **A proposal nobody has decided** is marked as made from words since corrected, and cannot be
  accepted by a tap that was aimed at the old wording: accepting names the version the person saw.
  That requirement outlives the mark. A model repeating the claim, or the words coming back, may lift
  the warning; only a person's accept that names the version lifts the requirement.
- **An accepted claim** is never rewritten, withdrawn or replaced by the system (ADR 0023). When the
  passage it quotes is no longer in the line, it is put in doubt with that reason, and its dependents
  are treated as ADR 0012 treats any doubt. An intact passage is not enough: it is also put in doubt
  when the speaker of the line changed, or when the changed words include a negation, a number, a
  date or time, or any word of the claim's statement or entities. Any other change of the line, such
  as an unrelated name, leaves it standing.
  For a citation of the whole note, that rule applies to the lines that hold the quoted passage, which
  may be several, and to their speakers. When there is no passage, or it cannot be found, a line counts
  only if it is about the claim: a word of the claim's statement or entities changed in it (articles,
  pronouns and the like aside), or it shares such a word with the claim and changed by the same rule.
  A number corrected elsewhere in a long note doubts nothing.
- **Rejected and retracted claims** stay as they are.

**The note is then read again, once, from the corrected words**, if extraction is on. When that
result arrives, the undecided proposals of the note give way to the new ones:

- a new claim that says the same thing keeps the old proposal and its id. The warning is lifted,
  unless the correction may have changed the meaning of the line, by the same rule as above;
- a new claim **from the same corrected line** supersedes the old proposal, linked to what replaced it
  and kept in the history, when every negation, number, date and name in which the two differ is a
  difference the correction itself made;
- when that is not certain both stay, the old one marked. A proposal from a line nobody corrected is
  never superseded, and none leaves the queue without something in its place;
- a claim the person already accepted or rejected is not proposed to them again;
- a new wording of something already accepted is offered as a proposed correction of that claim, for
  the person to decide. If an agent rewords that proposal, the new one is still a correction of it.

If extraction is off or fails, the marked proposals remain, with the warning. A person can ask for the
reading again, and a note is asked for at most once every ten minutes, so a model that fails at once is
not called in a loop.

**A reading of old words never lands.** An extraction result carries the text version it was made
from; the server refuses one older than the current lines. Several quick corrections end in one
reading of the last text.

**Undoing a correction is a correction.** The same rules apply, and a doubt raised only because the
passage had disappeared is cleared when the passage returns. A doubt about the meaning is cleared when
the original words return.

**Only the affected claims are locked.** A correction, a reading, a retraction and a claim correction
each write to several claims, and overlapping ones must take the shared claims in one order. Each
locks the claims it starts from and everything that rests on them, in id order. That set is read
before it is locked, so it is read again once held; if it grew, the locks are given back and the larger
set is taken from the start. A new proposal locks the claims it rests on, so nothing can be added under
a set that is held. The order everywhere is note, lines, claims, entities, and
last the lock under which a command writes its events (ADR 0027). No model or network call
happens inside any of these transactions.

**The migration does not go down over a live mark.** The schema before it cannot say that a proposal
came from corrected words, so the downgrade refuses, changing nothing, until a person has accepted,
corrected or retracted each marked claim.

## Consequences

- Entities follow the claims: a name that only existed in superseded proposals stops appearing in the
  graph, without deleting the entity.
- A person who edits a claim keeps the edit; it is theirs and no longer an undecided model proposal.
- Correcting a comma costs a model call. A change that leaves the words the same after normalising
  case, accents, spacing and punctuation does not start a new reading.

- The words that decide (negations, numbers, dates) are lists in English and Spanish. In another
  language a changed word of the claim still raises the doubt; an unknown negation does not.
- Erring towards asking has a cost: a reworded sentence can leave two proposals where one would do.

## Alternatives considered

| Option                                 | Verdict                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------ |
| Replace the misheard word in the claim | Fails when the correction changes the meaning, and writes unseen claims. |
| Delete the proposals and start over    | Loses history and the person's place in the queue; empty if it fails.    |
| Only warn                              | Leaves the person to redo by hand what the note now says plainly.        |
| One lock per space                     | Simple, but unrelated corrections and retractions wait for each other.   |
| Supersede by likeness of words alone   | Can hide a true proposal behind a similar sentence about something else. |
