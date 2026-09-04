# ADR 0015 — The web workspace, and encoding epistemic standing in the interface

- **Status:** Accepted
- **Date:** 2026-08-28
- **Spec reference:** §0.4, §1, §2.4, §3.4, §6.4, Epic K01–K03

## Context

Robbie's architecture exists so a person stays the authority over what the system believes
while agents propose. Until now that was only true in the API. A web interface is where it
becomes true in practice — or quietly stops being true, if the interface presents a model's
proposal and a person's assertion as the same kind of thing.

The palette and typefaces are fixed by §0.4 and were not open questions. What was open: how to
show standing, and what to put first.

## Decision

**Standing is carried by a rail, not a badge.** In this system a claim can be believed AND
doubted at the same time: a retraction upstream flags its dependents for review without
withdrawing them (ADR 0012). A binary valid/invalid chip would therefore be a lie. Every
statement carries a thin rail down its left edge encoding two independent axes — believed, and
examined:

| Standing       | Rail                                                          |
| -------------- | ------------------------------------------------------------- |
| Held           | solid cyan                                                    |
| Held, in doubt | cyan with gold dashes — doubt beside belief, not replacing it |
| Proposed       | hollow outline — present, not load-bearing                    |
| Contradicted   | split rail — the shape of a fork                              |
| Withdrawn      | muted, statement struck through                               |

The same device appears in the mission workspace, the review queue and search, so standing is
legible scanning a column of twenty claims without reading a single label.

**Order follows what a returning reader needs, not the data model.** Contradictions come
before beliefs, because someone who reads the beliefs first has already begun reasoning from a
premise that is in dispute. History is last and abbreviated: it is consulted, not scanned.

**The review queue separates two things that look alike and are not.** _Proposed_ — an agent
suggested it, nothing relies on it. _Held, in doubt_ — already accepted and acted upon, but a
premise beneath it moved. The second is more urgent because work has already been done on it,
so it is listed first. Merging them into one list would have been a smaller screen and a worse
one.

**Provenance is never simplified.** §0.5 forbids obscuring whether a model, a policy or a
person acted, so the apparatus under each claim distinguishes three cases: a model proposing on
its own authority, a person submitting something a model drafted, and a person asserting it
themselves.

### One scheme system, three clients, no switch

The Android app was built after this one and made a decision this one had not: dark is the
primary case, not an afterthought, because a voice note is most often recorded in the evening,
in bed, or in a car. Its palette deepens Positronic Navy rather than desaturating it, so the
product still looks like itself at night.

The web and desktop workspaces now resolve the same scheme from the same values
(`packages/ui/src/styles.css` mirrors `phone/ui/Theme.kt`), which makes the design line one
thing rather than three. Two consequences are worth naming because they are not cosmetic:

**Navy and gold change job between the schemes, and that is the point.** In light, navy is the
emphasis colour — the primary button, the sign-in ground — and Memory Gold has to be darkened
to `#8a6100` to be legible as text. In dark the page _is_ navy, so emphasis moves to Synapse
Cyan, and gold is finally used neat, which is the colour it was chosen to be. Both clients
resolve those two through one token each (`--emphasis-bg`, `--gold-ink`; `humanAuthorityColor`
on the phone), so a corrected transcript is the same colour on a phone and on a laptop.

**There is no theme switch.** The phone follows the system and offers none, and a preference
that has to be set separately in three places is a preference that disagrees with itself. The
cost is that someone who wants the workspace dark on a light desktop cannot have it; the
alternative is a stored setting per client, which is the shape of the problem it claims to
solve.

The horizontal lockup needed an inverse (`brand/horizontal_logo_inverse.svg`): the wordmark and
the cognitive loop are drawn in Positronic Navy, and on the dark card navy is the ground. It
exchanges the two structural colours and leaves cyan and gold alone, because those two carry
meaning rather than contrast.

**The only animation is the cascade.** When a correction flags dependents, their rails pulse
gold once. It makes ADR 0012's central behaviour visible — a retraction spreads doubt, not
falsehood, and here is exactly how far. Everything else is still.

## Consequences

Easier: a person can see at a glance what is held, what is in doubt and what is merely
suggested, which is the product's entire job. The rail costs one CSS class and is impossible
to forget, because a claim rendered without it looks obviously wrong.

Harder: the rail vocabulary must be learned once. Mitigated by labelling standing in words in
the apparatus line and by hover help, so nothing depends on colour alone — which also keeps it
usable for colour-blind readers and in high-contrast modes.

Accepted deliberately: **authentication is a development stopgap and the sign-in screen says
so.** §7.5 specifies Authorization Code + PKCE and no provider is wired up yet, so the screen
takes a token from `pnpm dev:token` and tells you how to get one. Inventing a browser-facing
password endpoint would have meant building an auth surface we intend to delete, and it would
have looked permanent long after it stopped being a stopgap.

Not built: organization and team administration (§2.4). It needs invitation and role-change
flows that do not exist in the API yet, and a settings screen that could not actually change
anything would be worse than its absence.

## Alternatives considered

**Status chips per claim** (`accepted` / `needs review` / `proposed`). The obvious answer, and
it fails the central case: a claim that is both held and doubted needs two chips, and two chips
read as a contradiction rather than as one nuanced state.

**A kanban board of missions.** Familiar, and wrong for the subject. Missions do not move
through columns; what changes is what is believed inside them. A board would put the least
informative axis on screen and hide the interesting one.

**Colour alone for standing.** Rejected on accessibility and on honesty: the rail is
reinforced by a word in every apparatus line, so nothing depends on distinguishing cyan from
gold.

**A component library.** Rejected for a surface this small. The whole interface is one
stylesheet of tokens and about a dozen components; a library would have brought a visual
identity to fight with §0.4's.
