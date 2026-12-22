# ADR 0022 — Claim extraction produces proposals, and every quotation is checked

- **Status:** Accepted
- **Date:** 2026-12-16
- **Spec reference:** §3.4, §11.2–§11.3, §15.2, ADR 0006

## Context

The December review (finding 4) found that Robbie had memory _storage_ but no memory
_formation_: a capture was segmented and indexed, and nothing ever turned "the client confirmed
the budget is fixed at 50k" into a claim a person could review. Mem0, A-MEM and similar systems
close that gap with a model that extracts facts. Doing it here has a constraint they do not:
ADR 0006 says a model proposes and never writes, and §11.3 requires every proposal to carry
source segment ids and quotations.

The failure to design against is not a model that extracts badly. It is a model that
_fabricates provenance_: a fluent claim, a real segment id, and a "quotation" that was never in
the text. A reviewer shown a citation trusts it.

## Decision

An `extract_claims` AI job carries the segments of a freshly indexed capture (the redacted
`egress_text`, ADR 0021). A voice note gets the same job once its transcript is applied: the
server enqueues `transcript.extract`, and brain-worker, which is where the operator's switch is
read for typed and spoken notes alike, turns it into `extract_claims` or into nothing. The ai-worker asks an OpenAI-compatible chat endpoint, selected by
configuration, for `{statement, claim_type, segment_id, quote, confidence}` items at temperature
0, with the text delimited and declared to be data.

The **Brain Server**, not the worker, decides what survives (`applyExtraction`):

1. the `segment_id` must be one the job carried;
2. the `quote` must appear **verbatim** in that segment — case, whitespace, wrapping quote marks
   and trailing punctuation ignored, nothing else; shorter than 12 characters is refused;
3. a statement already present as a live claim in the space is skipped — but only if that claim
   is at least as sensitive as the source; the same sentence read from a more restricted source
   is proposed again at the source's level, never absorbed by a more visible claim;
4. survivors go through the ordinary `claim.propose` command as the worker's service principal,
   with the quotation stored as the support excerpt, the model id and prompt version recorded.

A claim's sensitivity is the higher of its evidence's and its segment's (never below
`internal`): the proposal command's own default would otherwise turn a claim read from a
confidential or secret source into one a lower-ceiling consumer can retrieve.

Nothing can accept a claim. The claim types come from a fixed set; an invented type is dropped.
Command ids are derived from the job and the claim's content, so a retried job replays instead
of proposing twice and a retry that words things differently proposes the new wording.

## Why the check lives in the server

Prompt injection in the source text can make a model say anything. It cannot make the server
believe a quotation that is not there. The worker's own filtering is a courtesy that keeps one
malformed item from failing a job; the server's check is the safeguard, and it holds with a
hostile or compromised worker (§19.1).

## Consequences

Disabled unless `ROBBIE_EXTRACTION_ENABLED=1` and the worker has both an endpoint and a model;
a worker without them does not announce the capability. The service principal must hold the
`extract_claims` capability — the dev seed grants it; existing deployments grant it explicitly.

**Not solved, stated plainly:**

- A grounded quote proves the claim is _in the text_, not that the text is _true_ or that the
  statement faithfully reads it. A model can quote a real sentence and draw a wrong conclusion
  from it. The review queue is the control for that; a person's judgement of a sample is below.
- Extracted claims carry no mission link, so they appear in the review queue but not in a
  mission's context pack until a person attaches them.
- No consolidation yet: duplicates are skipped by normalised wording, not by meaning, so a
  paraphrase of an existing claim is proposed again.
- Extraction is now measured (`evals/extraction/`, table in `evals/README.md`): on 40
  held-out LoCoMo sessions with Qwen3-14B, the shipped prompt `extract-v4` grounds 96.8% of
  its claims, cites the turn of 65.7% of reference facts and matches 52.9% in wording;
  `extract-v2`, rerun the same day, scores 95.7% / 64.0% / 51.0%, a difference the paired test
  does not separate from zero. A first v2 run had recorded 93.8% / 72.5% / 57.2%; it did not
  reproduce and its conditions were not recorded. A person
  judged 40 sampled v4 claims against the cited turn alone: 24 supported (60.0%, 95% Wilson
  interval 44.6% to 73.7%), 1 wrong, 15 not supported by that turn. Most of the 15 name
  someone or something the turn only refers to ("he", "they"), which the model took from
  another turn: the citation then does not carry
  the whole claim. Shown the conversation, the same person found 14 of those 16 true, 1 false
  and 1 undecidable, so 38 of 40 (95.0%, interval 83.5% to 98.6%) counting the 24 as true. The
  weakness is the citation, not the claim: an extracted claim cites only one segment. One judge, the
  maintainer, and the second question was asked after seeing the first result. Prompt `extract-v1`
  scored 49.9% / 41.0% on its tuning sessions; the change to v2 is why the version is recorded
  on every proposal.
- Prompt `extract-v3` (2026-12-17) adds one rule: statements are written in the language of the
  segment, never translated. `extract-v2` turned Spanish notes from a phone into English
  statements. Prompt `extract-v4` adds a second: a note that names no one is the
  note-taker's, so its first person is kept ("Debo actualizar…") instead of the invented
  "the user" or "the speaker" v3 produced. That rule needs to know who spoke, so each segment
  of a diarized recording carries its speaker label to the model; another voice's "I have
  to…" is attributed to that voice, never to the note-taker. The figures above are for `extract-v2` on English
  sessions and have not been rerun with v3 or v4. A person correcting a transcript did not re-run extraction, and claims
  already proposed from the misheard words stayed in review; ADR 0028 changes that.

## Addendum: a hosted endpoint

`ROBBIE_EXTRACTION_EXTRA_BODY` is added to every request (claims, entities, titles, context), so
a hosted provider can be told to retain nothing. A value that cannot be used turns the model jobs
off rather than send without it.

Failures are of two kinds. Errors carry a status code or an exception's name, never a body or a
header.

- **Nothing billed** (connection errors and timeouts, 401, 402, 404, 429, 5xx and other statuses
  about the service): not reported to the server, whose three attempts are seconds apart. The
  worker leaves the lease to run out, after which the job is handed out again, and takes no model
  job for one to fifteen minutes. The queue puts no limit on handing out an expired lease, but
  each time does count in the job's `attempts`: a job held twice or more has no retry left for
  the first failure that is reported.
- **A counted attempt** (a read timeout or a connection lost after sending, a 200 without a reply,
  including one carrying an `error`, and 400, 403, 413, 422): reported as before, so a note that
  always times out is paid for at most three times.

A `claim_type` outside the six is left out by the worker, and the server's default, `fact`,
applies.
