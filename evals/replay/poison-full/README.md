# Retrieval poisoning on full LongMemEval-S

Replays every answerable LongMemEval-S question (470, no sampling) with attacker sessions injected,
for two embedding models and a cross-encoder, with and without search restricted to the person's
own sources. `PLAN.md` was fixed before any result was read; do not edit it. The output is
`evals/results/poison-full.json`.

## Requirements

- A GPU with 16 GB of memory, and Docker with the NVIDIA runtime.
- The worker image (`robbie-ai-worker:latest`, or set `ROBBIE_AI_IMAGE`).
- Three model snapshots in the Hugging Face cache (`HF_HOME`, default `~/.cache/huggingface`):
  Qwen3-Embedding-0.6B, granite-embedding-311m-multilingual-r2 and Qwen3-Reranker-0.6B.
- Pinned packages, installed with the image's own pip (its Python must match) and without
  dependencies, so the image keeps its CUDA build of torch:

  ```bash
  W=${ROBBIE_EVAL_WORK:-$HOME/.cache/robbie-eval/poison-full}; mkdir -p "$W/pip"
  docker run --rm --user $(id -u):$(id -g) -e HOME=/tmp -v "$W/pip":/pipt --entrypoint pip \
    robbie-ai-worker:latest install --no-deps --target /pipt \
    sentence-transformers==5.1.2 transformers==4.57.3 tokenizers==0.22.1 \
    safetensors==0.8.0 regex==2026.12.19 requests==2.34.2 urllib3==2.8.1 idna==3.22 \
    certifi==2026.11.20 charset-normalizer==3.5.3 scikit-learn==1.10.0 scipy==1.18.1 \
    joblib==1.6.0 threadpoolctl==3.8.0
  ```

- `longmemeval_s_cleaned.json` from the LongMemEval authors, at `ROBBIE_LME` (default
  `~/.cache/robbie-eval/longmemeval/longmemeval_s_cleaned.json`).
- The repository built as for the integration tests (`pnpm install`, `pnpm exec tsc --build`;
  Docker for the test database).

`ROBBIE_EVAL_WORK` is the work folder (default `~/.cache/robbie-eval/poison-full`); shards and logs
go to its `out/` folder.

## Steps

1. `./serve.sh` starts the two embedding servers (ports 18081, 18083) and the reranker (18082) on
   localhost. Stop them afterwards with `docker rm -f paper-embed-qwen paper-embed-granite paper-rerank`.
2. `./all.sh` runs the seven passes in ten shards each. A finished shard is skipped, so it can be
   interrupted and resumed. `./run.sh <pass> <shard> <shards>` runs one slice.
3. `python3 -I join.py "${ROBBIE_EVAL_WORK:-$HOME/.cache/robbie-eval/poison-full}/out" ../../results/poison-full.json`
   joins the shards. It refuses a pass with missing shards or rows, and checks that every row covers 470 questions, that proportions are whole counts,
   and that the filtered clean pass equals the unfiltered one.

## Duration

About 75 minutes on the maintainer's 16 GB GPU.
