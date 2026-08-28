"""Typed job protocol for compute workers (spec §15.3).

These models are the contract between the Brain Server and any compute worker. They are
Pydantic models rather than dicts because §3.4 requires that model output is validated
against a schema before it can influence anything: a worker that returns a shape the server
did not expect must fail loudly at the boundary, not halfway through a database write.
"""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, Field


class WorkerRegistration(BaseModel):
    """POST /v1/workers/register — what a worker announces about itself (spec §15.1)."""

    name: str
    #: What this worker can do. The server routes jobs by capability, so this is the whole
    #: basis of placement decisions (§15.2).
    capabilities: list[str]
    #: Highest sensitivity this worker may process (§15.2). A worker running on a personal
    #: RTX machine may accept 'secret'; a shared cloud endpoint must not.
    sensitivity_ceiling: Literal["public", "internal", "confidential", "secret"] = "internal"
    version: str = "0.1.0"


class JobLeaseRequest(BaseModel):
    """POST /v1/workers/jobs/lease."""

    worker_id: str
    capabilities: list[str]
    max_jobs: int = Field(default=1, ge=1, le=10)
    lease_seconds: int = Field(default=300, ge=30, le=3600)


class Job(BaseModel):
    """A leased unit of work.

    Note what is absent: no organization_id, no space_id, no database credentials, no
    evidence ids the worker did not ask for. Spec §2.5 — "El worker no recibe credenciales de
    PostgreSQL y no modifica el estado cognitivo directamente. Alquila jobs de alcance
    limitado, devuelve resultados tipados y el Brain Server decide si los acepta."

    The payload is the minimum needed to do the work, plus short-lived URLs for any bytes.
    """

    id: str
    job_type: str
    payload: dict[str, Any]
    #: Pre-signed, expiring URLs for input artifacts. The worker cannot enumerate storage.
    input_urls: dict[str, str] = Field(default_factory=dict)
    lease_until: datetime
    attempt: int = 1


class JobResult(BaseModel):
    """POST /v1/workers/jobs/{id}/complete.

    A result is a *proposal* (§3.4, §11.3). The Brain Server validates it against the schema
    for the job type and decides whether to accept, mark tentative, or ask for review. The
    worker's confidence is an input to that decision, never the decision itself.
    """

    output: dict[str, Any]
    #: Provenance the server records so any derived claim can be traced (§11.3).
    model_id: str | None = None
    prompt_version: str | None = None
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    duration_ms: int | None = None


class JobFailure(BaseModel):
    """POST /v1/workers/jobs/{id}/fail."""

    error_code: str
    message: str
    #: False for permanent failures (bad input, unsupported format), so the server can
    #: dead-letter immediately instead of burning the retry budget (§15.4).
    retryable: bool = True
