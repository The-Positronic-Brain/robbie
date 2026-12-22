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
from typing import Any, Self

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

    def _send(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        """One request, re-authenticating once if the token has expired.

        A client-credentials token has a lifetime and this process outlives it. Without this,
        the first request after expiry gets a 401 and every request after that gets the same
        401 forever: the worker stays up, keeps logging, keeps polling, and silently stops doing
        any work at all. Transcription simply never happens again and nothing says so.

        Retried exactly once. A 401 that survives a fresh token is not an expiry — it is a
        revoked or misconfigured credential (§7.5), and hammering the token endpoint would turn
        an operator's mistake into a denial of service against their own server.
        """
        response = self._http.request(method, path, headers=self._headers(), **kwargs)
        if response.status_code == 401:
            self.authenticate()
            response = self._http.request(method, path, headers=self._headers(), **kwargs)
        return response

    # -- protocol ----------------------------------------------------------

    def register(self, registration: WorkerRegistration) -> str:
        response = self._send(
            "POST",
            "/v1/workers/register",
            json=registration.model_dump(mode="json"),
        )
        response.raise_for_status()
        return str(response.json()["worker_id"])

    def heartbeat(self, worker_id: str) -> None:
        """Keeps leases alive. A worker that stops beating has its jobs reclaimed (§15.4)."""
        response = self._send(
            "POST",
            "/v1/workers/heartbeat",
            json={"worker_id": worker_id},
        )
        response.raise_for_status()

    def lease(self, request: JobLeaseRequest) -> list[Job]:
        response = self._send(
            "POST",
            "/v1/workers/jobs/lease",
            json=request.model_dump(mode="json"),
        )
        response.raise_for_status()
        # Validated on arrival: an unexpected shape is a protocol error, and finding out here
        # is far better than finding out inside a handler.
        return [Job.model_validate(item) for item in response.json().get("jobs", [])]

    def complete(self, job_id: str, result: JobResult) -> None:
        response = self._send(
            "POST",
            f"/v1/workers/jobs/{job_id}/complete",
            json=result.model_dump(mode="json"),
        )
        self._unless_dropped(job_id, response)

    def fail(self, job_id: str, failure: JobFailure) -> None:
        response = self._send(
            "POST",
            f"/v1/workers/jobs/{job_id}/fail",
            json=failure.model_dump(mode="json"),
        )
        self._unless_dropped(job_id, response)

    def _unless_dropped(self, job_id: str, response: httpx.Response) -> None:
        """An answer for a job that is no longer this worker's is dropped, not an error.

        The note it was about may have been deleted (ADR 0031), or the lease passed on. There
        is nothing to retry and nothing to report.
        """
        if response.status_code in (404, 409):
            logger.info("job_id=%s is no longer held; its result was dropped", job_id)
            return
        response.raise_for_status()

    def fetch_input(self, url: str) -> bytes:
        """Download one input artifact of a leased job.

        Inputs live on the Brain Server, and the worker reaches them with the bearer token it
        already holds — not with a credential embedded in the URL. A pre-signed URL would put a
        secret into every proxy log and access line between here and there, and it would keep
        working after the lease it belonged to had been reclaimed. The endpoint re-checks the
        lease on every request instead.

        The token is attached only when the URL resolves onto the signed-in server. A job
        payload is data, and data that can retarget a credentialed client at a host of its
        choosing is how a compromised queue entry becomes a leaked token.
        """
        resolved = httpx.URL(self._base_url).join(url)
        base = httpx.URL(self._base_url)
        same_origin = (resolved.scheme, resolved.host, resolved.port) == (
            base.scheme,
            base.host,
            base.port,
        )

        def get() -> httpx.Response:
            headers = self._headers() if same_origin else {}
            return httpx.get(resolved, headers=headers, timeout=120.0, follow_redirects=False)

        response = get()
        # The same one-shot refresh the protocol calls get. A token that expires between leasing
        # a job and downloading its audio would otherwise fail the job — and it is a long-running
        # transcription that leaves the widest window for that to happen in.
        if response.status_code == 401 and same_origin:
            self.authenticate()
            response = get()
        response.raise_for_status()
        return response.content

    def close(self) -> None:
        self._http.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()
