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

import pytest

from robbie_ai_worker.transcription import (
    SpeakerTurn,
    TranscriptSegment,
    Word,
    assign_speakers,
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
