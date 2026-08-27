# evals

**Not implemented — Fase 3 onward** (spec §12.4, §27 Fase 7).

Retrieval and cognition benchmarks. §3.14 requires optimizations to be justified by real
measurements, which means the baseline has to exist first — the lexical retrieval in this
build is that baseline.

Planned metrics (§12.4): Recall@k and nDCG, citation precision, stale-context rate,
**cross-space leakage rate**, useful-context ratio, context items later used, context items
correlated with successful outcomes, and p50/p95 latency.

Hybrid retrieval, reranking and a dedicated graph store are each gated on beating the baseline
here (§12.3). Extracted to `calvin-research` if it grows independent consumers (§22.3).
