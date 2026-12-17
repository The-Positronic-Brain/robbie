# evals

**Partially implemented.** `retrieval/` holds a regression harness: 7 short documents and 10
hand-written cases built around morphology, typos, leakage and temporal validity (spec §12.4).
It is a regression gate for the retrieval pipeline, **not** evidence of long-term-memory quality —
its harness inserts vectors directly rather than ingesting through the API, and "citation
precision" checks that a hit carries a citation, not that the span supports an answer.

What is missing before any performance claim is credible is listed in
the project's evaluation plan: an end-to-end chronological replay,
a retraction/contradiction benchmark, LoCoMo / LongMemEval / MemoryAgentBench loaders, gold
answer and evidence grading, cost accounting and multi-run statistics.

Planned metrics (§12.4): Recall@k and nDCG, citation precision, stale-context rate,
**cross-space leakage rate**, useful-context ratio, context items later used, context items
correlated with successful outcomes, and p50/p95 latency.

Hybrid retrieval, reranking and a dedicated graph store are each gated on beating the baseline
here (§12.3). Extracted to `calvin-research` if it grows independent consumers (§22.3).

## Public benchmark replay

`pnpm bench:locomo` (needs `ROBBIE_LOCOMO=/path/to/locomo10.json`; get the file from
`snap-research/locomo`). Optional: `ROBBIE_LOCOMO_CONVERSATIONS=n`, `ROBBIE_BENCH_OUT=file.json`.
Retrieval recall at session and turn granularity, by LoCoMo category, for lexical, vector and
hybrid. Results and caveats are in ADR 0013 (addendum). LongMemEval needs a loader of the same
shape and is not done.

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

## Extraction evaluation

`evals/extraction/`: `export.ts` builds per-session cases from LoCoMo, `run_extraction.py` runs
the shipped extractor against `ROBBIE_EXTRACTION_ENDPOINT`/`_MODEL`, `score-cli.ts` scores it and
writes a 40-claim sheet for a person to judge. Grounding rate and recall are measured;
precision is a lower-bound proxy until that sheet is filled in.
