"""A reply that never ends is bounded, and fails once with a reason somebody can act on."""

from __future__ import annotations

import json
import re
from typing import Any, Self

import httpx
import pytest

from robbie_ai_worker import main
from robbie_ai_worker.extraction import (
    CLAIMS_READ,
    DEFAULT_MAX_TOKENS,
    MAX_CLAIM_REQUESTS,
    SYSTEM_PROMPT,
    OpenAICompatibleChat,
    ReplyTruncatedError,
    build_user_message,
    extract,
    extract_claims,
)
from robbie_ai_worker.protocol import Job

SEGMENTS = [{"segment_id": "seg-1", "text": "The wings of Halcyon are being printed."}]
CLAIMS = json.dumps(
    {
        "claims": [
            {
                "statement": "The wings of Halcyon are being printed.",
                "segment_id": "seg-1",
                "quote": "wings of Halcyon are being printed",
            }
        ]
    }
)


class Endpoint:
    """Answers each request with the next reply and keeps what it was sent."""

    def __init__(self, *replies: tuple[str, str | None]) -> None:
        self.replies = list(replies)
        self.sent: list[dict[str, Any]] = []

    def post(self, url: str, **kwargs: Any) -> httpx.Response:
        self.sent.append(kwargs["json"])
        content, finish_reason = self.replies.pop(0)
        choice: dict[str, Any] = {"message": {"content": content}}
        if finish_reason is not None:
            choice["finish_reason"] = finish_reason
        return httpx.Response(200, json={"choices": [choice]}, request=httpx.Request("POST", url))


def chat(monkeypatch: pytest.MonkeyPatch, endpoint: Endpoint, **kwargs: Any):
    monkeypatch.setattr(httpx, "post", endpoint.post)
    return OpenAICompatibleChat("http://model.test", "m", None, 1.0, **kwargs)


def job(**payload: Any) -> Job:
    return Job(
        id="00000000-0000-0000-0000-000000000001",
        job_type="extract_claims",
        payload=payload,
        lease_until="2026-12-21T12:00:00Z",
    )


@pytest.mark.parametrize("finish_reason", ["stop", None])
def test_a_normal_reply_is_returned_as_it_came(monkeypatch, finish_reason):
    endpoint = Endpoint((CLAIMS, finish_reason))
    assert chat(monkeypatch, endpoint).complete("s", "u") == CLAIMS
    assert endpoint.sent[0]["max_tokens"] == DEFAULT_MAX_TOKENS
    assert endpoint.sent[0]["temperature"] == 0


def test_the_limit_can_be_set(monkeypatch):
    endpoint = Endpoint((CLAIMS, "stop"))
    chat(monkeypatch, endpoint, max_tokens=500).complete("s", "u")
    assert endpoint.sent[0]["max_tokens"] == 500


def test_a_cut_off_reply_fails_for_good_and_says_why(monkeypatch):
    endpoint = Endpoint(('{"claims": [{"statement": "again and again', "length"))
    monkeypatch.setattr(main, "_extractor", chat(monkeypatch, endpoint))
    with pytest.raises(main.PermanentJobError, match="cut off") as caught:
        main.handle_extract_claims(job(segments=SEGMENTS), None)
    assert caught.value.error_code == "model_reply_truncated"
    assert len(endpoint.sent) == 1


def test_a_cut_off_reply_fails_even_when_what_arrived_is_valid_json(monkeypatch):
    # Some servers close the object for a client that asked for JSON. The list is still partial.
    endpoint = Endpoint((CLAIMS, "length"))
    monkeypatch.setattr(main, "_extractor", chat(monkeypatch, endpoint))
    with pytest.raises(main.PermanentJobError):
        main.handle_extract_claims(job(segments=SEGMENTS), None)


def test_a_runaway_entity_reply_does_not_cost_the_claims(monkeypatch):
    endpoint = Endpoint((CLAIMS, "stop"), ('{"entities": [', "length"))
    result = extract(chat(monkeypatch, endpoint), SEGMENTS)
    assert len(result["claims"]) == 1
    assert result["entities"] == []


def test_prose_keeps_its_own_code(monkeypatch):
    endpoint = Endpoint(("Sure! Here are the claims.", "stop"))
    monkeypatch.setattr(main, "_extractor", chat(monkeypatch, endpoint))
    with pytest.raises(main.PermanentJobError) as caught:
        main.handle_extract_claims(job(segments=SEGMENTS), None)
    assert caught.value.error_code == "unparseable_model_reply"


# --- A long note is asked for in parts ------------------------------------------------------------


def note(count: int) -> list[dict[str, str]]:
    return [
        {"segment_id": f"seg-{n}", "text": f"Part {n} of Halcyon weighs {n} grams."}
        for n in range(count)
    ]


class Model:
    """Says ``per_segment`` things about each segment, and is cut off when that is too many."""

    def __init__(self, fits: int, per_segment: int = 1, same: str | None = None) -> None:
        self.fits, self.per_segment, self.same = fits, per_segment, same
        self.asked: list[list[str]] = []

    def complete(self, system: str, user: str) -> str:
        if system != SYSTEM_PROMPT:
            return '{"entities": [{"name": "Halcyon", "kind": "project"}]}'
        ids = re.findall(r'<segment id="([^"]+)"', user)
        self.asked.append(ids)
        if len(ids) > self.fits:
            raise ReplyTruncatedError("the reply was cut off at the 8192-token limit")
        claims = [
            {"statement": f"{i} says {k}", "segment_id": i, "quote": f"Part {i[4:]} of Halcyon"}
            for i in ids
            for k in range(self.per_segment)
        ]
        if self.same:
            claims.insert(0, {"statement": self.same, "segment_id": ids[0], "quote": "of Halcyon"})
        return json.dumps({"claims": claims})


def test_a_note_that_fits_sends_exactly_the_request_it_always_did(monkeypatch):
    endpoint = Endpoint((CLAIMS, "stop"), ('{"entities": []}', "stop"))
    extract(chat(monkeypatch, endpoint), SEGMENTS)
    assert endpoint.sent[0] == {
        "model": "m",
        "temperature": 0,
        "max_tokens": DEFAULT_MAX_TOKENS,
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": build_user_message(SEGMENTS)},
        ],
    }
    assert len(endpoint.sent) == 2


def test_a_long_note_is_halved_until_it_fits_and_keeps_its_order(monkeypatch):
    segments = note(8)
    model = Model(fits=2)
    result = extract(model, segments)
    ids = [s["segment_id"] for s in segments]
    assert model.asked == [ids, ids[:4], ids[:2], ids[2:4], ids[4:], ids[4:6], ids[6:]]
    assert [c["segment_id"] for c in result["claims"]] == ids
    assert all(c["quote"] == f"Part {c['segment_id'][4:]} of Halcyon" for c in result["claims"])
    assert result["entities"] == [{"name": "Halcyon", "kind": "project"}]


def test_the_halves_have_about_as_much_text():
    segments = note(5)
    segments[0]["text"] *= 40
    model = Model(fits=4)
    extract_claims(model, segments)
    assert [len(ids) for ids in model.asked] == [5, 1, 4]


def test_a_claim_cannot_cite_a_segment_of_another_part():
    class Confused(Model):
        def complete(self, system: str, user: str) -> str:
            reply = super().complete(system, user)
            return reply.replace('"segment_id": "seg-3"', '"segment_id": "seg-0"')

    claims = extract_claims(Confused(fits=2), note(4))
    assert [c["segment_id"] for c in claims] == ["seg-0", "seg-1", "seg-2"]


def test_the_end_of_a_long_note_is_heard_too():
    # The server reads the first 25; one after the other, the last parts would never be among them.
    claims = extract_claims(Model(fits=2, per_segment=10), note(8))
    read = [c["segment_id"] for c in claims[:CLAIMS_READ]]
    assert {"seg-0", "seg-2", "seg-4", "seg-6"} <= set(read)
    assert read == sorted(read)
    assert len(claims) == 50


def test_a_repetition_between_parts_gives_way_and_is_left_to_the_server():
    claims = extract_claims(Model(fits=2, same="Halcyon flies."), note(4))
    assert [c["statement"] for c in claims] == [
        "Halcyon flies.",
        "seg-0 says 0",
        "seg-1 says 0",
        "seg-2 says 0",
        "seg-3 says 0",
        "Halcyon flies.",
    ]
    assert claims[-1]["segment_id"] == "seg-2"


@pytest.mark.parametrize("count", [1, 2, 7, 64])
def test_a_model_that_never_stops_costs_a_bounded_number_of_requests(count):
    model = Model(fits=0)
    with pytest.raises(ReplyTruncatedError, match=f"of {count} segments, after"):
        extract_claims(model, note(count))
    assert len(model.asked) <= MAX_CLAIM_REQUESTS


def test_no_request_is_started_that_could_outlast_the_lease():
    model = Model(fits=2)
    with pytest.raises(ReplyTruncatedError, match="ran out of time"):
        extract_claims(model, note(8), may_call=lambda: len(model.asked) < 3)
    assert len(model.asked) == 3
    # Claims that are already there are not lost for want of time to name their entities.
    assert extract(Model(fits=8), note(2), may_call=lambda: False)["entities"] == []


@pytest.mark.parametrize(("timeout", "seconds"), [(5, 300), (120, 1110), (900, 3600)])
def test_the_lease_covers_every_request_a_job_may_make(monkeypatch, timeout, seconds):
    monkeypatch.setattr(main, "_extractor", OpenAICompatibleChat("http://m", "m", None, timeout))
    now = 1000.0
    monkeypatch.setattr(main.time, "monotonic", lambda: now)
    assert main._lease_seconds() == seconds
    may_call = main._time_for_requests(timeout)
    now = 1000.0 + seconds - main.LEASE_MARGIN_SECONDS - timeout
    assert may_call()
    now += 1
    assert not may_call()


def test_a_worker_without_a_model_leases_as_before(monkeypatch):
    monkeypatch.setattr(main, "_extractor", None)
    assert main._lease_seconds() == 300


@pytest.mark.parametrize("fits", [8, 2, 0])
def test_every_part_comes_from_the_leased_job_and_ends_in_one_answer(monkeypatch, fits):
    """The server knows which text a result was made from by the job it answers. So the parts must
    all come from that job's payload, and there must be one answer for it, whole or none."""
    segments = note(8)
    leased = job(evidence_id="note-1", text_version=3, segments=segments)
    model = Model(fits=fits)
    model.timeout = 1.0
    monkeypatch.setitem(main.HANDLERS, "extract_claims", main.handle_extract_claims)
    monkeypatch.setattr(main, "_extractor", model)
    monkeypatch.setattr(main, "_running", True)
    monkeypatch.setattr(main.signal, "signal", lambda *_: None)
    monkeypatch.setenv("ROBBIE_WORKER_CLIENT_ID", "worker")
    monkeypatch.setenv("ROBBIE_WORKER_CLIENT_SECRET", "secret")
    answers: list[tuple[str, str, Any]] = []

    class Server:
        def __init__(self, *_: Any) -> None: ...
        def __enter__(self) -> Self:
            return self

        def __exit__(self, *_: object) -> None: ...
        def authenticate(self) -> None: ...
        def register(self, *_: Any) -> str:
            return "worker-1"

        def lease(self, *_: Any, **__: Any) -> list[Job]:
            main._stop()
            return [leased]

        def complete(self, job_id: str, result: Any) -> None:
            answers.append(("complete", job_id, result))

        def fail(self, job_id: str, failure: Any) -> None:
            answers.append(("fail", job_id, failure))

    monkeypatch.setattr(main, "BrainClient", Server)
    main.run()

    [(kind, job_id, body)] = answers
    assert job_id == leased.id
    asked = {segment for part in model.asked for segment in part}
    assert asked == {s["segment_id"] for s in segments}
    if fits == 0:
        assert (kind, body.error_code, body.retryable) == ("fail", "model_reply_truncated", False)
    else:
        assert kind == "complete"
        assert [c["segment_id"] for c in body.output["claims"]] == [
            s["segment_id"] for s in segments
        ]
