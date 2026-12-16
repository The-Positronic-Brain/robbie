"""The worker's token outlives nothing, and the worker outlives its token.

A client-credentials token has a lifetime; this process runs for days. Before the retry below
existed, the first request after expiry got a 401 and so did every request after it, forever:
the container stayed up, kept polling, kept logging, and silently stopped doing any work. On a
real installation that looked like every voice note being stuck on "Transcribing" with nothing
anywhere saying why.
"""

from __future__ import annotations

import httpx
import pytest

from robbie_ai_worker.client import BrainClient
from robbie_ai_worker.protocol import JobLeaseRequest, WorkerRegistration


def client_with(handler) -> BrainClient:
    """A BrainClient whose transport is a function, so expiry can be scripted."""
    client = BrainClient("http://brain-api:8080", "worker", "secret")
    client._http = httpx.Client(
        base_url="http://brain-api:8080",
        transport=httpx.MockTransport(handler),
    )
    return client


def test_reauthenticates_once_when_the_token_has_expired() -> None:
    issued: list[str] = []
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/auth/token":
            issued.append(f"token-{len(issued) + 1}")
            return httpx.Response(200, json={"access_token": issued[-1]})
        seen.append(request.headers["Authorization"])
        # The first token has expired; the second is accepted.
        if request.headers["Authorization"] == "Bearer token-1":
            return httpx.Response(401, json={"title": "Unauthorized", "status": 401})
        return httpx.Response(200, json={"jobs": []})

    client = client_with(handler)
    client.authenticate()

    jobs = client.lease(JobLeaseRequest(worker_id="w-1", capabilities=["transcribe"]))

    assert jobs == []
    # Asked once, refused, re-authenticated, asked again — and the second attempt carried the
    # new token rather than repeating the dead one.
    assert seen == ["Bearer token-1", "Bearer token-2"]
    assert len(issued) == 2


def test_gives_up_after_one_refresh() -> None:
    """A 401 that survives a fresh token is a revoked credential, not an expiry (§7.5).

    Retrying it in a loop would turn an operator's misconfiguration into a denial of service
    against their own token endpoint.
    """
    tokens = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal tokens
        if request.url.path == "/v1/auth/token":
            tokens += 1
            return httpx.Response(200, json={"access_token": "always-refused"})
        return httpx.Response(401, json={"title": "Unauthorized", "status": 401})

    client = client_with(handler)
    client.authenticate()

    with pytest.raises(httpx.HTTPStatusError):
        client.lease(JobLeaseRequest(worker_id="w-1", capabilities=["transcribe"]))

    # One initial + exactly one refresh.
    assert tokens == 2


def test_a_healthy_token_is_not_refreshed() -> None:
    tokens = 0

    def handler(request: httpx.Request) -> httpx.Response:
        nonlocal tokens
        if request.url.path == "/v1/auth/token":
            tokens += 1
            return httpx.Response(200, json={"access_token": "good"})
        return httpx.Response(200, json={"worker_id": "w-1"})

    client = client_with(handler)
    client.authenticate()
    assert (
        client.register(
            WorkerRegistration(
                name="ai-worker", capabilities=["embed"], sensitivity_ceiling="internal"
            )
        )
        == "w-1"
    )

    # No extra round trip to the token endpoint on the happy path.
    assert tokens == 1
