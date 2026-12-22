"""A hosted model endpoint: the extra request body, and failures that must not lose work."""

from __future__ import annotations

import json
import logging
from typing import Any, Self

import httpx
import pytest

from robbie_ai_worker import main
from robbie_ai_worker.extraction import (
    OpenAICompatibleChat,
    TemporaryModelError,
    extract,
    parse_claims,
    parse_extra_body,
)
from robbie_ai_worker.protocol import Job

PRIVACY = {"provider": {"zdr": True, "data_collection": "deny"}, "reasoning": {"effort": "none"}}
KEY = "sk-or-very-secret-key"
NOTE = "Ines moves to Porto in May."


def answer(status: int = 200, body: Any = None, **kwargs: Any) -> httpx.Response:
    if body is None:
        body = {"choices": [{"message": {"content": '{"title": "Porto"}'}}]}
    return httpx.Response(
        status, json=body, request=httpx.Request("POST", "http://model.test"), **kwargs
    )


class Endpoint:
    def __init__(self, *replies: httpx.Response | Exception) -> None:
        self.replies = list(replies)
        self.sent: list[dict[str, Any]] = []

    def post(self, url: str, **kwargs: Any) -> httpx.Response:
        self.sent.append(kwargs["json"])
        reply = self.replies.pop(0) if self.replies else answer()
        if isinstance(reply, Exception):
            raise reply
        return reply


def chat(monkeypatch: pytest.MonkeyPatch, endpoint: Endpoint, **kwargs: Any):
    monkeypatch.setattr(httpx, "post", endpoint.post)
    return OpenAICompatibleChat("http://model.test", "m", KEY, 1.0, **kwargs)


def test_every_request_carries_the_extra_body(monkeypatch: pytest.MonkeyPatch) -> None:
    endpoint = Endpoint()
    client = chat(monkeypatch, endpoint, extra_body=parse_extra_body(json.dumps(PRIVACY)))
    client.complete("system", "one")
    client.complete("system", "two")
    for sent in endpoint.sent:
        assert sent["provider"] == PRIVACY["provider"]
        assert sent["reasoning"] == PRIVACY["reasoning"]
        assert sent["model"] == "m"


@pytest.mark.parametrize("raw", [None, "", "  "])
def test_no_extra_body_is_none(raw: str | None) -> None:
    assert parse_extra_body(raw) == {}


@pytest.mark.parametrize(
    "raw",
    [
        "{not json",
        "[1]",
        '"zdr"',
        "null",
        '{"model": "x"}',
        '{"models": ["x"]}',
        '{"messages": []}',
        '{"response_format": {}}',
        '{"max_tokens": 1}',
    ],
)
def test_a_bad_extra_body_is_refused(raw: str) -> None:
    with pytest.raises(ValueError, match="ROBBIE_EXTRACTION_EXTRA_BODY"):
        parse_extra_body(raw)


def test_a_bad_extra_body_leaves_extraction_off(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("ROBBIE_EXTRACTION_ENDPOINT", "http://model.test")
    monkeypatch.setenv("ROBBIE_EXTRACTION_MODEL", "m")
    monkeypatch.setenv("ROBBIE_EXTRACTION_EXTRA_BODY", '{"provider": ')
    with caplog.at_level(logging.ERROR):
        assert main._build_extractor() is None
    assert "ROBBIE_EXTRACTION_EXTRA_BODY" in caplog.text

    monkeypatch.setenv("ROBBIE_EXTRACTION_EXTRA_BODY", json.dumps(PRIVACY))
    built = main._build_extractor()
    assert built is not None
    endpoint = Endpoint()
    monkeypatch.setattr(httpx, "post", endpoint.post)
    built.complete("system", "user")
    assert endpoint.sent[0]["provider"] == PRIVACY["provider"]


ECHO = f"provider says: {NOTE} {KEY}"


@pytest.mark.parametrize(
    "reply",
    [
        answer(429, {"error": ECHO}),
        answer(402, {"error": ECHO}),
        answer(401, {"error": ECHO}),
        answer(404, {"error": ECHO}),
        answer(503, {"error": ECHO}),
        httpx.ConnectError(ECHO),
        httpx.LocalProtocolError(f"Illegal header value b'Bearer {KEY}'"),
        httpx.ConnectTimeout(ECHO),
    ],
)
def test_a_temporary_failure_says_nothing_of_the_note_or_the_key(
    monkeypatch: pytest.MonkeyPatch, reply: httpx.Response | Exception
) -> None:
    client = chat(monkeypatch, Endpoint(reply))
    with pytest.raises(TemporaryModelError) as raised:
        client.complete("system", NOTE)
    assert NOTE not in str(raised.value)
    assert KEY not in str(raised.value)
    # Nor in what a traceback would print.
    assert raised.value.__cause__ is None
    assert raised.value.__context__ is None or raised.value.__suppress_context__


@pytest.mark.parametrize(
    "reply",
    [
        httpx.ReadTimeout(ECHO),
        httpx.ReadError(ECHO),
        httpx.RemoteProtocolError(ECHO),
        answer(200, {"error": {"code": 502, "message": ECHO}}),
        answer(200, {"error": {"code": 429, "message": ECHO}}),
        answer(200, {"choices": []}),
        answer(200, {"choices": [{"finish_reason": "error", "message": {"content": ECHO}}]}),
        httpx.Response(200, text=ECHO, request=httpx.Request("POST", "http://model.test")),
    ],
)
def test_a_failure_that_may_have_been_billed_is_a_counted_attempt(
    monkeypatch: pytest.MonkeyPatch, reply: httpx.Response | Exception
) -> None:
    client = chat(monkeypatch, Endpoint(reply))
    with pytest.raises(RuntimeError) as raised:
        client.complete("system", NOTE)
    assert not isinstance(raised.value, TemporaryModelError)
    assert NOTE not in str(raised.value)
    assert KEY not in str(raised.value)
    assert raised.value.__context__ is None or raised.value.__suppress_context__


@pytest.mark.parametrize("status", [400, 403, 413, 422])
def test_a_refusal_of_this_input_is_not_temporary(
    monkeypatch: pytest.MonkeyPatch, status: int
) -> None:
    client = chat(monkeypatch, Endpoint(answer(status, {"error": ECHO})))
    with pytest.raises(RuntimeError) as raised:
        client.complete("system", NOTE)
    assert not isinstance(raised.value, TemporaryModelError)
    assert NOTE not in str(raised.value)


def test_retry_after_is_read(monkeypatch: pytest.MonkeyPatch) -> None:
    client = chat(monkeypatch, Endpoint(answer(429, {}, headers={"retry-after": "240"})))
    with pytest.raises(TemporaryModelError) as raised:
        client.complete("system", "user")
    assert raised.value.retry_after == 240


def test_entities_that_fail_for_now_do_not_cost_the_claims(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    claims = json.dumps({"claims": [{"statement": NOTE, "segment_id": "s", "quote": NOTE}]})
    client = chat(
        monkeypatch,
        Endpoint(answer(200, {"choices": [{"message": {"content": claims}}]}), answer(429, {})),
    )
    result = extract(client, [{"segment_id": "s", "text": NOTE}])
    assert len(result["claims"]) == 1


def test_a_job_that_fails_for_now_is_kept_and_model_jobs_wait(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    client = chat(monkeypatch, Endpoint(answer(429, {"error": ECHO})))
    monkeypatch.setattr(main, "_extractor", client)
    monkeypatch.setitem(main.HANDLERS, "title_note", main.handle_title_note)
    monkeypatch.setitem(main.HANDLERS, "extract_claims", main.handle_extract_claims)
    monkeypatch.setattr(main, "_running", True)
    monkeypatch.setenv("ROBBIE_WORKER_CLIENT_ID", "id")
    monkeypatch.setenv("ROBBIE_WORKER_CLIENT_SECRET", "secret")
    monkeypatch.setenv("ROBBIE_WORKER_POLL_SECONDS", "0")
    now = [1000.0]
    monkeypatch.setattr(main.time, "monotonic", lambda: now[0])
    asked: list[list[str]] = []
    answers: list[str] = []
    job = Job(
        id="job-1", job_type="title_note", payload={"text": NOTE}, lease_until="2030-01-01T00:00Z"
    )

    class Server:
        def __init__(self, *_: Any) -> None: ...
        def __enter__(self) -> Self:
            return self

        def __exit__(self, *_: object) -> None: ...
        def authenticate(self) -> None: ...
        def register(self, *_: Any) -> str:
            return "worker-1"

        def heartbeat(self, *_: Any) -> None: ...

        def lease(self, request: Any) -> list[Job]:
            asked.append(request.capabilities)
            if len(asked) == 1:
                return [job]
            if len(asked) == 3:
                now[0] += 61
            if len(asked) == 4:
                main._stop()
            return []

        def complete(self, *_: Any) -> None:
            answers.append("complete")

        def fail(self, *_: Any) -> None:
            answers.append("fail")

    monkeypatch.setattr(main, "BrainClient", Server)
    with caplog.at_level(logging.INFO):
        main.run()

    # Neither completed nor failed: the lease runs out and the server hands it out again.
    assert answers == []
    model_jobs = {"extract_claims", "title_note"}
    assert model_jobs <= set(asked[0])
    assert not model_jobs & set(asked[1])
    assert "echo" in asked[1]
    assert model_jobs <= set(asked[3])
    assert NOTE not in caplog.text
    assert KEY not in caplog.text


@pytest.mark.parametrize(
    ("said", "kept"),
    [("fact", "fact"), (" Preference ", "preference"), ("commitment", None), ("plan", None)],
)
def test_a_claim_type_is_one_of_the_six_or_left_out(said: str, kept: str | None) -> None:
    reply = json.dumps(
        {"claims": [{"statement": NOTE, "segment_id": "s", "quote": NOTE, "claim_type": said}]}
    )
    [claim] = parse_claims(reply, {"s"})
    assert claim.get("claim_type") == kept
