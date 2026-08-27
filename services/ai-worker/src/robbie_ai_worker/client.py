"""HTTP client implementing the worker side of spec §15.3.

The lifecycle is: authenticate as a service principal → announce capabilities → lease a job →
execute → return a typed result → delete temporaries.

Everything here is deliberately narrow. This process is OUTSIDE the Brain Server's trust
boundary: it holds no database credentials, cannot enumerate work it was not given, and
cannot write cognitive state. Those are properties of what it is *unable* to do, so the
client exposes no method that would let a handler reach further.
"""

from __future__ import annotations

import logging
from typing import Any

import httpx

from .protocol import Job, JobFailure, JobLeaseRequest, JobResult, WorkerRegistration

logger = logging.getLogger("robbie.ai_worker")


class BrainClient:
    """Talks to the five /v1/workers/* endpoints and nothing else."""

    def __init__(
        self,
        base_url: str,
        client_id: str,
        client_secret: str,
        *,
        timeout: float = 30.0,
    ) -> None:
        self._base_url = base_url.rstrip("/")
        self._client_id = client_id
        self._client_secret = client_secret
        self._token: str | None = None
        self._http = httpx.Client(base_url=self._base_url, timeout=timeout)

    # -- authentication ----------------------------------------------------

    def authenticate(self) -> None:
        """Client-credentials grant (spec §7.5).

        A service principal, never a reused human session — so a compromised worker cannot
        act as the person whose capture it was processing.
        """
        response = self._http.post(
            "/v1/auth/token",
            json={
                "grant_type": "client_credentials",
                "client_id": self._client_id,
                "client_secret": self._client_secret,
            },
        )
        response.raise_for_status()
        self._token = response.json()["access_token"]

    def _headers(self) -> dict[str, str]:
        if not self._token:
            raise RuntimeError("authenticate() must be called before any request")
        return {"Authorization": f"Bearer {self._token}"}

    # -- protocol ----------------------------------------------------------

    def register(self, registration: WorkerRegistration) -> str:
        response = self._http.post(
            "/v1/workers/register",
            json=registration.model_dump(mode="json"),
            headers=self._headers(),
        )
        response.raise_for_status()
        return str(response.json()["worker_id"])

    def heartbeat(self, worker_id: str) -> None:
        """Keeps leases alive. A worker that stops beating has its jobs reclaimed (§15.4)."""
        response = self._http.post(
            "/v1/workers/heartbeat",
            json={"worker_id": worker_id},
            headers=self._headers(),
        )
        response.raise_for_status()

    def lease(self, request: JobLeaseRequest) -> list[Job]:
        response = self._http.post(
            "/v1/workers/jobs/lease",
            json=request.model_dump(mode="json"),
            headers=self._headers(),
        )
        response.raise_for_status()
        # Validated on arrival: an unexpected shape is a protocol error, and finding out here
        # is far better than finding out inside a handler.
        return [Job.model_validate(item) for item in response.json().get("jobs", [])]

    def complete(self, job_id: str, result: JobResult) -> None:
        response = self._http.post(
            f"/v1/workers/jobs/{job_id}/complete",
            json=result.model_dump(mode="json"),
            headers=self._headers(),
        )
        response.raise_for_status()

    def fail(self, job_id: str, failure: JobFailure) -> None:
        response = self._http.post(
            f"/v1/workers/jobs/{job_id}/fail",
            json=failure.model_dump(mode="json"),
            headers=self._headers(),
        )
        response.raise_for_status()

    def fetch_input(self, url: str) -> bytes:
        """Downloads one pre-signed input. Absolute URL, expiring, issued with the job."""
        response = httpx.get(url, timeout=120.0)
        response.raise_for_status()
        return response.content

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> BrainClient:
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()
