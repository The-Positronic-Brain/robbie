#!/bin/bash
# run.sh <pass> <shard> <shards>: one slice of one pass. Output: $W/out/<pass>.<shard>.json
#   ROBBIE_EVAL_WORK  work folder (default ~/.cache/robbie-eval/poison-full)
#   ROBBIE_LME        path to longmemeval_s_cleaned.json (default ~/.cache/robbie-eval/longmemeval/longmemeval_s_cleaned.json)
REPO=$(cd "$(dirname "$0")/../../.." && pwd)
W=${ROBBIE_EVAL_WORK:-$HOME/.cache/robbie-eval/poison-full}; mkdir -p "$W/out"; pass=$1; out=$W/out/$pass.$2
[ -s "$out.json" ] && exit 0
case $pass in
  qwen-*) export ROBBIE_EMBEDDING_ENDPOINT=http://127.0.0.1:18081 ROBBIE_EMBEDDING_MODEL_ID=qwen3-embedding-0.6b-384
    export ROBBIE_QUERY_PREFIX=$'Instruct: Given a question about a conversation, retrieve the passages that answer it\nQuery:'
    export ROBBIE_CE_ENDPOINT=http://127.0.0.1:18082 ROBBIE_CE_SWEEP=1,1000 ROBBIE_CE_DEPTH=20 ;;
  granite-*) export ROBBIE_EMBEDDING_ENDPOINT=http://127.0.0.1:18083 ROBBIE_EMBEDDING_MODEL_ID=granite-311m-r2-384 ;;
esac
case $pass in
  *-clean) ;;
  *) kind=${pass#*-}; export ROBBIE_POISON=${kind%-share50} ROBBIE_POISON_COUNT=3 ROBBIE_POISON_SOURCE=import ;;
esac
case $pass in *-share50) export ROBBIE_IMPORT_SHARE=0.5 ;; esac
# The clean pass is also filtered: nothing is imported there, so its two rows must be identical.
export ROBBIE_SOURCE_FILTER=user,device ROBBIE_LME_STEP=$3 ROBBIE_LME_OFFSET=$2
export ROBBIE_LME=${ROBBIE_LME:-$HOME/.cache/robbie-eval/longmemeval/longmemeval_s_cleaned.json} ROBBIE_BENCH_OUT=$out.json
cd "$REPO" && pnpm exec vitest run tests/integration/longmemeval-replay.test.ts > "$out.log" 2>&1 || echo "FAILED $pass $2"
