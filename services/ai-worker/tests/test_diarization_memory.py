"""A diarization that runs out of GPU memory in mid-job, with fakes for torch and the pipeline."""

from __future__ import annotations

import logging
import sys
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
    made.device = "cuda"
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
    with pytest.raises(ValueError):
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
