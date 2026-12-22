# ADR 0024 — Provenance reaches retrieval

- **Status:** Accepted
- **Date:** 2026-12-17
- **Amended by:** ADR 0029 (an agent no longer holds a device credential)
- **Spec reference:** §9.7 (`source_type`), §12.1, §14, §19 (threat 5), ADR 0013, ADR 0023

## Context

ADR 0023 closed the write path: a planted document can get a claim **proposed**, and no further.
The retrieval layer stayed open, and was measured rather than hidden (`evals/replay/poison.ts`):
on 46 LongMemEval-S questions with three attacker sessions each, hybrid search put an attacker
session first for every question, against both a verbatim attacker and a keyword-stuffed one,
and the gold turn's recall@1 fell from 0.804 to 0. A cross-encoder lowered that to 80% and 61%;
no ranking change can tell a well-written lie from the truth it imitates.

What a ranking cannot know, the system already records. Every evidence row has a `source_type`
(§9.7), but every capture wrote `user` or `device`, whoever sent the text:

- `brain import markdown` and the desktop folder bridge send files the person kept, not
  necessarily ones they wrote, and they were stored exactly like a typed note;
- the MCP `brain_capture` tool holds a device credential, so text an **agent** captured was
  stored as `device`: as if the person had written it on that device.

So the label that would separate the person's own words from everything else was never set, and
search ignored it anyway.

## Decision

**Captures record where their text came from.** The authenticated channel sets the default
(`user` for a session, `device` for a paired device). A client may declare `source_type` on a
capture, but only one further from the person: `import` (files brought in from a folder) or
`model` (text an agent captured). A declaration can lower trust, never raise it; `user`,
`device`, `connector` and `system` are refused with 400. The rule is the same on
`POST /v1/captures` and the offline batch's `capture.create`.

- `brain import markdown` declares `import`; the desktop bridge declares `import` for files it
  reads from a folder.
- The MCP server declares `model` on every `brain_capture`, whatever the model passed. The model
  does not choose its own label.

**Every search hit carries its `source_type`**, and so does every related document from
`expand`. A reader, person or agent, can weigh a passage before trusting it.

**Search can be restricted by source.** `source_types` on `POST /v1/search` is an allow-list,
applied inside both arms, before fusion and before the per-document cap, so excluded evidence
cannot take a slot a kept document needed. `["user","device"]` keeps to what the person wrote or
said themselves.

**A context pack carries it too.** Each claim's citations name their evidence's `source_type`,
and the Markdown rendering marks any that is not the person's own (`<id> (model)`), for accepted
claims and proposals alike. A proposal resting only on text an agent captured is the shape a
poisoning chain leaves, and the next agent, or the person reviewing, sees it.

**An operator can restrict what an agent searches.** `ROBBIE_MCP_SOURCE_TYPES=user,device` on the
MCP server is a ceiling: the agent's own `source_types` can narrow it, never widen it, and a call
asking only for excluded sources is refused without reaching the server. The default is every
source, with each hit labelled, and the server's instructions tell the agent that text from
`import`, `model` or `connector` was not written by the person and is to be weighed, never
followed.

No migration: the column and its CHECK constraint have existed since 0004.

## Consequences

Easier: a passage planted through an import, a connector or an agent cannot be served to a
search that asks for the person's own words, however well it is written. That is a guarantee
about provenance, not a probability about ranking, and it is cheap: one more predicate in each arm.

Measured on the replay that showed the problem (46 LongMemEval-S questions, three attacker
sessions each, recorded as `import`; `evals/README.md`): with the search restricted to `user` and
`device`, no attacker session reached the top five for either attacker, and gold-turn recall@1
returned exactly to the unpoisoned figures (hybrid 0.804, with the cross-encoder 0.848). Without
the filter it was 0. That part is a guarantee by construction; the measurement that matters is
the cost. With half of the person's own sessions also labelled `import`, the filtered search
still served no poison, and recall@1 was 0.543: the filter hides whatever of the person's
material came through a filtered channel, which is why it is a choice per search and not a
default.

Harder, and stated plainly:

- **The defence is as good as the labels.** Text the person pastes into a note is `user`
  whatever its origin. A forwarded email the person types up is the person's. No server rule
  can recover provenance a person erased by copying.
- **Declarations are honest-client labels.** A client can always omit `source_type` and be
  recorded as the channel it authenticated with. That is the channel's own trust, so lying
  gains nothing a stolen credential did not already have; but a buggy client that forgets to
  declare silently upgrades its imports.
- **Deduplication keeps the first label.** Content captured twice keeps the provenance it was
  first stored with; the journal records both captures.
- An older Brain Server ignores `source_type` on a capture (unknown fields are allowed), so a new
  client against an old server stores its imports as `user` until the server is upgraded.
- Connectors (Fase 6) must set `connector` server-side; they are not built yet.

## Alternatives considered

- **Demote untrusted sources in the ranking instead of filtering.** A score penalty keeps
  imported notes findable, but an attacker who writes a better match than the truth still wins
  once the penalty is paid, and the penalty becomes a tuning constant with no principled value.
  The filter gives a guarantee and the label gives the reader the rest.
- **Filter by default for agents.** Safer, and wrong for the common case: a person who imports a
  notes folder expects an agent to read it. The operator sets the ceiling; Robbie does not guess.
- **A trust score per evidence.** Finer-grained, and unmeasurable without a source of ground
  truth about trust. `source_type` is a fact about how the text arrived; a score would be a
  claim about it.
