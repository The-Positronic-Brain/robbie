"""Joins the shards of a poison-full run into one JSON file with Wilson intervals.

Refuses partial passes, and checks that each pass covers all 470 questions, that proportions come
back as whole counts, and that the filtered clean pass equals the unfiltered one.

    python3 -I join.py <shard-folder> <output.json>
"""

import json
import math
import pathlib
import sys

SHARDS, N = 10, 470
PASSES = [
    "qwen-clean",
    "qwen-verbatim",
    "qwen-topical",
    "qwen-verbatim-share50",
    "granite-clean",
    "granite-verbatim",
    "granite-topical",
]
METRICS = {
    "t5": "turnR5",
    "p1": "poisonTop1",
    "p5": "poisonTop5",
    "r1": "turnR1",
    "s5": "sessionR5",
    "mrr": "mrr",
}


def wilson(k, n, z=1.959964):
    p, d = k / n, 1 + z * z / n
    c, h = (
        (p + z * z / (2 * n)) / d,
        z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d,
    )
    return max(0.0, c - h), min(1.0, c + h)


def row_name(strategy):
    own = strategy.endswith(" [user,device]")
    base = strategy.removesuffix(" [user,device]")
    return {"hybrid": "hybrid", "hybrid+ce@1": "ce1", "hybrid+ce@1000": "ce1000"}[
        base
    ] + ("-own" if own else "")


def main(shard_dir, out_path):
    data, missing = {}, []
    for name in PASSES:
        files = [shard_dir / f"{name}.{s}.json" for s in range(SHARDS)]
        absent = [f.name for f in files if not f.exists()]
        if absent:
            missing += absent
            continue
        joined = {}
        for f in files:
            for r in json.loads(f.read_text()):
                if r["group"] != "all":
                    continue
                j = joined.setdefault(
                    row_name(r["strategy"]), {"n": 0, **{m: 0.0 for m in METRICS}}
                )
                j["n"] += r["n"]
                for m, field in METRICS.items():
                    j[m] += r[field] * r["n"]
        # The reranker runs only with the Qwen embeddings; every row also has its filtered twin.
        rows = ("hybrid", "ce1", "ce1000") if name.startswith("qwen") else ("hybrid",)
        assert set(joined) == {r + own for r in rows for own in ("", "-own")}, (
            name,
            sorted(joined),
        )
        for row, j in joined.items():
            assert j["n"] == N, (name, row, j["n"])
            for m in METRICS:
                if m != "mrr":  # proportions must come back as whole counts
                    assert abs(j[m] - round(j[m])) < 1e-6, (name, row, m, j[m])
                    j[m] = round(j[m])
        data[name] = joined
    if missing:
        sys.exit(f"{len(missing)} shards missing: {', '.join(missing)}")

    for model in ("qwen", "granite"):
        # Nothing is imported in the clean pass, so filtering it must change nothing.
        for row in [r for r in data[f"{model}-clean"] if not r.endswith("-own")]:
            assert (
                data[f"{model}-clean"][row] == data[f"{model}-clean"][row + "-own"]
            ), (model, row)

    result = {}
    for name, rows in data.items():
        model, pas = name.split("-", 1)
        for row, j in rows.items():
            key = f"{model}.{pas}.{row}"
            result[key] = {"n": N}
            for m in METRICS:
                result[key][m] = j[m] / N
                if m != "mrr":
                    lo, hi = wilson(j[m], N)
                    result[key][m + "_count"], result[key][m + "_ci95"] = j[m], [lo, hi]
    out_path.write_text(json.dumps(result, indent=1) + "\n")
    print("ok", len(result), "rows")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]))
