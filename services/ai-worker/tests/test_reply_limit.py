"""A reply that never ends is bounded, and fails once with a reason somebody can act on."""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from robbie_ai_worker import main
from robbie_ai_worker.extraction import DEFAULT_MAX_TOKENS, OpenAICompatibleChat, extract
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
