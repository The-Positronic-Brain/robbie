"""Compute worker entrypoint (spec §2.5, §15.3).

Status: the protocol boundary only. There is no model inference here yet — transcription,
OCR, embeddings and extraction arrive in Fase 3, each as a handler registered below.

Building the boundary first is deliberate. The rule that matters most about this process is
what it *cannot* do: it holds no PostgreSQL credentials, receives only the payload of the job
it leased, and returns proposals the Brain Server is free to reject (§3.4). Establishing that
shape before any model code exists means the constraint is structural rather than something
to be remembered later, when a library's example wants a database URL.

Run:  ROBBIE_API_URL=... ROBBIE_WORKER_CLIENT_ID=... ROBBIE_WORKER_CLIENT_SECRET=... \
      python -m robbie_ai_worker.main
"""

from __future__ import annotations

import logging
import os
import signal
import time
from collections.abc import Callable

from .client import BrainClient
from .protocol import Job, JobFailure, JobLeaseRequest, JobResult, WorkerRegistration

logger = logging.getLogger("robbie.ai_worker")

JobHandler = Callable[[Job], JobResult]

#: Fase 3 registers transcribe / ocr / embed / extract here. `echo` exists so the protocol is
#: exercisable end to end today.
HANDLERS: dict[str, JobHandler] = {}


def handle_echo(job: Job) -> JobResult:
    """Returns its input. Proves lease → execute → complete without any model."""
    return JobResult(output={"echo": job.payload}, duration_ms=0)


HANDLERS["echo"] = handle_echo

_running = True


def _stop(*_: object) -> None:
    global _running
    _running = False
    logger.info("shutdown requested")


def run() -> None:
    logging.basicConfig(
        level=os.environ.get("ROBBIE_LOG_LEVEL", "INFO").upper(),
        # IDs, never payloads (spec §24).
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )

    base_url = os.environ.get("ROBBIE_API_URL", "http://localhost:8080")
    client_id = os.environ.get("ROBBIE_WORKER_CLIENT_ID")
    client_secret = os.environ.get("ROBBIE_WORKER_CLIENT_SECRET")

    if not client_id or not client_secret:
        raise SystemExit(
            "ROBBIE_WORKER_CLIENT_ID and ROBBIE_WORKER_CLIENT_SECRET are required. "
            "A compute worker authenticates as a service principal (spec §7.5)."
        )

    signal.signal(signal.SIGINT, _stop)
    signal.signal(signal.SIGTERM, _stop)

    poll_seconds = float(os.environ.get("ROBBIE_WORKER_POLL_SECONDS", "2"))
    capabilities = sorted(HANDLERS)

    with BrainClient(base_url, client_id, client_secret) as client:
        client.authenticate()
        worker_id = client.register(
            WorkerRegistration(
                name=os.environ.get("ROBBIE_WORKER_NAME", "ai-worker"),
                capabilities=capabilities,
                sensitivity_ceiling=os.environ.get(  # type: ignore[arg-type]
                    "ROBBIE_WORKER_SENSITIVITY_CEILING", "internal"
                ),
            )
        )
        logger.info("registered worker_id=%s capabilities=%s", worker_id, capabilities)

        while _running:
            try:
                jobs = client.lease(JobLeaseRequest(capabilities=capabilities))
            except Exception:
                logger.exception("lease failed; retrying")
                time.sleep(poll_seconds)
                continue

            if not jobs:
                client.heartbeat(worker_id)
                time.sleep(poll_seconds)
                continue

            for job in jobs:
                handler = HANDLERS.get(job.job_type)
                if handler is None:
                    # Permanent: another worker may handle it, this one never will.
                    client.fail(
                        job.id,
                        JobFailure(
                            error_code="unsupported_job_type",
                            message=f"no handler for {job.job_type}",
                            retryable=False,
                        ),
                    )
                    continue

                started = time.monotonic()
                try:
                    result = handler(job)
                    result.duration_ms = int((time.monotonic() - started) * 1000)
                    client.complete(job.id, result)
                    logger.info("job_id=%s job_type=%s completed", job.id, job.job_type)
                except Exception as error:
                    logger.exception("job_id=%s failed", job.id)
                    client.fail(
                        job.id,
                        JobFailure(
                            error_code="handler_error",
                            message=str(error)[:2000],
                            retryable=True,
                        ),
                    )

    logger.info("worker stopped")


if __name__ == "__main__":
    run()
