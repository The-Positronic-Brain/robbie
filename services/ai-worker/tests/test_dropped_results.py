"""A result for a job that is gone (its note was deleted) is dropped quietly (ADR 0031)."""

import httpx
import pytest

from robbie_ai_worker.client import BrainClient
from robbie_ai_worker.protocol import JobFailure, JobResult


def client_answering(status: int) -> BrainClient:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/auth/token":
            return httpx.Response(200, json={"access_token": "t", "expires_in": 3600})
        return httpx.Response(status, json={"title": "no"})

    client = BrainClient("http://brain-api:8080", "worker", "secret")
    client._http = httpx.Client(
        base_url="http://brain-api:8080", transport=httpx.MockTransport(handler)
    )
    client.authenticate()
    return client


@pytest.mark.parametrize("status", [404, 409])
def test_an_answer_for_a_job_that_is_gone_is_dropped(status: int) -> None:
    client = client_answering(status)
    client.complete("job-1", JobResult(output={}))
    client.fail("job-1", JobFailure(error_code="handler_error", message="x"))


def test_another_refusal_is_still_an_error() -> None:
    client = client_answering(500)
    with pytest.raises(httpx.HTTPStatusError):
        client.complete("job-1", JobResult(output={}))
