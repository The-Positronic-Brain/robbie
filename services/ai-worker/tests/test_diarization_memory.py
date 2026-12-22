"""A diarization that runs out of GPU memory in mid-job, with fakes for torch and the pipeline."""

from __future__ import annotations

import logging
import sys
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

import pytest

from robbie_ai_worker import main
from robbie_ai_worker.transcription import (
    DiarizationFailed,
    PyannoteDiarizer,
    SpeakerTurn,
    StubTranscriptionProvider,
)
from tests.test_transcribe_handler import TWO_VOICES, FakeClient, job, seen_paths  # noqa: F401


class OutOfMemory(RuntimeError):
    pass


class FakeAnnotation:
    def itertracks(self, *, yield_label: bool):
        yield SimpleNamespace(start=0.0, end=2.0), None, "SPEAKER_00"


class FakePipeline:
    """Raises what it is told to, per device, and remembers where it ran."""

    def __init__(self, failures: dict[str, list[Exception]]) -> None:
        self.failures = failures
        self.device = "cuda"
        self.ran_on: list[str] = []

    def to(self, device: str) -> None:
        self.device = device

    def __call__(self, audio: str, **_kwargs: int) -> FakeAnnotation:
        self.ran_on.append(self.device)
        if self.failures.get(self.device):
            raise self.failures[self.device].pop(0)
        return FakeAnnotation()


@pytest.fixture
def emptied(monkeypatch: pytest.MonkeyPatch) -> list[bool]:
    calls: list[bool] = []
    torch = SimpleNamespace(
        OutOfMemoryError=OutOfMemory,
        device=lambda name: name,
        cuda=SimpleNamespace(empty_cache=lambda: calls.append(True)),
    )
    monkeypatch.setitem(sys.modules, "torch", torch)
    return calls


def diarizer(pipeline: FakePipeline) -> PyannoteDiarizer:
    made = object.__new__(PyannoteDiarizer)
    made._pipeline = pipeline
    made.device = made.wanted = "cuda"
    made.model_id = "fake-pyannote"
    return made


def test_out_of_memory_runs_that_job_on_the_cpu_and_goes_back(
    emptied: list[bool], caplog: pytest.LogCaptureFixture
) -> None:
    pipeline = FakePipeline({"cuda": [OutOfMemory("full")]})
    one = diarizer(pipeline)

    with caplog.at_level(logging.WARNING):
        turns = one.diarize(Path("a.wav"))
    assert turns == [SpeakerTurn(start=0.0, end=2.0, speaker="SPEAKER_00")]
    assert pipeline.ran_on == ["cuda", "cpu"]
    assert pipeline.device == "cuda"
    assert emptied
    assert "CPU" in caplog.text

    one.diarize(Path("b.wav"))
    assert pipeline.ran_on[-1] == "cuda"


@pytest.mark.parametrize("error", [MemoryError(), RuntimeError("broken")])
def test_a_cpu_failure_too_is_a_diarization_failure(emptied: list[bool], error: Exception) -> None:
    pipeline = FakePipeline({"cuda": [OutOfMemory("full")], "cpu": [error]})
    with pytest.raises(DiarizationFailed):
        diarizer(pipeline).diarize(Path("a.wav"))
    assert pipeline.device == "cuda"


def test_other_failures_are_not_retried_on_the_cpu(emptied: list[bool]) -> None:
    pipeline = FakePipeline({"cuda": [ValueError("bad audio")]})
    with pytest.raises(DiarizationFailed):
        diarizer(pipeline).diarize(Path("a.wav"))
    assert pipeline.ran_on == ["cuda"]


def test_the_transcript_is_kept_when_diarization_cannot_run(
    monkeypatch: pytest.MonkeyPatch,
    emptied: list[bool],
    seen_paths: list[Path],  # noqa: F811
) -> None:
    pipeline = FakePipeline({"cuda": [OutOfMemory("full")], "cpu": [MemoryError()]})
    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider(TWO_VOICES))
    monkeypatch.setattr(main, "_diarizer", diarizer(pipeline))

    result = main.handle_transcribe(job(diarize=True), FakeClient())

    assert result.output["diarization_unavailable"] is True
    assert result.output["text"] == TWO_VOICES.text
    assert result.output["speaker_count"] == 0
    assert result.model_id == "stub-v1"


class StuckPipeline(FakePipeline):
    """Cannot be moved back to the GPU while ``stuck``."""

    stuck = True

    def to(self, device: str) -> None:
        if device == "cuda" and self.stuck:
            raise RuntimeError("still full")
        super().to(device)


def test_a_failed_move_back_is_remembered_and_tried_again(emptied: list[bool]) -> None:
    pipeline = StuckPipeline({"cuda": [OutOfMemory("full")]})
    one = diarizer(pipeline)
    one.diarize(Path("a.wav"))
    assert one.device == "cpu"

    one.diarize(Path("b.wav"))
    assert pipeline.ran_on == ["cuda", "cpu", "cpu"]

    pipeline.stuck = False
    one.diarize(Path("c.wav"))
    assert (one.device, pipeline.ran_on[-1]) == ("cuda", "cuda")


def test_the_cpu_is_not_used_when_there_is_no_time_for_it(emptied: list[bool]) -> None:
    pipeline = FakePipeline({"cuda": [OutOfMemory("full")]})
    with pytest.raises(DiarizationFailed):
        diarizer(pipeline).diarize(Path("a.wav"), may_use_cpu=lambda: False)
    assert pipeline.ran_on == ["cuda"]


def test_an_installation_meant_for_the_cpu_is_not_bounded(emptied: list[bool]) -> None:
    pipeline = FakePipeline({})
    pipeline.device = "cpu"
    one = diarizer(pipeline)
    one.device = one.wanted = "cpu"
    assert one.diarize(Path("a.wav"), may_use_cpu=lambda: False)


@pytest.mark.parametrize(
    ("audio_seconds", "lease_seconds", "runs_on_cpu"),
    [(60.0, 600, True), (600.0, 600, False), (60.0, 100, False), (None, 3600, False)],
)
def test_the_cpu_run_has_to_fit_in_what_is_left_of_the_lease(
    monkeypatch: pytest.MonkeyPatch,
    emptied: list[bool],
    seen_paths: list[Path],  # noqa: F811
    audio_seconds: float | None,
    lease_seconds: int,
    runs_on_cpu: bool,
) -> None:
    pipeline = FakePipeline({"cuda": [OutOfMemory("full")]})
    heard = TWO_VOICES.model_copy(update={"duration_seconds": audio_seconds}, deep=True)
    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider(heard))
    monkeypatch.setattr(main, "_diarizer", diarizer(pipeline))
    leased = job(diarize=True).model_copy(
        update={"lease_until": datetime.now(UTC) + timedelta(seconds=lease_seconds)}
    )

    result = main.handle_transcribe(leased, FakeClient())

    assert ("cpu" in pipeline.ran_on) is runs_on_cpu
    assert result.output.get("diarization_unavailable", False) is not runs_on_cpu
    assert result.output["text"] == TWO_VOICES.text


def test_any_diarizer_failure_keeps_the_transcript(
    monkeypatch: pytest.MonkeyPatch,
    seen_paths: list[Path],  # noqa: F811
) -> None:
    class Broken:
        model_id = "broken"

        def diarize(self, *_: object, **__: object) -> list[SpeakerTurn]:
            raise ValueError("not a diarizer failure anybody foresaw")

    monkeypatch.setattr(main, "_transcriber", StubTranscriptionProvider(TWO_VOICES))
    monkeypatch.setattr(main, "_diarizer", Broken())
    result = main.handle_transcribe(job(diarize=True), FakeClient())
    assert result.output["diarization_unavailable"] is True
    assert result.output["text"] == TWO_VOICES.text
