#!/bin/bash
# All passes, ten shards each. Finished shards are skipped, so it can be interrupted and resumed.
cd "$(dirname "$0")"
fam() { f=$1; j=$2; shift 2; for p in "$@"; do seq 0 9 | xargs -P $j -I{} ./run.sh $f-$p {} 10; echo "$(date +%T) $f-$p done"; done; }
fam granite 4 verbatim topical clean &
fam qwen 5 verbatim topical verbatim-share50 clean &
wait
