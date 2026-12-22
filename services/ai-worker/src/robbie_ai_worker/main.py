"""Compute worker entrypoint (spec §2.5, §15.3).

Three handlers: ``echo`` proves the protocol, ``embed`` produces vectors (§11.2 step 8), and
``transcribe`` turns audio into a tentative transcript (§18). OCR and structured extraction
join them the same way. A handler is registered only when the worker can actually run it, so
``capabilities`` describes this machine rather than this codebase — an installation without
the transcription extra never announces ``transcribe``, and §15.2 routes audio elsewhere.

Building the boundary first was deliberate. The rule that matters most about this process is
what it *cannot* do: it holds no PostgreSQL credentials, receives only the payload of the job
it leased, and returns proposals the Brain Server is free to reject (§3.4). Establishing that
shape before any model code exists means the constraint is structural rather than something
to be remembered later, when a library's example wants a database URL.

Run:  ROBBIE_API_URL=... ROBBIE_WORKER_CLIENT_ID=... ROBBIE_WORKER_CLIENT_SECRET=... \
      python -m robbie_ai_worker.main
"""

from __future__ import annotations

import logging
import math
import os
import signal
import tempfile
import time
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from pathlib import Path

from .client import BrainClient
from .embeddings import build_provider
from .extraction import (
    DEFAULT_MAX_TOKENS,
    ENTITY_PROMPT_VERSION,
    MAX_CLAIM_REQUESTS,
    PROMPT_VERSION,
    OpenAICompatibleChat,
    ReplyTruncatedError,
    TemporaryModelError,
    extract,
    extract_entities,
    parse_extra_body,
)
from .protocol import Job, JobFailure, JobLeaseRequest, JobResult, WorkerRegistration
from .titles import TITLE_PROMPT_VERSION, title_note
from .transcription import (
    Transcript,
    assign_speakers,
    build_diarizer,
    build_transcription_provider,
    decode_to_wav,
    relabel_speakers,
)

logger = logging.getLogger("robbie.ai_worker")

#: What the protocol leases for by default, and the most it allows.
DEFAULT_LEASE_SECONDS = 300
MAX_LEASE_SECONDS = 3600
#: Left over for leasing the job and handing in its result.
LEASE_MARGIN_SECONDS = 30

#: How long a CPU run of diarization is taken to need: a generous multiple of the recording,
#: and the time to move the model. Used only when the GPU was meant to do it.
CPU_DIARIZATION_PER_AUDIO_SECOND = 4
CPU_DIARIZATION_SETUP_SECONDS = 60

#: Handlers receive the client because some jobs carry bytes rather than a payload: an
#: ``input_urls`` entry is a pre-signed, expiring URL, and fetching it is the only reaching
#: out a handler may do.
JobHandler = Callable[[Job, BrainClient], JobResult]

#: OCR and structured extraction join these in later phases.
HANDLERS: dict[str, JobHandler] = {}

#: Built once at import: every provider that loads a model would otherwise pay that cost per
#: job, and for a Whisper model that dominates the runtime by an order of magnitude.
_provider = build_provider()


def _optional(what: str, build: Callable[[], object | None]) -> object | None:
    """Build a provider, or announce that this machine does not have one.

    A model that will not load must not take the process with it. It used to: these are
    module-level, so a device name CTranslate2 did not recognise raised during import and the
    container crash-looped — taking `echo` and `embed` down with it, neither of which has any
    use for a GPU.

    §15.2 already has the right answer: "capabilities describe this machine rather than this
    codebase". A worker that cannot transcribe does not announce `transcribe`, the server routes
    audio elsewhere or leaves it queued, and everything else this process can do keeps working.
    The reason is logged at ERROR because it is one — just not a fatal one.
    """
    try:
        return build()
    except Exception:
        logger.exception(
            "%s is configured but could not be started; this worker will not announce it", what
        )
        return None


_transcriber = _optional("transcription", build_transcription_provider)
_diarizer = _optional("diarization", build_diarizer)


class PermanentJobError(Exception):
    """A failure retrying cannot fix — unreadable audio, a capability this worker lacks.

    Distinguished from every other exception because §15.4 gives each job a retry budget, and
    spending it re-decoding a file that will never decode delays real work and buries the
    reason in the third identical log line.
    """

    def __init__(self, error_code: str, message: str) -> None:
        super().__init__(message)
        self.error_code = error_code


def handle_echo(job: Job, _client: BrainClient) -> JobResult:
    """Returns its input. Proves lease → execute → complete without any model."""
    return JobResult(output={"echo": job.payload}, duration_ms=0)


def handle_embed(job: Job, _client: BrainClient) -> JobResult:
    """Embed the segments in this job (spec §11.2 step 8).

    The job carries segment ids and their text and nothing else — no space, no evidence, no
    way to ask for more. The server validates the shape, the dimensionality and that every
    returned id was actually part of this job before it writes anything (§19.3).
    """
    segments = job.payload.get("segments", [])
    if not segments:
        raise ValueError("embed job carried no segments")

    expected_dimensions = int(job.payload.get("dimensions", _provider.dimensions))
    if expected_dimensions != _provider.dimensions:
        # Fail loudly rather than return vectors the server will reject one at a time.
        raise ValueError(
            f"job expects {expected_dimensions}-dimensional vectors but "
            f"{_provider.model_id} produces {_provider.dimensions}"
        )

    vectors = _provider.embed([segment["text"] for segment in segments])
    return JobResult(
        output={
            "embeddings": [
                {"segment_id": segment["segment_id"], "vector": vector}
                for segment, vector in zip(segments, vectors)
            ]
        },
        model_id=_provider.model_id,
    )


def _fits_on_cpu(job: Job, audio_seconds: float | None) -> bool:
    """Whether a CPU run would end, with margin, inside what is left of the job's lease."""
    if audio_seconds is None:
        return False
    needed = CPU_DIARIZATION_SETUP_SECONDS + audio_seconds * CPU_DIARIZATION_PER_AUDIO_SECOND
    left = (job.lease_until - datetime.now(UTC)).total_seconds() - LEASE_MARGIN_SECONDS
    return needed <= left


def handle_transcribe(job: Job, client: BrainClient) -> JobResult:
    """Audio to a tentative transcript (spec §18, §11.2).

    The job carries a pre-signed URL and a few hints. It does not carry the evidence id, the
    space, or anything else that would let this process ask a second question — §2.5, and the
    reason the worker protocol has ``input_urls`` at all.

    The audio is decoded once, transcribed, optionally diarized, and deleted. Deletion is the
    point of the temporary directory rather than a tidy-up: a compute worker may be running on
    a machine the recording's owner has never seen, and §17.1 does not put audio on the list of
    things a client may keep, let alone a worker.

    Everything returned is a proposal (§3.4). The transcript is *tentative* until the Brain
    Server accepts it, the per-segment confidence is the decoder's own and never a verdict,
    and the speakers are anonymous — establishing that two voices differ is not the same as
    knowing whose they are.
    """
    if _transcriber is None:  # pragma: no cover - handler is not registered in that case
        raise PermanentJobError("transcription_unavailable", "this worker cannot transcribe")

    url = job.input_urls.get("audio")
    if not url:
        raise PermanentJobError(
            "missing_input", "transcribe job carried no 'audio' entry in input_urls"
        )

    payload = job.payload
    diarize = bool(payload.get("diarize", False))
    # Asked for speaker labels, and this worker has no diarizer.
    #
    # This used to be a permanent failure, on the theory that the server would route the retry
    # to a worker that had one — but there is no second worker, and nothing implemented that
    # routing. What actually happened is that ticking "more than one person" destroyed the
    # transcript: the note came back `failed` with no words at all, because an optional
    # enhancement was unconfigured.
    #
    # The job's `required_capability` is `transcribe`, and this worker announced `transcribe`
    # (§15.2). It can do what it was asked to do. So it does it, without labels, and says so —
    # the words are the artefact worth protecting, and the absence is reported rather than
    # quietly passed off as a one-voice recording.
    diarization_unavailable = diarize and _diarizer is None
    if diarization_unavailable:
        logger.warning(
            "job %s asked for speaker labels; ROBBIE_DIARIZATION_PROVIDER is not configured, "
            "so the transcript is returned without them",
            job.id,
        )

    with tempfile.TemporaryDirectory(prefix="robbie-audio-") as scratch:
        source = Path(scratch) / "input"
        source.write_bytes(client.fetch_input(url))

        try:
            audio = decode_to_wav(source, Path(scratch) / "audio.wav")
        except Exception as error:
            # A file that will not decode now will not decode on the third attempt either.
            raise PermanentJobError("undecodable_audio", str(error)[:500]) from error

        transcript = _transcriber.transcribe(audio, language=payload.get("language"))

        model_id = _transcriber.model_id
        turns = None
        if diarize and _diarizer is not None:
            try:
                turns = _diarizer.diarize(
                    audio,
                    min_speakers=payload.get("min_speakers"),
                    max_speakers=payload.get("max_speakers"),
                    may_use_cpu=lambda: _fits_on_cpu(job, transcript.duration_seconds),
                )
            # Whatever went wrong, the words are already there.
            except Exception:
                logger.exception("job %s: returning the transcript without speakers", job.id)
                diarization_unavailable = True
        if turns is not None:
            transcript.segments = relabel_speakers(assign_speakers(transcript.segments, turns))
            # Both models are named, because a later correction needs to know which one to
            # doubt (§11.3).
            model_id = f"{model_id}+{_diarizer.model_id}"

    # Word timings are always computed — assign_speakers needs them — but they multiply the
    # size of the result by an order of magnitude, so they travel only when asked for.
    include_words = bool(payload.get("include_words", False))
    segments = [
        segment.model_dump(exclude_none=True, exclude=set() if include_words else {"words"})
        for segment in transcript.segments
    ]

    return JobResult(
        output={
            "language": transcript.language,
            "language_confidence": transcript.language_confidence,
            "duration_seconds": transcript.duration_seconds,
            "speaker_count": transcript.speaker_count,
            "text": transcript.text,
            "segments": segments,
            # Only when it is true. An absent field is the normal case, and a `false` on every
            # undiarized note would say something about diarization that was never asked.
            **({"diarization_unavailable": True} if diarization_unavailable else {}),
        },
        model_id=model_id,
        confidence=_overall_confidence(transcript),
    )


def _overall_confidence(transcript: Transcript) -> float | None:
    """Segment confidence weighted by duration.

    A plain mean lets a half-second "mm" carry the same weight as a thirty-second paragraph,
    which is exactly backwards: the short segments are both the least certain and the least
    of the content.
    """
    weighted = [
        (segment.end - segment.start, segment.confidence)
        for segment in transcript.segments
        if segment.confidence is not None and segment.end > segment.start
    ]
    if not weighted:
        return None
    total = sum(duration for duration, _ in weighted)
    return sum(duration * confidence for duration, confidence in weighted) / total


#: The job types that ask the language model. Each is also the capability that leases it.
MODEL_JOBS = frozenset({"extract_claims", "extract_entities", "title_note"})

#: How long no model job is taken after one could not ask, doubling while it goes on.
MODEL_PAUSE_SECONDS = 60
MAX_MODEL_PAUSE_SECONDS = 900


def _build_extractor() -> OpenAICompatibleChat | None:
    """Claim extraction is announced only when a model endpoint is configured (ADR 0022).

    Like transcription: a worker that cannot do the work must not say it can, or the server would
    route jobs to a machine that fails them.
    """
    endpoint = os.environ.get("ROBBIE_EXTRACTION_ENDPOINT")
    model = os.environ.get("ROBBIE_EXTRACTION_MODEL")
    if not endpoint or not model:
        return None
    try:
        extra_body = parse_extra_body(os.environ.get("ROBBIE_EXTRACTION_EXTRA_BODY"))
    except ValueError as error:
        logger.error("extraction is off, and nothing is sent to the model: %s", error)
        return None
    return OpenAICompatibleChat(
        endpoint,
        model,
        os.environ.get("ROBBIE_EXTRACTION_API_KEY") or None,
        float(os.environ.get("ROBBIE_EXTRACTION_TIMEOUT_SECONDS", "120")),
        int(os.environ.get("ROBBIE_EXTRACTION_MAX_TOKENS") or DEFAULT_MAX_TOKENS),
        extra_body,
    )


def _unusable_reply(error: ValueError) -> PermanentJobError:
    """A model that returned prose, no list, or never stopped will do it again on the same input."""
    code = (
        "model_reply_truncated"
        if isinstance(error, ReplyTruncatedError)
        else "unparseable_model_reply"
    )
    return PermanentJobError(code, str(error)[:500])


_extractor = _build_extractor()


def _lease_seconds() -> int:
    """How long to lease a job for, so that the lease outlives the work.

    A lease cannot be extended, and a result that arrives after it is refused and the job run
    again. The longest job is a note asked for in parts: as many requests as that allows and one
    for the entities, each as long as a request may take. The server allows an hour at most;
    with a slower model than that the work stops at the lease instead (``_time_for_requests``).
    """
    if _extractor is None:
        return DEFAULT_LEASE_SECONDS
    longest = (MAX_CLAIM_REQUESTS + 1) * _extractor.timeout + LEASE_MARGIN_SECONDS
    return min(MAX_LEASE_SECONDS, max(DEFAULT_LEASE_SECONDS, math.ceil(longest)))


def _time_for_requests(timeout: float) -> Callable[[], bool]:
    """Whether another request would still end within the lease, if it took all it may."""
    ends = time.monotonic() + _lease_seconds() - LEASE_MARGIN_SECONDS
    return lambda: time.monotonic() + timeout <= ends


def handle_extract_claims(job: Job, _client: BrainClient) -> JobResult:
    """Propose claims from the segments in this job. Proposals only (spec §3.4)."""
    if _extractor is None:  # pragma: no cover - handler is not registered in that case
        raise PermanentJobError("extraction_unavailable", "this worker cannot extract claims")
    segments = job.payload.get("segments", [])
    try:
        result = extract(_extractor, segments, _time_for_requests(_extractor.timeout))
    except ValueError as error:
        raise _unusable_reply(error) from error
    return JobResult(
        # Entities only when there are some. A server from before them ignores the key; the
        # claims are the same either way.
        output={"claims": result["claims"]}
        | ({"entities": result["entities"]} if result["entities"] else {}),
        model_id=os.environ.get("ROBBIE_EXTRACTION_MODEL"),
        # Both prompts, so a claim's provenance says how its entities were found as well.
        prompt_version=f"{PROMPT_VERSION}+{ENTITY_PROMPT_VERSION}",
    )


def handle_extract_entities(job: Job, _client: BrainClient) -> JobResult:
    """List the names in existing claims' statements (ADR 0025). The server does the linking."""
    if _extractor is None:  # pragma: no cover - handler is not registered in that case
        raise PermanentJobError("extraction_unavailable", "this worker cannot extract entities")
    claims = job.payload.get("claims", [])
    statements = [
        c["statement"]
        for c in claims
        if isinstance(c, dict) and isinstance(c.get("statement"), str)
    ]
    try:
        entities = extract_entities(_extractor, statements)
    except ValueError as error:
        raise _unusable_reply(error) from error
    return JobResult(
        output={"entities": entities},
        model_id=os.environ.get("ROBBIE_EXTRACTION_MODEL"),
        prompt_version=ENTITY_PROMPT_VERSION,
    )


def handle_title_note(job: Job, _client: BrainClient) -> JobResult:
    """Propose a short title for an untitled note (migration 0031). A proposal only: the server
    validates it and writes it to `auto_title`, never to the person's own title."""
    if _extractor is None:  # pragma: no cover - handler is not registered in that case
        raise PermanentJobError("extraction_unavailable", "this worker cannot write titles")
    text = job.payload.get("text", "")
    try:
        title = title_note(_extractor, text if isinstance(text, str) else "")
    except ValueError as error:
        raise _unusable_reply(error) from error
    return JobResult(
        output={"title": title},
        model_id=os.environ.get("ROBBIE_EXTRACTION_MODEL"),
        prompt_version=TITLE_PROMPT_VERSION,
    )


HANDLERS["echo"] = handle_echo
HANDLERS["embed"] = handle_embed
if _transcriber is not None:
    HANDLERS["transcribe"] = handle_transcribe
if _extractor is not None:
    HANDLERS["extract_claims"] = handle_extract_claims
    HANDLERS["extract_entities"] = handle_extract_entities
    HANDLERS["title_note"] = handle_title_note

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

        unreachable = 0  # model jobs in a row that could not ask
        model_resumes = 0.0

        while _running:
            waiting = time.monotonic() < model_resumes
            asking = [c for c in capabilities if not (waiting and c in MODEL_JOBS)]
            if not asking:
                client.heartbeat(worker_id)
                time.sleep(poll_seconds)
                continue
            lease_seconds = _lease_seconds()
            asked_at = time.monotonic()
            try:
                jobs = client.lease(
                    JobLeaseRequest(
                        worker_id=worker_id,
                        capabilities=asking,
                        lease_seconds=lease_seconds,
                    )
                )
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
                # The lease's end by this machine's clock too, in case it and the server's differ.
                counted = timedelta(seconds=lease_seconds - (started - asked_at))
                job.lease_until = min(job.lease_until, datetime.now(UTC) + counted)
                try:
                    result = handler(job, client)
                    result.duration_ms = int((time.monotonic() - started) * 1000)
                    client.complete(job.id, result)
                    if job.job_type in MODEL_JOBS:
                        unreachable = 0
                    logger.info("job_id=%s job_type=%s completed", job.id, job.job_type)
                except TemporaryModelError as error:
                    # Not reported: a failure spends one of the job's three attempts, seconds
                    # apart. A lease that runs out is handed out again, however often.
                    unreachable += 1
                    pause = max(
                        error.retry_after,
                        min(MAX_MODEL_PAUSE_SECONDS, MODEL_PAUSE_SECONDS * 2 ** (unreachable - 1)),
                    )
                    model_resumes = time.monotonic() + pause
                    logger.warning(
                        "job_id=%s kept for later, model jobs wait %.0fs: %s", job.id, pause, error
                    )
                except PermanentJobError as error:
                    logger.warning("job_id=%s permanently failed: %s", job.id, error)
                    client.fail(
                        job.id,
                        JobFailure(
                            error_code=error.error_code,
                            message=str(error)[:2000],
                            retryable=False,
                        ),
                    )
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
