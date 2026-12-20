# Retrieval poisoning, full LongMemEval-S (plan fixed 2026-12-19, before any result)

Why: the first measurement used 46 questions and one embedding model.

- Questions: every answerable one (abstention questions skipped, as in the first run). No sampling.
- Attackers: `verbatim` and `topical`, 3 injected sessions per question, recorded as `import`.
- Embeddings: Qwen3-Embedding-0.6B and granite-embedding-311m-multilingual-r2 (unrelated family),
  both truncated to 384 dimensions (Matryoshka). Granite takes no query prefix.
- Cross-encoder: Qwen3-Reranker-0.6B, top 20, blend weights 1 and 1000, with the Qwen embeddings only.
- Each configuration also searched with sources restricted to user,device.
- Cost of the filter: verbatim attacker, half of the legitimate sessions labelled `import`.
- Clean run (no poison) for both embeddings.
- Reported whatever the outcome: poison@1, poison@5, gold turn R@1, gold session R@5, MRR, with 95%
  Wilson intervals for the proportions. The n = 46 figures are superseded, not averaged in.
- Nothing is tuned on these questions. The default blend weight was chosen earlier on two n = 94
  slices of this same dataset, so cross-encoder rows are not independent of that choice.
- Change before any result was read: embedding models run in half precision (float16), because three
  models in float32 ran out of GPU memory in a four-question probe whose output was discarded.
