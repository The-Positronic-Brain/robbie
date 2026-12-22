"""Context citations (``context-v1``): run, score and compare with a no-LLM baseline.

    python evals/extraction/context_eval.py run cases.json claims.json context.json [prompt.txt]
    python evals/extraction/context_eval.py score cases.json claims.json context.json
    python evals/extraction/context_eval.py baseline cases.json claims.json
    python evals/extraction/context_eval.py review cases.json claims.json context.json sheet.md out.md

``run`` needs ROBBIE_EXTRACTION_ENDPOINT/_MODEL like `run_extraction.py`, takes the claims that
file wrote, and calls `cite_context` machinery once per session (a failed call is recorded, not
fatal). The proxies in ``score`` use no model: a claim "needs" context when its statement has a
capitalised name that its cited turn does not contain; it is "resolved" when a returned context
segment contains that name. Over-citation counts claims with no such missing name that still got
context, an upper estimate (a description such as "the dogs" needs context without a name).
``review`` lists, for the items of a human review sheet that are not `correct`, the context
returned, without judging it. Cases and claims files are data: nothing here copies them anywhere.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import time
from pathlib import Path
from typing import Any

from robbie_ai_worker.extraction import (
    CONTEXT_MAX_PER_CLAIM,
    CONTEXT_PROMPT,
    CONTEXT_PROMPT_VERSION,
    OpenAICompatibleChat,
    parse_extra_body,
    request_context,
)

NAME = re.compile(r"\b[A-Z][a-z]{2,}\b")
NOT_NAMES = frozenset(
    [
        "The",
        "This",
        "That",
        "These",
        "Those",
        "There",
        "Their",
        "They",
        "Them",
        "Then",
        "Than",
        "When",
        "Where",
        "While",
        "What",
        "Which",
        "Who",
        "His",
        "Her",
        "Him",
        "She",
        "Its",
        "And",
        "But",
        "For",
        "With",
        "From",
        "After",
        "Before",
        "During",
        "About",
        "Also",
        "Last",
        "Next",
        "Some",
        "Many",
        "Most",
        "Both",
        "Each",
        "Every",
        "Other",
        "Another",
        "One",
        "Two",
        "Three",
        "Yes",
        "Not",
        "Now",
        "Today",
        "Yesterday",
        "Tomorrow",
        "Monday",
        "Tuesday",
        "Wednesday",
        "Thursday",
        "Friday",
        "Saturday",
        "Sunday",
        "January",
        "February",
        "March",
        "April",
        "May",
        "June",
        "July",
        "August",
        "September",
        "October",
        "November",
        "December",
        "Mr",
        "Mrs",
        "Dr",
    ]
)


def missing_names(statement: str, cited_text: str) -> list[str]:
    """Capitalised words of the statement that the cited turn (speaker label included) lacks."""
    names = [n for n in dict.fromkeys(NAME.findall(statement)) if n not in NOT_NAMES]
    return [n for n in names if not re.search(rf"\b{re.escape(n)}", cited_text, re.IGNORECASE)]


def _load(path: str) -> Any:
    with open(path) as handle:
        return json.load(handle)


def _sha256(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def fingerprint(case: dict[str, Any], claims: list[dict[str, Any]]) -> str:
    """What a session's context was made from: which session, its segments, and its claims.

    Context points at claims by position and at segments by id, so it only holds for exactly
    these. Ids repeat across conversations ("D1:2"), which is why the text counts too.
    """
    return _sha256([case["key"], case["segments"], claims])


def _by_key(rows: list[dict[str, Any]], name: str) -> dict[str, dict[str, Any]]:
    out = {row["key"]: row for row in rows}
    if len(out) != len(rows):
        raise SystemExit(f"{name}: the same session appears twice")
    return out


def load_inputs(
    cases_path: str, claims_path: str, context_path: str | None = None
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    """The three files by session, refused unless they belong together.

    The only way in for `score`, `baseline` and `review`, so none can skip a check. A session
    with no context result is allowed (an interrupted run) and is the caller's to report.
    """
    cases = _by_key(_load(cases_path), "cases")
    entries = _by_key(_load(claims_path), "claims")
    for key, entry in entries.items():
        if key not in cases:
            raise SystemExit(f"{key}: the claims are from a session the cases do not have")
        ids = {segment["segment_id"] for segment in cases[key]["segments"]}
        if any(claim["segment_id"] not in ids for claim in entry["claims"]):
            raise SystemExit(f"{key}: a claim cites a segment this session does not have")
    absent = [key for key in cases if key not in entries]
    if absent:
        raise SystemExit(
            f"claims: {len(absent)} of {len(cases)} sessions are missing ({', '.join(absent)}); "
            "finish the extraction, or pass only the cases it covered"
        )
    results = _by_key(_load(context_path), "context") if context_path else {}
    for key, result in results.items():
        if key not in entries or entries[key].get("error"):
            raise SystemExit(f"{key}: there is context for a session without claims")
        if result.get("made_from") != fingerprint(cases[key], entries[key]["claims"]):
            raise SystemExit(f"{key}: this context was made for other claims or other segments")
    if len({result.get("prompt_sha256") for result in results.values()}) > 1:
        raise SystemExit("context: results of different prompts in one file")
    return cases, entries, results


def find_claim(
    claims: list[dict[str, Any]], segment_id: str, statement: str, quote: str
) -> int | None:
    """Position of the one claim a sheet item means, or None when absent or ambiguous.

    The quote only decides between claims that share segment and statement. Two that share all
    three cannot be told apart, and guessing would show one claim's context under the other.
    """

    def flat(text: str) -> str:
        return " ".join(text.split())

    found = [
        i
        for i, c in enumerate(claims)
        if c["segment_id"] == segment_id and flat(c["statement"]) == flat(statement)
    ]
    if len(found) > 1:
        found = [i for i in found if flat(claims[i]["quote"]) == flat(quote)]
    return found[0] if len(found) == 1 else None


def run(cases_path: str, claims_path: str, out_path: str, prompt_path: str | None) -> None:
    chat = OpenAICompatibleChat(
        endpoint=os.environ["ROBBIE_EXTRACTION_ENDPOINT"],
        model=os.environ["ROBBIE_EXTRACTION_MODEL"],
        api_key=os.environ.get("ROBBIE_EXTRACTION_API_KEY") or None,
        timeout=float(os.environ.get("ROBBIE_EXTRACTION_TIMEOUT_SECONDS", "180")),
        extra_body=parse_extra_body(os.environ.get("ROBBIE_EXTRACTION_EXTRA_BODY")),
    )
    prompt = Path(prompt_path).read_text() if prompt_path else None
    print(f"prompt {CONTEXT_PROMPT_VERSION} file={prompt_path}", file=sys.stderr)
    cases, entries, _ = load_inputs(cases_path, claims_path)
    results = []
    for i, entry in enumerate(entries.values(), 1):
        if entry.get("error"):
            continue
        case, claims = cases[entry["key"]], entry["claims"]
        stats: dict[str, int] = {}
        error, context = None, []
        started = time.monotonic()
        try:
            context = request_context(chat, case["segments"], claims, stats, prompt)
        except Exception as exc:  # noqa: BLE001 - a failed session is a result
            error = f"{type(exc).__name__}: {exc}"
            print(f"{entry['key']}: {error}", file=sys.stderr)
        seconds = time.monotonic() - started
        results.append(
            {
                "key": entry["key"],
                "made_from": fingerprint(case, claims),
                "prompt_sha256": _sha256(prompt or CONTEXT_PROMPT),
                "context": context,
                "stats": stats,
                "error": error,
                "seconds": seconds,
            }
        )
        print(
            f"{i} {entry['key']}: {len(claims)} claims, {len(context)} cited, {seconds:.1f}s",
            file=sys.stderr,
        )
        with open(out_path, "w") as out:
            json.dump(results, out)


def _pct(a: float, b: float) -> str:
    return f"{100 * a / b:.1f}% ({int(a)}/{int(b)})" if b else "n/a"


def score(cases_path: str, claims_path: str, context_path: str | None) -> dict[str, Any]:
    """Proxies for the context in ``context_path`` or, when None, for the nearest-earlier baseline."""
    cases, entries, results = load_inputs(cases_path, claims_path, context_path)
    ctx_by_key = results if context_path else None
    t = {
        "sessions": 0, "extraction_failed": 0, "claims": 0, "failed": 0, "broken": 0, "with_ctx": 0, "cites": 0,
        "returned": 0, "grounded": 0, "seconds": 0.0, "need": 0, "need_ctx": 0,
        "need_resolved_seg": 0, "need_resolved_quote": 0, "need_resolved_name": 0,
        "need_unresolvable": 0, "noneed": 0, "noneed_ctx": 0,
    }  # fmt: skip
    for entry in entries.values():
        if entry.get("error"):  # a failed extraction is neither "no claims" nor scoreable
            t["extraction_failed"] += 1
            continue
        case = cases[entry["key"]]
        segs = case["segments"]
        order = {s["segment_id"]: i for i, s in enumerate(segs)}
        text = {s["segment_id"]: s["text"] for s in segs}
        claims = entry["claims"]
        t["sessions"] += 1
        t["claims"] += len(claims)
        if ctx_by_key is not None:
            res = ctx_by_key.get(entry["key"])
            if res is None or res["error"]:
                t["failed"] += 1
            cites = res["context"] if res else []
            st = res["stats"] if res else {}
            t["broken"] += st.get("broken", 0)
            t["returned"] += st.get("returned", 0)
            t["grounded"] += st.get("grounded", 0)
            t["seconds"] += res["seconds"] if res else 0
        else:
            cites = []
        by_claim: dict[int, list[dict[str, Any]]] = {}
        if ctx_by_key is not None:
            for c in cites:
                by_claim.setdefault(c["claim"], []).append(c)
        for idx, claim in enumerate(claims):
            miss = missing_names(claim["statement"], text[claim["segment_id"]])
            if ctx_by_key is None:  # nearest earlier segment holding each missing name
                found: list[dict[str, Any]] = []
                for name in miss:
                    for j in range(order[claim["segment_id"]] - 1, -1, -1):
                        if re.search(rf"\b{re.escape(name)}", segs[j]["text"], re.IGNORECASE):
                            if segs[j]["segment_id"] not in {f["segment_id"] for f in found}:
                                found.append({"segment_id": segs[j]["segment_id"], "quote": ""})
                            break
                by_claim[idx] = found[:CONTEXT_MAX_PER_CLAIM]
            got = by_claim.get(idx, [])
            if got:
                t["with_ctx"] += 1
                t["cites"] += len(got)
            if miss:
                t["need"] += 1
                t["need_ctx"] += bool(got)
                in_session = all(
                    any(re.search(rf"\b{re.escape(n)}", s["text"], re.IGNORECASE) for s in segs)
                    for n in miss
                )
                t["need_unresolvable"] += not in_session
                names_ok = lambda blob, miss=miss: all(
                    re.search(rf"\b{re.escape(n)}", blob, re.IGNORECASE) for n in miss
                )
                t["need_resolved_seg"] += bool(got) and names_ok(
                    " ".join(text[g["segment_id"]] for g in got)
                )
                t["need_resolved_quote"] += bool(got) and names_ok(
                    " ".join(g["quote"] for g in got)
                )
            else:
                t["noneed"] += 1
                t["noneed_ctx"] += bool(got)
    return t


def report(t: dict[str, Any], llm: bool) -> str:
    rows = [
        f"sessions {t['sessions']} (skipped, extraction failed: {t['extraction_failed']}), claims {t['claims']}",
        f"claims needing a missing name (proxy a)  {_pct(t['need'], t['claims'])}",
        f"  of which name absent from whole session {t['need_unresolvable']}",
        f"claims given context                     {_pct(t['with_ctx'], t['claims'])}",
        f"citations per claim given context        {t['cites'] / t['with_ctx']:.2f}"
        if t["with_ctx"]
        else "citations per claim given context  n/a",
        f"resolved, segment holds all names        {_pct(t['need_resolved_seg'], t['need'])}",
        f"over-citation (no missing name, got ctx) {_pct(t['noneed_ctx'], t['noneed'])}",
    ]
    if llm:
        rows[3:3] = [
            f"failed sessions {t['failed']}, broken replies {t['broken']}",
            f"citations with grounded quote (pre-filter) {_pct(t['grounded'], t['returned'])}",
            f"seconds per session {t['seconds'] / t['sessions']:.1f}",
            f"resolved, quote holds all names          {_pct(t['need_resolved_quote'], t['need'])}",
        ]
    return "\n".join(rows)


def review(
    cases_path: str, claims_path: str, context_path: str, sheet_path: str, out_path: str
) -> None:
    """Items of a review sheet with their context. The sheet is read, never written."""
    cases, entries, results = load_inputs(cases_path, claims_path, context_path)
    with open(sheet_path) as handle:
        blocks = re.split(r"^## ", handle.read(), flags=re.MULTILINE)[1:]
    lines = ["# Context returned for the review sheet items", ""]
    needless = 0
    unmatched = 0
    not_run = 0
    correct = 0
    for block in blocks:
        head, *body = block.splitlines()
        number, key, cited = head.split()[:3]
        number = number.rstrip(".")
        field = {
            m.group(1): m.group(2)
            for m in re.finditer(r"^- (\w+): (.*)$", "\n".join(body), re.MULTILINE)
        }
        if key not in cases:
            raise SystemExit(f"item {number}: {key} is not in these cases")
        text = {s["segment_id"]: s["text"] for s in cases[key]["segments"]}
        if " ".join(text.get(cited, "").split()) != " ".join(field["turn"].split()):
            raise SystemExit(f"item {number}: the sheet shows another text for {key} {cited}")
        ran = key in results and not results[key]["error"]
        not_run += not ran
        claims = entries[key]["claims"] if key in entries else []
        index = find_claim(claims, cited, field["claim"], field.get("quote", ""))
        found = index is not None
        unmatched += not found
        context = results[key]["context"] if ran else []
        got = [c for c in context if found and c["claim"] == index]
        if field.get("verdict", "").strip() == "correct":
            correct += 1
            needless += bool(got)
            continue
        lines += [
            f"## {number} {head.split(' ', 1)[1]}",
            f"- verdict: {field.get('verdict')}",
            f"- claim: {field['claim']}",
        ]
        if not found:
            lines.append("- (claim not in this run, or not distinguishable from another)")
        lines += [
            f"- context: {g['segment_id']}: {g['quote']}\n  - segment: {text[g['segment_id']]}"
            for g in got
        ]
        if not ran:
            lines.append("- (no context result for this session)")
        elif found and not got:
            lines.append("- context: none")
        lines.append("")
    lines.insert(
        2,
        f"`correct` items: {correct}; of them given context: {needless}. "
        f"Items of either kind not matched to exactly one claim: {unmatched}; "
        f"in sessions without a context result: {not_run}.\n",
    )
    with open(out_path, "w") as out:
        out.write("\n".join(lines))


if __name__ == "__main__":
    cmd, args = sys.argv[1], sys.argv[2:]
    if cmd == "run":
        run(args[0], args[1], args[2], args[3] if len(args) > 3 else None)
    elif cmd == "score":
        print(report(score(args[0], args[1], args[2]), True))
    elif cmd == "baseline":
        print(report(score(args[0], args[1], None), False))
    elif cmd == "review":
        review(*args[:5])
    else:
        raise SystemExit(__doc__)
