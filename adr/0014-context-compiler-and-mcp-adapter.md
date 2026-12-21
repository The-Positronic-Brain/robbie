# ADR 0014 — The Context Compiler, and MCP as a thin adapter

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §13, §14, §26, §27 Fase 4

## Context

Everything built before this phase produces state. None of it is usable by an agent until
something turns that state into a bounded, ordered, citable artifact for a _particular_
consumer — and records what it handed over.

§26 sets the bar as a behaviour rather than a feature: two different agents continue the same
mission from the same state, without reading the full history.

## Decision

**A typed intermediate representation, not a prompt template.** The ContextIR of §13.2 is a
structure with named sections. JSON, Markdown, MCP resources and the mobile summary are
projections of it (§13.4). A prompt string as the primary artifact would make every consumer's
formatting a fork of the retrieval logic.

**Sections are budgeted by priority, and truncation is announced.** §13.1 gives a hard
`max_tokens`; exceeding it means the consumer's model truncates from wherever the text ends,
which is the worst possible place. So the compiler drops sections in a fixed priority order —
objective and definition of done never — and reports what it dropped. A dropped section is
emptied rather than deleted, so a reader can tell "no open contradictions" from "you were not
shown them".

**The mission's revision is its journal position**, not `aggregate_versions.version`. This was
found by a failing test and is load-bearing: recording a decision or proposing a claim bumps
_that object's_ aggregate, leaving the mission row untouched. Keying the §13.5 cache on the
mission row's version would serve a stale pack after every one of those, and deltas would
never fire. `max(sequence) WHERE mission_id = …` is derived rather than maintained, so it
cannot drift from the history it describes.

**Deltas replay from the stored compilation, not from recomputation.** Recompiling a past
revision is impossible once a correction has landed — the rows have moved on. §13.3's
requirement to record exactly what a consumer received is what makes the delta correct, not
just what makes it auditable.

**MCP is an adapter over the existing API** (ADR 0007), and the tool surface is a capability
grant. There is no `brain_execute` (§14.1 forbids it), no tool to accept or retract a claim
(§3.4, ADR 0012), and every read tool requires explicit `space_ids` in its schema (§3.6). The
protocol is implemented directly rather than via an SDK: the surface is small
(`initialize`, `tools/list`, `tools/call`), MCP is still moving, and a thin adapter over our
own contract is easier to keep correct across revisions than a dependency whose shape we do
not control.

**`.brain/` is a projection, never the memory** (§14.3). Deleting it loses nothing and nothing
reads it back as truth. A `context.md` that were authoritative would be a second source of
truth living in a git repository, drifting from the server and every other client.

## Consequences

Easier: any agent that can read a file can use Robbie, through Markdown, without speaking MCP.
An agent resuming a mission pays for what changed rather than for the whole history. When an
agent makes a bad decision, `context_compilations` and `context_items` answer what it was
actually told — and the reverse query, "which packs included this claim", finds the packs a
retraction has made stale.

Harder: two notions of "revision" would be a real hazard, so the mission snapshot and the
compiler are now required to agree; both derive it the same way, and a test pins that
recording anything mission-related moves it.

Also accepted: the token estimate is a heuristic, not a tokenizer. It cannot be exact — the
compiler serves several models at once and each tokenizes differently — so it deliberately
over-estimates. A slightly smaller pack is a much better failure than one that silently
overflows and loses its tail.

Deferred: `brain_propose_action` is specified in §14.1 but not exposed, because the Action
Kernel (§16) arrives in Fase 6 and a tool whose proposals nothing can evaluate would be a
promise the system cannot keep. Compiling a space-wide pack (no mission) is refused rather
than approximated.

## Alternatives considered

**Emit a prompt string directly.** Simpler, and it makes every consumer's formatting a fork of
the retrieval logic. The IR costs one indirection and buys every projection in §13.4.

**Let each agent query the API itself instead of compiling a pack.** This is what most
agent frameworks do, and it fails the §26 gate: the agent must decide what to ask for, so two
agents reach different states from the same mission, and nothing records what either saw.

**Recompute the previous revision for deltas.** Cheaper in storage and wrong: after a
correction, the previous state is not reconstructible from current rows. That is precisely
what §13.3's recording requirement exists to preserve.

**Use the official MCP SDK.** Reasonable, and rejected for now on dependency surface and
control over the auth story (§14.2 forbids token passthrough). Worth revisiting when the
protocol settles.

**Let an agent accept its own proposals when confidence is high.** Rejected — §3.4 admits no
confidence threshold, and a threshold is exactly how a prompt injection becomes a fact.

## Addendum 2026-12-21 — flagged constraints and procedures

**Gap.** ADR 0012 flags dependents of a retracted or corrected claim (`needs_review_reason`) and
leaves them `accepted`. The compiler honoured the flag for verified claims, which the Markdown
renderer files under a "Contested" heading, but it selected accepted constraints and procedures
without reading it. A flagged constraint or procedure therefore reached an agent as an ordinary
instruction. Separately, when a budget cut dropped a section, the omission note named the section
but not whether any of what it held was contested, so "nothing in doubt" and "the doubtful items
were cut" looked alike.

**Fix.** Flagged constraints and procedures are moved out of `constraints` and
`relevant_procedures` into optional `constraints_in_doubt` / `procedures_in_doubt` (id, statement,
reason). They are separate fields rather than flags in place because constraints are bare strings
and a consumer unaware of the new field would otherwise still read a doubtful item as settled.
Markdown renders them under "Constraints in doubt" / "Procedures in doubt — recheck before
following", after the settled claims, with the reason. They travel with their section: dropping
`constraints` or `relevant_procedures` for budget drops the matching in-doubt list. The pack gains
an optional `omitted_contested` map (section to count of review-flagged items it held), and the
Markdown omission footer states those counts, or that none were omitted. No migration.
