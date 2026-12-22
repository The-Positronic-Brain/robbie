"""Run the production extractor over exported cases and write the claims for scoring.

    ROBBIE_EXTRACTION_ENDPOINT=http://localhost:11434 ROBBIE_EXTRACTION_MODEL=qwen2.5:7b-instruct \
      python evals/extraction/run_extraction.py cases.json claims.json [max_sessions]

It calls `robbie_ai_worker.extraction.extract`, the same function the worker runs, so
the prompt under test is the shipped prompt. Nothing here is scored; `score-cli.ts` does that.
"""

from __future__ import annotations

import json
import os
import sys

from robbie_ai_worker.extraction import (
    ENTITY_PROMPT_VERSION,
    PROMPT_VERSION,
    OpenAICompatibleChat,
    extract,
    parse_extra_body,
)

RETRIES = 2


def main() -> None:
    cases_path, out_path = sys.argv[1], sys.argv[2]
    limit = int(sys.argv[3]) if len(sys.argv) > 3 else None
    chat = OpenAICompatibleChat(
        endpoint=os.environ["ROBBIE_EXTRACTION_ENDPOINT"],
        model=os.environ["ROBBIE_EXTRACTION_MODEL"],
        api_key=os.environ.get("ROBBIE_EXTRACTION_API_KEY") or None,
        timeout=float(os.environ.get("ROBBIE_EXTRACTION_TIMEOUT_SECONDS", "120")),
        extra_body=parse_extra_body(os.environ.get("ROBBIE_EXTRACTION_EXTRA_BODY")),
    )
    # Printed first, because which prompt ran is not otherwise visible: `python -I` ignores
    # PYTHONPATH, so an attempt to run an older prompt's source silently runs the installed one.
    print(f"prompt {PROMPT_VERSION}+{ENTITY_PROMPT_VERSION}", file=sys.stderr)
    with open(cases_path) as handle:
        cases = json.load(handle)[:limit]
    results = []
    for i, case in enumerate(cases, 1):
        failure = None
        for attempt in range(1 + RETRIES):
            try:
                result = extract(chat, case["segments"])
                failure = None
                break
            except Exception as error:  # noqa: BLE001 - a failed session is a result, not a crash
                print(f"{case['key']} attempt {attempt + 1}: {error}", file=sys.stderr)
                result = {"claims": [], "entities": []}
                failure = f"{type(error).__name__}: {error}"[:300]
        claims = result["claims"]
        # `error` marks a session that failed, so it is not mistaken for one with no claims.
        results.append(
            {
                "key": case["key"],
                "claims": claims,
                "entities": result["entities"],
                "error": failure,
            }
        )
        print(f"{i}/{len(cases)} {case['key']}: {len(claims)} claims", file=sys.stderr)
        with open(out_path, "w") as out:
            json.dump(results, out)


if __name__ == "__main__":
    main()
