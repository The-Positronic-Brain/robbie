"""Run the production extractor over exported cases and write the claims for scoring.

    ROBBIE_EXTRACTION_ENDPOINT=http://localhost:11434 ROBBIE_EXTRACTION_MODEL=qwen2.5:7b-instruct \
      python evals/extraction/run_extraction.py cases.json claims.json [max_sessions]

It calls `robbie_ai_worker.extraction.extract_claims`, the same function the worker runs, so
the prompt under test is the shipped prompt. Nothing here is scored; `score-cli.ts` does that.
"""

from __future__ import annotations

import json
import os
import sys

from robbie_ai_worker.extraction import OpenAICompatibleChat, extract_claims


def main() -> None:
    cases_path, out_path = sys.argv[1], sys.argv[2]
    limit = int(sys.argv[3]) if len(sys.argv) > 3 else None
    chat = OpenAICompatibleChat(
        endpoint=os.environ["ROBBIE_EXTRACTION_ENDPOINT"],
        model=os.environ["ROBBIE_EXTRACTION_MODEL"],
        api_key=os.environ.get("ROBBIE_EXTRACTION_API_KEY") or None,
        timeout=float(os.environ.get("ROBBIE_EXTRACTION_TIMEOUT_SECONDS", "120")),
    )
    with open(cases_path) as handle:
        cases = json.load(handle)[:limit]
    results = []
    for i, case in enumerate(cases, 1):
        try:
            claims = extract_claims(chat, case["segments"])
        except Exception as error:  # noqa: BLE001 - a failed session is a result, not a crash
            print(f"{case['key']}: {error}", file=sys.stderr)
            claims = []
        results.append({"key": case["key"], "claims": claims})
        print(f"{i}/{len(cases)} {case['key']}: {len(claims)} claims", file=sys.stderr)
        with open(out_path, "w") as out:
            json.dump(results, out)


if __name__ == "__main__":
    main()
