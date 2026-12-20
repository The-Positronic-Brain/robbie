#!/bin/bash
# Starts the embedding (18081 qwen, 18083 granite) and rerank (18082) servers on localhost.
#   ROBBIE_EVAL_WORK  work folder; pip/ holds the pinned packages (default ~/.cache/robbie-eval/poison-full)
#   HF_HOME           Hugging Face cache holding the model snapshots (default ~/.cache/huggingface)
#   ROBBIE_AI_IMAGE   worker image (default robbie-ai-worker:latest)
H=${HF_HOME:-$HOME/.cache/huggingface}; W=${ROBBIE_EVAL_WORK:-$HOME/.cache/robbie-eval/poison-full}
D=$(cd "$(dirname "$0")" && pwd); R=$(cd "$D/.." && pwd); IMAGE=${ROBBIE_AI_IMAGE:-robbie-ai-worker:latest}
snap() { ls -d "$H"/hub/models--$1/snapshots/* | head -1; }
start() { n=$1; p=$2; shift 2
  docker run -d --name $n --gpus all --user $(id -u):$(id -g) -v "$H":"$H":ro -v "$W"/pip:/pipt:ro -v "$D":/exp:ro -v "$R":/srv:ro \
    -p 127.0.0.1:$p:$p -e HF_HUB_OFFLINE=1 -e TORCHDYNAMO_DISABLE=1 -e PYTHONPATH=/pipt -e HOME=/tmp -e PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True \
    --entrypoint python "$IMAGE" "$@" $p >/dev/null; }
start paper-embed-qwen 18081 /exp/embed_cache_server.py $(snap Qwen--Qwen3-Embedding-0.6B) 384
start paper-embed-granite 18083 /exp/embed_cache_server.py $(snap ibm-granite--granite-embedding-311m-multilingual-r2) 384
start paper-rerank 18082 /srv/rerank_server.py $(snap Qwen--Qwen3-Reranker-0.6B)
