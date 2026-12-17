"""Tests for speaker assignment.

No model runs here. What is tested is the logic that decides *who said which words*, because
that is the part written in this repository — the transcription itself is faster-whisper's
job, and asserting that Whisper transcribes would be testing someone else's library.

The property that matters is that a segment spanning a change of voice is split rather than
attributed wholesale. A transcript that says the wrong person said something is worse than one
with no speakers at all: the error is invisible to everything downstream, and §11.3 requires
that what a model proposes can be traced to what it actually observed.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from robbie_ai_worker.transcription import (
    MAX_VOCABULARY_TERMS,
    FasterWhisperProvider,
    SpeakerTurn,
    TranscriptSegment,
    Word,
    assign_speakers,
    parse_vocabulary,
    relabel_speakers,
    speaker_at,
)


def words(*spec: tuple[float, float, str]) -> list[Word]:
    return [Word(start=s, end=e, text=t) for s, e, t in spec]


def test_no_turns_leaves_every_segment_untouched() -> None:
    # Diarization is optional. Without it the transcript is still a transcript.
    segments = [TranscriptSegment(start=0.0, end=2.0, text="hello there")]
    assert assign_speakers(segments, []) == segments


def test_a_single_voice_is_labelled_without_splitting() -> None:
    segments = [
        TranscriptSegment(
            start=0.0,
            end=2.0,
            text="hello there",
            words=words((0.0, 1.0, "hello"), (1.0, 2.0, "there")),
        )
    ]
    turns = [SpeakerTurn(start=0.0, end=5.0, speaker="SPEAKER_00")]

    result = assign_speakers(segments, turns)

    assert len(result) == 1
    assert result[0].speaker == "SPEAKER_00"
    assert result[0].text == "hello there"


def test_a_segment_spanning_two_voices_is_split_at_the_change() -> None:
    # The case this function exists for: Whisper chose a segment boundary by its own decoder,
    # and it runs straight through a change of speaker.
    segments = [
        TranscriptSegment(
            start=0.0,
            end=4.0,
            text="are we ready yes go",
            confidence=0.9,
            words=words(
                (0.0, 0.5, "are"),
                (0.5, 1.0, "we"),
                (1.0, 1.5, "ready"),
                (2.5, 3.0, "yes"),
                (3.0, 3.5, "go"),
            ),
        )
    ]
    turns = [
        SpeakerTurn(start=0.0, end=2.0, speaker="SPEAKER_00"),
        SpeakerTurn(start=2.0, end=4.0, speaker="SPEAKER_01"),
    ]

    result = assign_speakers(segments, turns)

    assert [(s.speaker, s.text) for s in result] == [
        ("SPEAKER_00", "are we ready"),
        ("SPEAKER_01", "yes go"),
    ]
    # Timings come from the words that survived into each piece, not from the parent.
    assert (result[0].start, result[0].end) == (0.0, 1.5)
    assert (result[1].start, result[1].end) == (2.5, 3.5)
    # Splitting does not change how certain the decoder was.
    assert [s.confidence for s in result] == [0.9, 0.9]


def test_the_loudest_overlapping_turn_wins_when_people_interrupt() -> None:
    # Real conversation overlaps. Midpoint or first-match would give this word to whichever
    # turn happened to be listed first.
    turns = [
        SpeakerTurn(start=0.0, end=3.0, speaker="SPEAKER_00"),
        SpeakerTurn(start=2.5, end=6.0, speaker="SPEAKER_01"),
    ]
    assert speaker_at(2.6, 5.0, turns) == "SPEAKER_01"
    assert speaker_at(0.5, 2.7, turns) == "SPEAKER_00"


def test_words_no_turn_covers_are_left_unattributed() -> None:
    # Silence, noise, or a stretch the diarizer declined to label. Guessing here would be
    # inventing a speaker.
    segments = [
        TranscriptSegment(
            start=0.0,
            end=4.0,
            text="hello nobody",
            words=words((0.0, 1.0, "hello"), (3.0, 4.0, "nobody")),
        )
    ]
    turns = [SpeakerTurn(start=0.0, end=2.0, speaker="SPEAKER_00")]

    result = assign_speakers(segments, turns)

    assert [(s.speaker, s.text) for s in result] == [
        ("SPEAKER_00", "hello"),
        (None, "nobody"),
    ]


def test_a_segment_without_words_falls_back_to_whole_segment_overlap() -> None:
    # Word timestamps can be absent — another provider, or a decoder that declined to emit
    # them. Attributing the whole segment is the best available answer, not an error.
    segments = [TranscriptSegment(start=0.0, end=2.0, text="hello there")]
    turns = [
        SpeakerTurn(start=0.0, end=0.4, speaker="SPEAKER_00"),
        SpeakerTurn(start=0.4, end=2.0, speaker="SPEAKER_01"),
    ]

    result = assign_speakers(segments, turns)

    assert len(result) == 1
    assert result[0].speaker == "SPEAKER_01"


def test_labels_are_renumbered_by_first_appearance() -> None:
    # pyannote's own numbering falls out of clustering order and carries no meaning. Stable,
    # reader-facing labels keep a transcript comparable if the diarizer is ever swapped.
    segments = [
        TranscriptSegment(start=0.0, end=1.0, text="b", speaker="SPEAKER_07"),
        TranscriptSegment(start=1.0, end=2.0, text="a", speaker="SPEAKER_02"),
        TranscriptSegment(start=2.0, end=3.0, text="c", speaker="SPEAKER_07"),
        TranscriptSegment(start=3.0, end=4.0, text="d", speaker=None),
    ]

    result = relabel_speakers(segments)

    assert [s.speaker for s in result] == ["speaker_1", "speaker_2", "speaker_1", None]


def test_relabelling_an_undiarized_transcript_changes_nothing() -> None:
    segments = [TranscriptSegment(start=0.0, end=1.0, text="alone")]
    assert relabel_speakers(segments) == segments


# ---------------------------------------------------------------------------
# Device configuration
# ---------------------------------------------------------------------------


def test_gpu_is_accepted_as_a_name_for_cuda() -> None:
    """`gpu` is the obvious thing to type, and CTranslate2 does not take it.

    Passing it through produced `ValueError: unsupported device gpu` from inside a third-party
    library — and, because providers are built at import, crash-looped the whole worker.
    """
    from robbie_ai_worker.transcription import _resolve_device

    assert _resolve_device("gpu") == "cuda"
    assert _resolve_device("GPU") == "cuda"
    assert _resolve_device("nvidia") == "cuda"
    assert _resolve_device(" cuda ") == "cuda"
    assert _resolve_device("cpu") == "cpu"


def test_an_unknown_device_says_what_the_options_are() -> None:
    from robbie_ai_worker.transcription import _resolve_device

    with pytest.raises(ValueError) as caught:
        _resolve_device("metal")

    message = str(caught.value)
    # Named here rather than left to fail somewhere less legible.
    assert "ROBBIE_TRANSCRIPTION_DEVICE" in message
    assert "cpu" in message and "cuda" in message


def test_auto_settles_on_cpu_when_probing_fails(monkeypatch: pytest.MonkeyPatch) -> None:
    """A machine whose driver is too old for its CUDA runtime is a CPU machine.

    `torch.cuda.is_available()` raises outright on some broken installs, and refusing to start
    over it would be answering "can this use a GPU?" with "then nothing runs at all".
    """
    import builtins

    from robbie_ai_worker.transcription import _resolve_device

    real_import = builtins.__import__

    def explode(name: str, *args: object, **kwargs: object) -> object:
        if name == "torch":
            raise RuntimeError("CUDA driver version is insufficient for CUDA runtime version")
        return real_import(name, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(builtins, "__import__", explode)
    assert _resolve_device("auto") == "cpu"


def test_auto_asks_ctranslate2_before_torch(monkeypatch: pytest.MonkeyPatch) -> None:
    """The GPU image has CTranslate2 and no torch, and CUDA works on it.

    `transcription` does not pull torch — that is the `diarization` extra — so probing torch
    first answered "no CUDA" on a machine where a model loads on the GPU perfectly well. Found
    by running the built image, not by reading it.
    """
    import sys
    import types

    from robbie_ai_worker import transcription

    fake = types.ModuleType("ctranslate2")
    fake.get_cuda_device_count = lambda: 1  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "ctranslate2", fake)
    monkeypatch.delitem(sys.modules, "torch", raising=False)

    assert transcription._resolve_device("auto") == "cuda"


def test_auto_is_cpu_when_ctranslate2_sees_no_device(monkeypatch: pytest.MonkeyPatch) -> None:
    import sys
    import types

    from robbie_ai_worker import transcription

    fake = types.ModuleType("ctranslate2")
    fake.get_cuda_device_count = lambda: 0  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "ctranslate2", fake)

    import builtins

    real_import = builtins.__import__

    def no_torch(name: str, *args: object, **kwargs: object) -> object:
        if name == "torch":
            raise ImportError("no torch in the transcription-only image")
        return real_import(name, *args, **kwargs)  # type: ignore[arg-type]

    monkeypatch.setattr(builtins, "__import__", no_torch)
    assert transcription._resolve_device("auto") == "cpu"


def _fake_pyannote(monkeypatch: pytest.MonkeyPatch, pipeline: object) -> list[object]:
    """Stand in for the diarization extra, which CI does not install.

    Everything worth testing about `PyannoteDiarizer` happens before any audio is read: what it
    does when Hugging Face hands back nothing, and what it does when the GPU will not take the
    model. Both are reachable with a fake `pyannote.audio`, and neither is reachable at all in
    an environment with no torch in it.
    """
    import sys
    import types

    allowlisted: list[object] = []

    torch = types.ModuleType("torch")
    torch.device = lambda name: name  # type: ignore[attr-defined]
    torch.torch_version = types.SimpleNamespace(TorchVersion=object)  # type: ignore[attr-defined]
    torch.serialization = types.SimpleNamespace(  # type: ignore[attr-defined]
        add_safe_globals=allowlisted.extend
    )

    audio = types.ModuleType("pyannote.audio")
    audio.Pipeline = types.SimpleNamespace(  # type: ignore[attr-defined]
        from_pretrained=lambda name, use_auth_token=None: pipeline
    )
    task = types.ModuleType("pyannote.audio.core.task")
    task.Specifications = type("Specifications", (), {})  # type: ignore[attr-defined]
    task.Problem = type("Problem", (), {})  # type: ignore[attr-defined]
    task.Resolution = type("Resolution", (), {})  # type: ignore[attr-defined]
    core = types.ModuleType("pyannote.audio.core")
    core.task = task  # type: ignore[attr-defined]
    audio.core = core  # type: ignore[attr-defined]
    package = types.ModuleType("pyannote")
    package.audio = audio  # type: ignore[attr-defined]

    monkeypatch.setitem(sys.modules, "torch", torch)
    monkeypatch.setitem(sys.modules, "pyannote", package)
    monkeypatch.setitem(sys.modules, "pyannote.audio", audio)
    monkeypatch.setitem(sys.modules, "pyannote.audio.core", core)
    monkeypatch.setitem(sys.modules, "pyannote.audio.core.task", task)
    return allowlisted


def test_a_pipeline_that_would_not_load_names_every_gated_repository(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """pyannote answers "no" by returning None, and the error has to say which "no" it was.

    Accepting the conditions on `speaker-diarization-3.1` does not accept them on the models it
    is assembled from, and that is the step people miss. Without this the miss surfaces as
    `'NoneType' object is not callable`, hours later, on a recording rather than on the setup.
    """
    from robbie_ai_worker.transcription import PyannoteDiarizer

    _fake_pyannote(monkeypatch, None)

    with pytest.raises(RuntimeError) as error:
        PyannoteDiarizer(token="hf_a_token_that_reaches_none_of_it")

    message = str(error.value)
    assert "pyannote/segmentation-3.0" in message
    assert "pyannote/wespeaker-voxceleb-resnet34-LM" in message


def test_a_gpu_that_will_not_take_the_pipeline_diarizes_on_the_cpu(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Slower labels beat no labels — the same trade FasterWhisperProvider already makes."""
    import sys
    import types

    from robbie_ai_worker.transcription import PyannoteDiarizer

    class WillNotMove:
        def to(self, device: object) -> None:
            raise RuntimeError("CUDA out of memory")

    _fake_pyannote(monkeypatch, WillNotMove())
    ctranslate2 = types.ModuleType("ctranslate2")
    ctranslate2.get_cuda_device_count = lambda: 1  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "ctranslate2", ctranslate2)

    diarizer = PyannoteDiarizer(token="hf_token", device="auto")

    assert diarizer.device == "cpu"
    assert diarizer.model_id == "pyannote/speaker-diarization-3.1"


def test_the_checkpoint_allowlist_is_four_named_things_and_not_the_whole_guard(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """torch 2.6 refuses to unpickle a pyannote checkpoint until these are named.

    The shortcut is `weights_only=False`, which lets any downloaded model file run arbitrary
    code in a process that handles other people's recordings. This pins the narrow fix: four
    globals allowlisted, the guard still on for the fifth.
    """
    import sys
    import types

    from robbie_ai_worker.transcription import PyannoteDiarizer

    class Pipe:
        def to(self, device: object) -> None:
            return None

    allowlisted = _fake_pyannote(monkeypatch, Pipe())
    ctranslate2 = types.ModuleType("ctranslate2")
    ctranslate2.get_cuda_device_count = lambda: 0  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "ctranslate2", ctranslate2)

    PyannoteDiarizer(token="hf_token", device="cpu")

    names = [getattr(entry, "__name__", str(entry)) for entry in allowlisted]
    assert names == ["object", "Specifications", "Problem", "Resolution"]


def test_vocabulary_is_trimmed_and_deduplicated() -> None:
    assert parse_vocabulary(" Robbie ,robbie,  Positronic   Brain ,, ") == [
        "Robbie",
        "Positronic Brain",
    ]
    assert parse_vocabulary(None) == []
    assert parse_vocabulary("") == []


def test_a_vocabulary_too_long_is_cut_with_a_warning(caplog: pytest.LogCaptureFixture) -> None:
    terms = ",".join(f"term{i}" for i in range(100))
    with caplog.at_level("WARNING"):
        kept = parse_vocabulary(terms)
    assert len(kept) == MAX_VOCABULARY_TERMS
    assert "too long" in caplog.text


def test_the_vocabulary_reaches_whisper_as_hotwords() -> None:
    seen: dict[str, object] = {}

    class FakeInfo:
        language = "es"
        language_probability = 0.99
        duration = 1.0

    class FakeModel:
        def transcribe(self, audio: str, **kwargs: object) -> tuple[object, object]:
            seen.update(kwargs)
            return iter(()), FakeInfo()

    provider = FasterWhisperProvider.__new__(FasterWhisperProvider)
    provider._model = FakeModel()
    provider.vocabulary = ["Robbie", "Positronic Brain"]
    provider.model_id = "faster-whisper/test"
    provider.transcribe(Path("note.wav"))
    assert seen["hotwords"] == "Robbie, Positronic Brain"

    provider.vocabulary = []
    provider.transcribe(Path("note.wav"))
    assert seen["hotwords"] is None
