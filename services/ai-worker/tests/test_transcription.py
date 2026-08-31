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
