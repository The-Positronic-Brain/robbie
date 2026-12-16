# ADR 0013 — Hybrid retrieval with RRF, and a two-provider embedding strategy

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §6.2, §6.3, §12.1–§12.4, §3.14

## Context

Retrieval has to do two things that pull in different directions: find the right evidence, and
never find someone else's. §12.1 specifies a hybrid pipeline fused with Reciprocal Rank
Fusion; §12.4 lists the metrics; §3.14 requires any optimisation to be justified by real
measurements before it is adopted.

The complication is practical. A real semantic embedding model (`all-MiniLM-L6-v2` and its
relatives) is the right answer for quality and pulls in torch — several hundred megabytes,
a model download, and a slow CI job. Shipping only that would mean the pipeline could not be
exercised, tested or benchmarked without it, which in turn means it would be untested most of
the time.

## Decision

**Fuse with RRF over ranks, not scores.** Lexical scores are unbounded and corpus-dependent;
cosine similarity sits in a narrow band. Normalising them onto a common scale is a hidden
tuning parameter that drifts as the corpus grows. RRF discards the scores and fuses ranks, so
no arm dominates because its numbers are bigger. `k = 60`, the standard value.

**Exact vector search. No HNSW index**, per §12.2 and pgvector's own warning: approximate
index filtering happens _after_ the scan, so a tenant-scoped query can silently return fewer
rows than exist. In a multi-tenant system that is a correctness bug wearing a performance
costume. Approximation gets adopted only after the evaluation suite compares it against exact
results at real volume.

**Two embedding providers, one algorithm name.**

- `hashing-ngram-v1` (default) — token and character-4-gram feature hashing, pure standard
  library, deterministic, no download. It captures _morphological_ similarity, which is a real
  gap: PostgreSQL full-text search is configured with the `simple` dictionary, which does no
  stemming, so `deadline` and `deadlines` are unrelated terms to the lexical arm.
- `sentence-transformers` (opt-in) — a real semantic model, for synonymy and paraphrase.

**The query path is separate from the document path.** Documents are embedded asynchronously
by the compute worker. Queries are embedded inline by brain-api, because §25 budgets hybrid
search at p95 < 1.5 s and a queue round-trip would spend most of that on scheduling. With the
hashing provider this means the algorithm exists twice, in Python and TypeScript, and
`tests/integration/embedding-parity.test.ts` asserts they produce identical vectors.

## Consequences

Easier: the whole retrieval pipeline runs, is benchmarked and is tested in CI with no model
download. The measured result on the `retrieval-v1` suite is recall@1 **0.500 → 1.000** and
nDCG@10 **0.500 → 1.000** against the lexical baseline, with `leakage_rate` 0 and
`citation_precision` 1.

Harder: a duplicated algorithm can drift, silently — vector search would compare query vectors
from one implementation against document vectors from another and return confident nonsense.
The parity test is the mitigation, and it has already earned its place by catching a real
divergence (BLAKE2b mixes digest length into its initial state, so Python's
`blake2b(digest_size=8)` has no Node equivalent; both now use SHA-256).

**Stated plainly:** the shipped default does not do synonymy. `deadline` and `due date` share
no characters and will not match. The benchmark measures morphology and typos, and the dataset
says so; claiming semantic search on these numbers would be dishonest. Installations that want
synonymy set `ROBBIE_EMBEDDING_PROVIDER=sentence-transformers`, re-embed, and gain it. When
they do, query embedding must move to the model gateway (§15, Epic G06) — reimplementing a
transformer in TypeScript is not on the table.

Also accepted: switching provider means re-embedding the corpus. §3.9 makes indexes
reconstructible precisely so this is a background job rather than a migration, and
`segment_embeddings` records `model_id` per row so two models can coexist during a transition.

## Alternatives considered

**Weighted score fusion.** Rejected per §12.1. It requires normalising two incomparable
score distributions, and the weights need retuning as the corpus changes — a maintenance
burden that buys nothing RRF does not already give.

**Ship only sentence-transformers.** Better retrieval, but the pipeline becomes untestable
without a model download, CI slows by minutes, and the container grows by hundreds of
megabytes for a personal deployment (§21.1) that may never need synonymy.

**Ship only the hashing provider.** Rejected as a ceiling: synonymy is the main reason to want
vector search at all, and a system that structurally cannot do it has given up the point.

**Embed queries through the job queue, like documents.** Uniform, and too slow: it spends the
§25 latency budget on scheduling and makes search depend on a worker being alive.

**Add HNSW now.** Rejected until measured, per §12.2 and §3.14 — and specifically because
post-scan filtering on an approximate index is a tenancy hazard, not just an accuracy
trade-off.

## Addendum — 2026-12-16: a degraded search says so

The December review confirmed the limit named under "Harder": `/v1/search` always embeds the
query with the hashing provider, so documents embedded with `sentence-transformers` can never
produce vector hits. Wiring the model gateway into the query path is still open (Epic G06). What
changed is that the failure is no longer silent: `SearchResponse.degraded` lists why a search
did not get everything it asked for — no query embedding supplied, documents in scope embedded
with a different model than the query, or segments not yet embedded. Absent means nothing was
degraded, which is different from "found little". Lexical results are still returned.

## Addendum — 2026-12-16 (b): the semantic query path

`ROBBIE_QUERY_EMBEDDING_PROVIDER=endpoint` points brain-api at an OpenAI-compatible
`/v1/embeddings` server the operator runs, serving the same model the compute worker used for
documents. This is the "model gateway" §15 anticipated, kept deliberately thin: one HTTP call,
a one-second timeout, a 384-dimension check, L2 normalisation. A transformer is still not
reimplemented in TypeScript, and nothing leaves the operator's own infrastructure unless they
point the endpoint elsewhere.

A dead or mismatched endpoint never falls back to hashing vectors — those would be compared
against documents embedded by a different model. Search drops to lexical and reports why in
`degraded`. Verified end to end in `tests/integration/search-semantic-endpoint.test.ts`: a
document is found by a query that shares no words with it.

Not done: the query text is sent to the endpoint without the §11.4 scan (ADR 0021), which covers
segment text. For a local server that is the same trust boundary as the database; for a hosted
one it is an egress the operator is choosing.

## Addendum — query-aware lexical arm and reranking (2026-12-16)

Replaying LoCoMo exposed that `websearch_to_tsquery` ANDs every term, so a natural-language
question matched almost nothing (4.7% turn recall). Questions are now searched as OR-ed content
words (`buildLexicalQuery`, English and Spanish stopwords); queries written with search syntax
keep their meaning.

Fused candidates are then reordered by `rerankByCoverage`, an IDF-weighted term-coverage score
over the candidates' text (default weight 4, `rerankWeight: 0` disables). It is deterministic,
model-free and measured: LongMemEval-S hybrid turn MRR 0.659 → 0.753 and session recall@5
87.9 → 94.3 on a benchmark it was not tuned on. It is lexical, so it does not help a pure
paraphrase; a cross-encoder through an endpoint would, and is not implemented.

With a real embedding model (Qwen3-Embedding-0.6B truncated to 384 dimensions) the picture is
more modest: on LoCoMo (1,536 questions) hybrid turn MRR is 0.639 without and 0.703 with the
reranker, but on a LongMemEval-S subset (n = 94) it raises top-1 precision and slightly lowers
session recall@5, and a dev/report split could not separate any weight from noise (every
difference was one to three questions). The default stays at 4; a cross-encoder, not another
weight sweep, is the next lever. Related-work numbers are deliberately not quoted here.
