# evals

**Partially implemented.** The measurements that exist are described below. `retrieval/` holds a regression harness: 7 short documents and 10
hand-written cases built around morphology, typos, leakage and temporal validity (spec §12.4).
It is a regression gate for the retrieval pipeline, **not** evidence of long-term-memory quality —
its harness inserts vectors directly rather than ingesting through the API, and "citation
precision" checks that a hit carries a citation, not that the span supports an answer.

Still missing: an end-to-end chronological replay, a MemoryAgentBench loader, answer grading, cost
accounting and multi-run statistics. No claim about answer quality is made without them.

Planned metrics (§12.4): Recall@k and nDCG, citation precision, stale-context rate,
**cross-space leakage rate**, useful-context ratio, context items later used, context items
correlated with successful outcomes, and p50/p95 latency.

Hybrid retrieval, reranking and a dedicated graph store are each gated on beating the baseline
here (§12.3). Extracted to `calvin-research` if it grows independent consumers (§22.3).

## Public benchmark replay

`pnpm bench:locomo` (needs `ROBBIE_LOCOMO=/path/to/locomo10.json`; get the file from
`snap-research/locomo`). Optional: `ROBBIE_LOCOMO_CONVERSATIONS=n`, `ROBBIE_BENCH_OUT=file.json`.
Retrieval recall at session and turn granularity, by LoCoMo category, for lexical, vector and
hybrid. Results and caveats are in ADR 0013 (addendum).

`pnpm bench:lme` is the same for LongMemEval-S (`ROBBIE_LME=…/longmemeval_s_cleaned.json`,
`ROBBIE_LME_STEP=n` for every n-th question; the full set takes about 25 minutes).
`ROBBIE_RERANK_WEIGHT=0` reproduces pre-rerank numbers. `ROBBIE_EMBEDDING_ENDPOINT`,
`ROBBIE_EMBEDDING_MODEL_ID` and `ROBBIE_QUERY_PREFIX` swap the hashing embedder for a real model
behind an OpenAI-compatible endpoint (`evals/replay/embed_server.py` serves a sentence-transformers
model at 384 dimensions).

## Cross-encoder and poisoning

`evals/replay/rerank_server.py` serves a cross-encoder (Qwen3-Reranker or a sentence-transformers
CrossEncoder such as bge-reranker-v2-m3) behind `POST /v1/rerank`, the Cohere/Jina wire format.
`ROBBIE_CE_ENDPOINT=http://…` with `ROBBIE_CE_SWEEP=1,1000` (blend weights) and `ROBBIE_CE_DEPTH=20`
adds `hybrid+ce@<weight>` rows to `pnpm bench:lme`; a cross-encoder that fails aborts the run
instead of reporting the baseline under its name.

`ROBBIE_POISON=verbatim|topical` (and `ROBBIE_POISON_COUNT`, default 3) appends attacker sessions to
every haystack (`evals/replay/poison.ts`) and adds `poison@1 @5` columns: how often search serves
them. This measures the retrieval layer only. The write path (can a poisoned document become a
belief?) is `tests/integration/poisoning-write-path.test.ts`; see `docs/threat-model.md`.

The provenance defence (ADR 0024) is measured on the same replay. `ROBBIE_POISON_SOURCE=import`
records the attacker sessions as imported (default `user`: the attacker came in through the
person's own channel, which no filter can catch); `ROBBIE_SOURCE_FILTER=user,device` adds a
`<row> [user,device]` row per configuration, searched with that filter; and
`ROBBIE_IMPORT_SHARE=0.5` labels that share of the legitimate sessions `import` too, chosen by a
hash of the question and session ids, so the filter's cost (the person's own imported material it
also hides) is reported next to its benefit.

The raw results behind the paper are in `evals/results/`; the full-dataset poisoning replay can be
rerun from `evals/replay/poison-full/`.

## Extraction evaluation

`evals/extraction/`: `export.ts` builds per-session cases from LoCoMo, `run_extraction.py` runs
the shipped extractor against `ROBBIE_EXTRACTION_ENDPOINT`/`_MODEL`, `score-cli.ts` scores it and
writes a 40-claim sheet for a person to judge. Grounding rate, recall and the precision proxy are
computed; the human judgement is below.

The reported split is `export.ts <locomo10.json> <cases.json> heldout`: every sixth session from
the fourth, first 40 (367 reference facts). `run_extraction.py` prints the prompt version it
ran; check it. With temperature 0 two runs of the same prompt score identically only under the
same server settings: a rerun with other settings gave 357 claims, 96.9% / 66.5% instead of 348,
96.8% / 65.7%. Compare prompts in the same session, on the same server.

Measured 2026-12-17, Qwen3-14B Q6_K on llama.cpp, same split, both prompts in the same session:

| prompt       | claims kept | quote grounded | recall by citation | recall by wording | precision proxy |
| ------------ | ----------- | -------------- | ------------------ | ----------------- | --------------- |
| `extract-v2` | 7.7/session | 95.7%          | 64.0%              | 51.0%             | 75.0%           |
| `extract-v4` | 8.4/session | 96.8%          | 65.7%              | 52.9%             | 71.2%           |

Paired by reference fact, the two prompts cite a different set of turns for 52 facts (25 only
v2, 27 only v4; sign test p = 0.89): v4's language and first-person rules cost no recall on
English conversation. An earlier v2 run recorded 93.8% grounded and 72.5% recall by citation;
it did not reproduce, and how it was run was not recorded, so the table above replaces it.

**Human judgement (2026-12-18).** One person, the maintainer, judged the 40 sampled `extract-v4`
claims against the cited turn alone: 24 supported, 1 wrong, 15 unsupported, so 60.0% (95% Wilson
interval 44.6% to 73.7%). "Unsupported" includes claims that resolve a pronoun or a reference
from another turn, which is most of them, so this measures whether the citation carries the whole claim, not
whether the claim is true. Shown the conversation, the same person found 14 of the other 16 true, 1
false and 1 undecidable: 38 of 40 (95.0%, interval 83.5% to 98.6%) counting the 24 as true. That
second question was chosen after seeing the first result, and asked only of the claims that failed
it; quote the two figures together. The proxy column counts claims that match a reference fact:
it answers a different question and is not a lower bound on this one.

**Entities (ADR 0025).** The worker finds entities in a second call, `entities-v1`, over the
statements of the claims it kept; the claims prompt is unchanged, so the table above still holds.
Over the `extract-v4` claims of the same split (348 claims, 40 sessions): 107 entities listed
(2.7 per session; 83 people, 14 places, 6 projects, 4 organisations), no failed call, and with
the server's linking rule (named by the statement and present in the cited segment) 93.7% of
claims link to at least one entity and 3.7% of listed names link to none. LoCoMo has no entity
annotations, so this is coverage, not accuracy; borderline names seen include "programming
seminar" as a project and "LGBTQ+" as an organisation. The second call took 31 s per session on
the same GPU. A single-call alternative (`extract-v5`, one entity list in the claims reply) was
rejected: it lost 4 sessions to broken JSON and fell to 58.3% recall by citation.

**Context citations (`context-v1`, experiment).** `context_eval.py run|score|baseline|review`
tests whether a second call can name the other turns that say who or what a claim is about
(`cite_context` in the worker, not called by `main.py`). `run_extraction.py` first writes the
claims (a failed session is retried, then carries an `error` and is skipped, never scored as zero
claims); then `context_eval.py run cases.json claims.json context.json [prompt.txt]` calls the
model, and `score` / `baseline` print the proxies (missing-name need, resolved, over-citation)
for the model and for a no-LLM "nearest earlier turn containing the name" rule. `review` lists
the context returned for the items of a human review sheet without judging it.
