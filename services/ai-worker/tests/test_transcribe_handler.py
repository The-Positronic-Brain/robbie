"""Tests for the transcribe handler's contract with the Brain Server.

Decoding is PyAV's job and transcription is faster-whisper's, so both are stubbed. What is
asserted here is everything this repository decides: which capabilities the worker announces,
which failures are permanent, what the result looks like, and that the audio does not outlive
the job.
"""

from __future__ import annotations

from datetime import UTC, datetime
from pathlib import Path

import pytest

from robbie_ai_worker import main
from robbie_ai_worker.protocol import Job
from robbie_ai_worker.transcription import (
    SpeakerTurn,
    StubTranscriptionProvider,
    Transcript,
    TranscriptSegment,
    Word,
)

AUDIO_BYTES = b"pretend this is an m4a"


class FakeClient:
    """Only ``fetch_input`` — a handler may reach for its own inputs and nothing else."""

    def __init__(self) -> None:
        self.fetched: list[str] = []

    def fetch_input(self, url: str) -> bytes:
        self.fetched.append(url)
        return AUDIO_BYTES


class FakeDiarizer:
    model_id = "fake-diarizer"

    def __init__(self, turns: list[SpeakerTurn]) -> None:
        self._turns = turns
        self.calls: list[tuple[int | None, int | None]] = []

    def diarize(
        self, audio: Path, *, min_speakers: int | None = None, max_speakers: int | None = None
    ) -> list[SpeakerTurn]:
        self.calls.append((min_speakers, max_speakers))
        return self._turns


def job(**payload: object) -> Job:
    return Job(
        id="job-1",
        job_type="transcribe",
        payload=dict(payload),
        input_urls={"audio": "https://store.example/presigned/abc"},
        lease_until=datetime.now(UTC),
    )


@pytest.fixture
def seen_paths(monkeypatch: pytest.MonkeyPatch) -> list[Path]:
    """Replace decoding, and record every scratch path the handler used."""
    paths: list[Path] = []

    def fake_decode(source: Path, destination: Path) -> Path:
        paths.append(source)
        paths.append(destination)
        destination.write_bytes(b"RIFF")
        return destination

    monkeypatch.setattr(main, "decode_to_wav", fake_decode)
    return paths


TWO_VOICES = Transcript(
    language="es",
    language_confidence=0.98,
    duration_seconds=4.0,
    segments=[
        TranscriptSegment(
            start=0.0,
            end=4.0,
            text="listo si vamos",
            confidence=0.8,
            words=[
                Word(start=0.0, end=1.0, text="listo"),
                Word(start=2.5, end=3.0, text="si"),
                Word(start=3.0, end=3.5, text="vamos"),
            ],
        )
    ],
)


def test_a_worker_without_a_provider_does_not_announce_transcribe() -> None:
    # The capability list describes this machine, not this codebase (§15.2). Announcing work
    # it cannot do would have the server route audio here and fail every job.
    assert "transcribe" not in main.HANDLERS or main._transcriber is not None


def test_missing_audio_is_permanent(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider())
    bad = job()
    bad.input_urls = {}
    with pytest.raises(main.PermanentJobError) as caught:
        main.handle_transcribe(bad, FakeClient())
    assert caught.value.error_code == "missing_input"


def test_requesting_diarization_without_a_diarizer_is_permanent_and_says_so(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Permanent for *this* worker, and named precisely, so the server can route the retry to
    # one that has a diarizer instead of burning the budget here.
    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider())
    monkeypatch.setattr(main, "_diarizer", None)
    with pytest.raises(main.PermanentJobError) as caught:
        main.handle_transcribe(job(diarize=True), FakeClient())
    assert caught.value.error_code == "diarization_unavailable"


def test_undecodable_audio_is_permanent(monkeypatch: pytest.MonkeyPatch) -> None:
    # A file that will not decode now will not decode on the third attempt.
    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider())

    def explode(source: Path, destination: Path) -> Path:
        raise ValueError("no audio stream")

    monkeypatch.setattr(main, "decode_to_wav", explode)
    with pytest.raises(main.PermanentJobError) as caught:
        main.handle_transcribe(job(), FakeClient())
    assert caught.value.error_code == "undecodable_audio"


def test_the_result_names_the_model_and_omits_words_by_default(
    monkeypatch: pytest.MonkeyPatch, seen_paths: list[Path]
) -> None:
    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider(TWO_VOICES))
    monkeypatch.setattr(main, "_diarizer", None)

    result = main.handle_transcribe(job(), FakeClient())

    assert result.model_id == "stub-v1"
    assert result.output["language"] == "es"
    assert result.output["speaker_count"] == 0
    # Word timings are computed for splitting but multiply the payload, so they travel only
    # when the job asks for them.
    assert "words" not in result.output["segments"][0]


def test_include_words_carries_the_timings(
    monkeypatch: pytest.MonkeyPatch, seen_paths: list[Path]
) -> None:
    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider(TWO_VOICES))
    monkeypatch.setattr(main, "_diarizer", None)

    result = main.handle_transcribe(job(include_words=True), FakeClient())

    assert len(result.output["segments"][0]["words"]) == 3


def test_diarization_splits_the_segment_and_names_both_models(
    monkeypatch: pytest.MonkeyPatch, seen_paths: list[Path]
) -> None:
    diarizer = FakeDiarizer(
        [
            SpeakerTurn(start=0.0, end=2.0, speaker="SPEAKER_09"),
            SpeakerTurn(start=2.0, end=4.0, speaker="SPEAKER_03"),
        ]
    )
    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider(TWO_VOICES))
    monkeypatch.setattr(main, "_diarizer", diarizer)

    result = main.handle_transcribe(job(diarize=True, max_speakers=2), FakeClient())

    assert [(s["speaker"], s["text"]) for s in result.output["segments"]] == [
        ("speaker_1", "listo"),
        ("speaker_2", "si vamos"),
    ]
    assert result.output["speaker_count"] == 2
    # A later correction has to know which of the two models to doubt (§11.3).
    assert result.model_id == "stub-v1+fake-diarizer"
    assert diarizer.calls == [(None, 2)]


def test_confidence_is_weighted_by_duration(
    monkeypatch: pytest.MonkeyPatch, seen_paths: list[Path]
) -> None:
    # A half-second "mm" must not count as much as a thirty-second paragraph.
    transcript = Transcript(
        segments=[
            TranscriptSegment(start=0.0, end=1.0, text="mm", confidence=0.0),
            TranscriptSegment(start=1.0, end=10.0, text="a long clear sentence", confidence=1.0),
        ]
    )
    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider(transcript))
    monkeypatch.setattr(main, "_diarizer", None)

    result = main.handle_transcribe(job(), FakeClient())

    assert result.confidence == pytest.approx(0.9)


def test_the_audio_does_not_outlive_the_job(
    monkeypatch: pytest.MonkeyPatch, seen_paths: list[Path]
) -> None:
    # §17.1 does not put audio on the list of what a client may keep, and a compute worker may
    # be running on a machine the recording's owner has never seen.
    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider(TWO_VOICES))
    monkeypatch.setattr(main, "_diarizer", None)

    main.handle_transcribe(job(), FakeClient())

    assert seen_paths, "the handler never decoded anything"
    for path in seen_paths:
        assert not path.exists(), f"{path} survived the job"
