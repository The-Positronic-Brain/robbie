"""evals/extraction/context_eval.py must never show one claim's context under another."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from typing import Any

import pytest

PATH = Path(__file__).resolve().parents[3] / "evals" / "extraction" / "context_eval.py"
spec = importlib.util.spec_from_file_location("context_eval", PATH)
assert spec is not None and spec.loader is not None
context_eval = importlib.util.module_from_spec(spec)
spec.loader.exec_module(context_eval)

MARCH, HARD = "she moved in March", "the move was hard"


def claim(quote: str, segment_id: str = "D1:2") -> dict[str, str]:
    return {"statement": "Ines moved.", "segment_id": segment_id, "quote": quote}


def test_the_quote_decides_between_claims_with_the_same_segment_and_statement() -> None:
    claims = [claim(MARCH), claim(HARD), claim("x", "D1:3")]
    assert context_eval.find_claim(claims, "D1:2", "Ines moved.", MARCH) == 0
    assert context_eval.find_claim(claims, "D1:2", "Ines moved.", HARD) == 1
    assert context_eval.find_claim(claims, "D1:3", "Ines moved.", "other wording") == 2


def test_claims_that_cannot_be_told_apart_match_nothing() -> None:
    twins = [claim(MARCH), claim(MARCH)]
    assert context_eval.find_claim(twins, "D1:2", "Ines moved.", MARCH) is None
    assert context_eval.find_claim(twins, "D1:2", "Ines stayed.", MARCH) is None


SEGMENTS = [
    {"segment_id": "D1:1", "text": "Lucia: Ines called today."},
    {"segment_id": "D1:2", "text": f"Lucia: {MARCH}, {HARD}"},
]
CLAIMS = [claim(MARCH), claim(HARD)]
CASE = {"key": "conv/D1", "segments": SEGMENTS}


def result(**changes: Any) -> dict[str, Any]:
    return {
        "key": "conv/D1",
        "made_from": context_eval.fingerprint(CASE, CLAIMS),
        "prompt_sha256": "p",
        "context": [{"claim": 1, "segment_id": "D1:1", "quote": "Ines called today"}],
        "stats": {},
        "error": None,
        "seconds": 1.0,
        **changes,
    }


def files(
    tmp_path: Path,
    cases: list[Any] | None = None,
    claims: list[Any] | None = None,
    context: list[Any] | None = None,
    turn: str = SEGMENTS[1]["text"],
) -> list[str]:
    item = (
        "## {}. conv/D1 D1:2\n- turn: {}\n- claim: Ines moved.\n- quote: {}\n- verdict: wrong\n\n"
    )
    entry = {"key": "conv/D1", "claims": CLAIMS, "error": None}
    contents = {
        "cases.json": json.dumps([CASE] if cases is None else cases),
        "claims.json": json.dumps([entry] if claims is None else claims),
        "context.json": json.dumps([result()] if context is None else context),
        "sheet.md": "# Sheet\n\n" + item.format(1, turn, MARCH) + item.format(2, turn, HARD),
    }
    for name, value in contents.items():
        (tmp_path / name).write_text(value)
    return [str(tmp_path / name) for name in [*contents, "out.md"]]


def test_review_shows_context_under_its_own_claim_only(tmp_path: Path) -> None:
    context_eval.review(*files(tmp_path))
    _, first, second = (tmp_path / "out.md").read_text().split("## ")
    assert "context: none" in first
    assert "Ines called today" in second


OTHER_TEXT = [{"key": "conv/D1", "segments": [SEGMENTS[0], {"segment_id": "D1:2", "text": "x"}]}]
SWAPPED = [{"key": "conv/D1", "claims": CLAIMS[::-1], "error": None}]
TWO_CASES = [CASE, {**CASE, "key": "conv/D2"}]
TWO_CLAIMS = [{"key": k, "claims": CLAIMS, "error": None} for k in ("conv/D1", "conv/D2")]


@pytest.mark.parametrize(
    ("inputs", "message"),
    [
        ({"claims": SWAPPED}, "other claims or other segments"),
        ({"cases": OTHER_TEXT}, "other claims or other segments"),
        ({"context": [result(made_from=None)]}, "other claims or other segments"),
        ({"context": [result(), result()]}, "appears twice"),
        ({"cases": [CASE, CASE]}, "appears twice"),
        ({"context": [result(key="conv/D9")]}, "session without claims"),
        ({"cases": []}, "cases do not have"),
        ({"cases": TWO_CASES}, "1 of 2 sessions are missing"),
        ({"claims": [], "context": []}, "1 of 1 sessions are missing"),
        ({"claims": [{"key": "conv/D1", "claims": [claim(MARCH, "D9:9")]}]}, "cites a segment"),
        (
            {
                "cases": TWO_CASES,
                "claims": TWO_CLAIMS,
                "context": [
                    result(),
                    result(
                        key="conv/D2",
                        made_from=context_eval.fingerprint(TWO_CASES[1], CLAIMS),
                        prompt_sha256="q",
                    ),
                ],
            },
            "different prompts",
        ),
    ],
)
def test_files_that_do_not_belong_together_are_refused(
    tmp_path: Path, inputs: dict[str, Any], message: str
) -> None:
    paths = files(tmp_path, **inputs)
    with pytest.raises(SystemExit, match=message):
        context_eval.review(*paths)
    with pytest.raises(SystemExit, match=message):
        context_eval.score(*paths[:3])


def test_a_sheet_that_shows_another_text_is_refused(tmp_path: Path) -> None:
    with pytest.raises(SystemExit, match="another text"):
        context_eval.review(*files(tmp_path, turn="Lucia: something else"))


def test_a_session_without_a_result_is_not_reported_as_needing_nothing(tmp_path: Path) -> None:
    context_eval.review(*files(tmp_path, context=[]))
    out = (tmp_path / "out.md").read_text()
    assert "context: none" not in out
    assert out.count("no context result for this session") == 2


def test_every_missing_session_is_named(tmp_path: Path) -> None:
    cases = [{**CASE, "key": f"conv/D{n}"} for n in range(1, 7)]
    with pytest.raises(SystemExit) as refused:
        context_eval.score(*files(tmp_path, cases=cases)[:3])
    assert all(f"conv/D{n}" in str(refused.value) for n in range(2, 7))
