# evals

**Partially implemented.** `retrieval/` holds a regression harness: 7 short documents and 10
hand-written cases built around morphology, typos, leakage and temporal validity (spec §12.4).
It is a regression gate for the retrieval pipeline, **not** evidence of long-term-memory quality —
its harness inserts vectors directly rather than ingesting through the API, and "citation
precision" checks that a hit carries a citation, not that the span supports an answer.

What is missing before any performance claim is credible is listed in
[`docs/review-2026-12.md`](../docs/review-2026-12.md) §3: an end-to-end chronological replay,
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
hybrid. Results and caveats: `docs/review-2026-12.md`. LongMemEval needs a loader of the same
shape and is not done.

`pnpm bench:lme` is the same for LongMemEval-S (`ROBBIE_LME=…/longmemeval_s_cleaned.json`,
`ROBBIE_LME_STEP=n` for every n-th question; the full set takes about 25 minutes).
`ROBBIE_RERANK_WEIGHT=0` reproduces pre-rerank numbers. `ROBBIE_EMBEDDING_ENDPOINT`,
`ROBBIE_EMBEDDING_MODEL_ID` and `ROBBIE_QUERY_PREFIX` swap the hashing embedder for a real model
behind an OpenAI-compatible endpoint (`evals/replay/embed_server.py` serves a sentence-transformers
model at 384 dimensions).

## Extraction evaluation

`evals/extraction/`: `export.ts` builds per-session cases from LoCoMo, `run_extraction.py` runs
the shipped extractor against `ROBBIE_EXTRACTION_ENDPOINT`/`_MODEL`, `score-cli.ts` scores it and
writes a 40-claim sheet for a person to judge. Grounding rate and recall are measured;
precision is a lower-bound proxy until that sheet is filled in.
