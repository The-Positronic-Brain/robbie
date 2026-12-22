"""Transcription and speaker diarization (spec §11.2, §18).

The shape here mirrors :mod:`robbie_ai_worker.embeddings`: an abstract provider, a real
implementation behind an optional extra, and a ``build_*`` function that reads one environment
variable. What differs is the default.

Embeddings ship a working default because feature hashing needs no model. **Transcription
cannot be faked**, so the default is ``none``: without configuration this worker does not
register a ``transcribe`` handler and therefore never announces the capability, and §15.2
routing sends audio to a worker that did. That is the honest behaviour — a worker that claims
it can transcribe and then fails every job is worse than one that never claims it.

Two axes, configured separately, because they cost very differently:

``ROBBIE_TRANSCRIPTION_PROVIDER``
    ``none`` (default) or ``faster-whisper``. Speech to text.

``ROBBIE_DIARIZATION_PROVIDER``
    ``none`` (default) or ``pyannote``. Who spoke when. Most voice notes are one person
    talking for ten seconds, and diarization roughly doubles the work, so a job asks for it
    explicitly rather than paying for it every time.

Speaker labels are ``speaker_1``, ``speaker_2``, numbered by first appearance. They are
deliberately anonymous: diarization establishes that two voices are *different*, never whose
they are. Binding a voice to a person is a claim, and claims go through review (§3.4, §11.3).
"""

from __future__ import annotations

import logging
import math
import os
from abc import ABC, abstractmethod
from collections.abc import Callable
from pathlib import Path

from pydantic import BaseModel, Field

logger = logging.getLogger("robbie.ai_worker")

#: What Whisper was trained on. Decoding to anything else wastes time and changes the result.
SAMPLE_RATE = 16_000


class Word(BaseModel):
    """One word with its timing. Used internally to split segments at speaker changes."""

    start: float
    end: float
    text: str


class SpeakerTurn(BaseModel):
    """A stretch of audio the diarizer attributes to one voice."""

    start: float
    end: float
    speaker: str


class TranscriptSegment(BaseModel):
    """A contiguous piece of transcript, optionally attributed to a voice."""

    start: float
    end: float
    text: str
    speaker: str | None = None
    #: Derived from the decoder's average log-probability. An input to the server's decision
    #: about whether this is believed or tentative, never the decision itself (§3.4).
    confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    words: list[Word] | None = None


class Transcript(BaseModel):
    language: str | None = None
    language_confidence: float | None = Field(default=None, ge=0.0, le=1.0)
    duration_seconds: float | None = None
    segments: list[TranscriptSegment] = Field(default_factory=list)

    @property
    def text(self) -> str:
        return " ".join(segment.text.strip() for segment in self.segments).strip()

    @property
    def speaker_count(self) -> int:
        return len({s.speaker for s in self.segments if s.speaker is not None})


# ---------------------------------------------------------------------------
# Speaker assignment — the part that is pure logic, and therefore tested.
# ---------------------------------------------------------------------------


def _overlap(a_start: float, a_end: float, b_start: float, b_end: float) -> float:
    return max(0.0, min(a_end, b_end) - max(a_start, b_start))


def speaker_at(start: float, end: float, turns: list[SpeakerTurn]) -> str | None:
    """The voice that occupies most of ``[start, end)``, or ``None`` if no turn touches it.

    Maximum overlap rather than midpoint or first match, because turns overlap in real
    conversation — people interrupt — and the midpoint of a word can land inside the shorter
    of two simultaneous turns.
    """
    best: tuple[float, str] | None = None
    for turn in turns:
        overlap = _overlap(start, end, turn.start, turn.end)
        if overlap <= 0.0:
            continue
        if best is None or overlap > best[0]:
            best = (overlap, turn.speaker)
    return None if best is None else best[1]


def assign_speakers(
    segments: list[TranscriptSegment], turns: list[SpeakerTurn]
) -> list[TranscriptSegment]:
    """Attribute each segment to a voice, splitting it where the voice changes.

    This is the whole reason word timestamps are requested. Whisper emits segments of five to
    thirty seconds chosen by its own decoder, and it has no notion of who is speaking, so a
    single segment routinely contains the end of one person's sentence and the start of
    another's. Labelling that segment with whichever voice overlaps it most would attribute
    half of it to the wrong person — and a transcript that confidently misattributes is worse
    than one with no speakers at all, because the mistake is invisible downstream.

    So each word is attributed on its own, consecutive words sharing a voice are regrouped,
    and the segment is emitted as one piece per run. A segment that arrived without words
    falls back to whole-segment overlap, which is the best that can be done with what is
    there.

    Timings are preserved exactly: a split piece keeps the boundary times of its own words.
    """
    if not turns:
        return segments

    result: list[TranscriptSegment] = []
    for segment in segments:
        if not segment.words:
            result.append(
                segment.model_copy(
                    update={"speaker": speaker_at(segment.start, segment.end, turns)}
                )
            )
            continue

        run: list[Word] = []
        run_speaker: str | None = None
        for word in segment.words:
            speaker = speaker_at(word.start, word.end, turns)
            if run and speaker != run_speaker:
                result.append(_piece(segment, run, run_speaker))
                run = []
            run_speaker = speaker
            run.append(word)
        if run:
            result.append(_piece(segment, run, run_speaker))

    return result


def _piece(source: TranscriptSegment, words: list[Word], speaker: str | None) -> TranscriptSegment:
    """One run of same-voice words, carrying its parent's confidence.

    The confidence is the decoder's for the whole segment. Splitting does not make the
    transcription more or less certain, so the value is inherited rather than recomputed —
    inventing a per-piece number would be a precision the model never expressed.
    """
    return TranscriptSegment(
        start=words[0].start,
        end=words[-1].end,
        text=" ".join(word.text.strip() for word in words).strip(),
        speaker=speaker,
        confidence=source.confidence,
        words=words,
    )


def relabel_speakers(segments: list[TranscriptSegment]) -> list[TranscriptSegment]:
    """Renumber voices ``speaker_1``, ``speaker_2``, … in order of first appearance.

    Diarizers emit their own labels (pyannote uses ``SPEAKER_00``) and the numbering carries
    no meaning — it falls out of clustering order and can differ between runs of the same
    audio. Renumbering by first appearance makes the labels stable, reader-friendly, and
    independent of which diarizer produced them, so a transcript stays comparable if the
    diarizer is ever swapped.
    """
    mapping: dict[str, str] = {}
    out: list[TranscriptSegment] = []
    for segment in segments:
        speaker = segment.speaker
        if speaker is not None and speaker not in mapping:
            mapping[speaker] = f"speaker_{len(mapping) + 1}"
        out.append(
            segment if speaker is None else segment.model_copy(update={"speaker": mapping[speaker]})
        )
    return out


# ---------------------------------------------------------------------------
# Providers
# ---------------------------------------------------------------------------


class TranscriptionProvider(ABC):
    """Turns an audio file into a transcript."""

    #: Recorded on the result so a later benchmark can compare models (§12.4) and so any
    #: claim derived from this transcript can name what produced it (§11.3).
    model_id: str

    @abstractmethod
    def transcribe(self, audio: Path, *, language: str | None = None) -> Transcript:
        """Transcribe one file. ``language`` is an ISO 639-1 hint; ``None`` auto-detects."""


class DiarizationFailed(RuntimeError):
    """The voices could not be told apart. The words are unaffected."""


class Diarizer(ABC):
    """Answers "who spoke when", without answering "who"."""

    model_id: str

    @abstractmethod
    def diarize(
        self,
        audio: Path,
        *,
        min_speakers: int | None = None,
        max_speakers: int | None = None,
        may_use_cpu: Callable[[], bool] = lambda: True,
    ) -> list[SpeakerTurn]:
        """``may_use_cpu`` is asked before a CPU run nobody planned for, which is far slower."""


class StubTranscriptionProvider(TranscriptionProvider):
    """Returns a fixed transcript. For tests and for exercising the job path end to end."""

    model_id = "stub-v1"

    def __init__(self, transcript: Transcript | None = None) -> None:
        self._transcript = transcript or Transcript(
            language="en",
            language_confidence=1.0,
            duration_seconds=1.0,
            segments=[TranscriptSegment(start=0.0, end=1.0, text="stub transcript")],
        )

    def transcribe(self, audio: Path, *, language: str | None = None) -> Transcript:
        return self._transcript.model_copy(deep=True)


class FasterWhisperProvider(TranscriptionProvider):
    """Whisper through CTranslate2 — see ``adr/0018-transcription-and-diarization.md``.

    Imported lazily so the worker starts, and ``echo``/``embed`` keep working, without torch
    or a model on disk.
    """

    def __init__(
        self,
        model_name: str = "large-v3-turbo",
        *,
        device: str = "auto",
        compute_type: str | None = None,
        vocabulary: list[str] | None = None,
    ) -> None:
        # Names and terms the model would otherwise spell as the nearest common word: a
        # project called "Robbie" comes back as "Robby", a colleague's surname as a noun.
        # Passed to Whisper as hotwords, a hint for the decoder and not a filter: a word that
        # is not said is not inserted.
        self.vocabulary = vocabulary or []
        try:
            from faster_whisper import WhisperModel
        except ImportError as error:  # pragma: no cover - depends on optional install
            raise RuntimeError(
                "ROBBIE_TRANSCRIPTION_PROVIDER=faster-whisper requires the 'transcription' "
                "extra: pip install -e '.[transcription]'"
            ) from error

        resolved_device = _resolve_device(device)
        # int8 on CPU is what makes CPU-only viable at all — roughly a quarter of the memory
        # and several times the speed of float32, for a word error rate difference that does
        # not show up in a voice note. float16 is the GPU equivalent.
        resolved_compute = compute_type or ("float16" if resolved_device == "cuda" else "int8")

        logger.info(
            "loading faster-whisper model=%s device=%s compute_type=%s",
            model_name,
            resolved_device,
            resolved_compute,
        )
        try:
            self._model = WhisperModel(
                model_name, device=resolved_device, compute_type=resolved_compute
            )
        except Exception as error:
            if resolved_device == "cpu":
                raise
            # A GPU that will not load is a reason to be slower, not a reason to do nothing.
            #
            # The usual cause is a host driver older than the container's CUDA runtime, which
            # neither `torch.cuda.is_available()` nor anything else here can see in advance —
            # it surfaces only when a model is actually placed on the device. Falling back keeps
            # transcription working; the warning is loud because a machine quietly running an
            # order of magnitude slower than its operator believes is its own kind of failure.
            logger.warning(
                "could not load faster-whisper on %s (%s); falling back to CPU. "
                "Set ROBBIE_TRANSCRIPTION_DEVICE=cpu to make this the intended configuration.",
                resolved_device,
                error,
            )
            resolved_device = "cpu"
            resolved_compute = compute_type or "int8"
            self._model = WhisperModel(
                model_name, device=resolved_device, compute_type=resolved_compute
            )

        self.model_id = f"faster-whisper/{model_name}"
        self.device = resolved_device

    def transcribe(self, audio: Path, *, language: str | None = None) -> Transcript:
        segments, info = self._model.transcribe(
            str(audio),
            language=language,
            beam_size=5,
            # Silero VAD, bundled. Whisper hallucinates fluent sentences over silence — it was
            # trained on speech and will produce speech — and a voice note that begins with
            # four seconds of pocket noise is exactly where that happens.
            vad_filter=True,
            # Needed to split a segment where the speaker changes; see assign_speakers.
            word_timestamps=True,
            hotwords=", ".join(self.vocabulary) if self.vocabulary else None,
        )

        out: list[TranscriptSegment] = []
        for segment in segments:
            out.append(
                TranscriptSegment(
                    start=float(segment.start),
                    end=float(segment.end),
                    text=segment.text.strip(),
                    confidence=_confidence_from_logprob(segment.avg_logprob),
                    words=[
                        Word(start=float(w.start), end=float(w.end), text=w.word)
                        for w in (segment.words or [])
                    ]
                    or None,
                )
            )

        return Transcript(
            language=info.language,
            language_confidence=float(info.language_probability),
            duration_seconds=float(info.duration),
            segments=out,
        )


def _allow_pyannote_checkpoint_globals() -> None:
    """Let torch unpickle a pyannote checkpoint without switching the pickle guard off.

    torch 2.6 made ``weights_only=True`` the default for ``torch.load``, and pyannote 3.x
    checkpoints are Lightning pickles that carry four non-tensor values: the torch version
    they were saved with, and the dataclass and two enums describing what the model predicts.
    None is on torch's default allowlist, so the load raises before a single weight is read
    and the diarizer never starts.

    The answer everywhere is ``weights_only=False``. That is not a trade worth making here:
    this process downloads model files over the network and runs them against other people's
    recordings, and disabling the guard would let any one of those files execute arbitrary
    code. Naming the four keeps the guard on for everything else — a checkpoint that carries
    a fifth thing still fails, loudly, which is the behaviour worth keeping.
    """
    import torch
    from pyannote.audio.core.task import Problem, Resolution, Specifications

    torch.serialization.add_safe_globals(
        [torch.torch_version.TorchVersion, Specifications, Problem, Resolution]
    )


class PyannoteDiarizer(Diarizer):
    """``pyannote/speaker-diarization-3.1``. Requires a Hugging Face token; see the ADR."""

    def __init__(
        self,
        model_name: str = "pyannote/speaker-diarization-3.1",
        *,
        token: str | None = None,
        device: str = "auto",
    ) -> None:
        try:
            import torch
            from pyannote.audio import Pipeline
        except ImportError as error:  # pragma: no cover - depends on optional install
            raise RuntimeError(
                "ROBBIE_DIARIZATION_PROVIDER=pyannote requires the 'diarization' extra: "
                "pip install -e '.[diarization]'"
            ) from error

        if not token:
            raise RuntimeError(
                f"{model_name} is gated. Accept its conditions on Hugging Face and set "
                "ROBBIE_HF_TOKEN. See adr/0018-transcription-and-diarization.md."
            )

        _allow_pyannote_checkpoint_globals()
        pipeline = Pipeline.from_pretrained(model_name, use_auth_token=token)
        # pyannote returns None when it cannot fetch the weights, having printed its own
        # advice to stdout on the way. Left alone that surfaces as
        # `'NoneType' object is not callable` on the first job that asks for speakers —
        # hours later, in a different log, attached to a recording rather than to the setup
        # step that was actually skipped.
        #
        # The step people skip is always the same one. A diarization pipeline is assembled
        # from several gated repositories and accepting the top-level one does not accept
        # the others, so the token that was just created reaches `speaker-diarization-3.1`
        # and stops at the segmentation model underneath it.
        if pipeline is None:
            raise RuntimeError(
                f"{model_name} would not load with this token. Every repository the pipeline "
                "is built from is gated separately, so accept all of them with the account "
                f"the token belongs to: {model_name}, pyannote/segmentation-3.0 and "
                "pyannote/wespeaker-voxceleb-resnet34-LM. See "
                "adr/0018-transcription-and-diarization.md."
            )
        self._pipeline = pipeline

        resolved = _resolve_device(device)
        #: Where it is meant to run; ``device`` is where it is now.
        self.wanted = resolved
        if resolved == "cuda":
            try:
                self._pipeline.to(torch.device("cuda"))
            except Exception as error:  # noqa: BLE001 - any GPU failure falls back to CPU, loudly
                # Same reasoning as FasterWhisperProvider: a GPU that will not take the model
                # is a reason to be slower, not a reason to hand back a conversation with no
                # speakers in it. Loud, because diarization on CPU is slow enough that nobody
                # should discover this configuration by watching a queue.
                logger.warning(
                    "could not place %s on the GPU (%s); diarizing on CPU, which is several "
                    "times slower than real time.",
                    model_name,
                    error,
                )
                resolved = "cpu"

        self.device = resolved
        self.model_id = model_name

    def diarize(
        self,
        audio: Path,
        *,
        min_speakers: int | None = None,
        max_speakers: int | None = None,
        may_use_cpu: Callable[[], bool] = lambda: True,
    ) -> list[SpeakerTurn]:
        kwargs: dict[str, int] = {}
        if min_speakers is not None:
            kwargs["min_speakers"] = min_speakers
        if max_speakers is not None:
            kwargs["max_speakers"] = max_speakers

        try:
            annotation = self._run(str(audio), kwargs, may_use_cpu)
            return [
                SpeakerTurn(start=float(turn.start), end=float(turn.end), speaker=str(label))
                for turn, _, label in annotation.itertracks(yield_label=True)
            ]
        except DiarizationFailed:
            raise
        except Exception as error:
            raise DiarizationFailed(f"diarization failed: {error!r}") from error

    def _run(self, audio: str, kwargs: dict[str, int], may_use_cpu: Callable[[], bool]):
        """Run the pipeline, on the CPU for this one job if the GPU cannot take it.

        Something else on the GPU may be holding it for a while, so running out is not a fault
        of the recording and a later job goes back to the GPU.
        """
        if self.wanted != "cuda":
            return self._pipeline(audio, **kwargs)

        import torch

        if self.device != "cuda":
            self._back_to_gpu(torch)
        if self.device == "cuda":
            try:
                return self._pipeline(audio, **kwargs)
            except torch.OutOfMemoryError as error:
                logger.warning("diarization ran out of GPU memory: %s", error)

        # Outside the handler: its traceback would keep the tensors alive.
        if not may_use_cpu():
            raise DiarizationFailed("the GPU is not available, and a CPU run would outlast the job")
        logger.warning("diarizing this job on CPU")
        try:
            torch.cuda.empty_cache()
            self.device = "cpu"
            self._pipeline.to(torch.device("cpu"))
            return self._pipeline(audio, **kwargs)
        finally:
            self._back_to_gpu(torch)

    def _back_to_gpu(self, torch) -> None:
        try:
            self._pipeline.to(torch.device("cuda"))
            self.device = "cuda"
        except Exception as error:  # noqa: BLE001 - tried again by a later job
            self.device = "cpu"
            logger.warning("could not move diarization to the GPU: %s", error)


# ---------------------------------------------------------------------------
# Audio decoding
# ---------------------------------------------------------------------------


def decode_to_wav(source: Path, destination: Path) -> Path:
    """Decode anything to 16 kHz mono PCM WAV.

    Both consumers want this, and doing it once is not only cheaper but avoids a real trap:
    faster-whisper decodes with PyAV and handles the m4a/AAC and Opus a phone or a watch
    actually produces, while pyannote reads through torchaudio, whose format support depends
    on which backend happens to be installed. Handing both a plain WAV removes a class of
    "works on my machine" from the pipeline.

    PyAV is imported lazily: it arrives with the transcription extra, and nothing else here
    needs it.
    """
    import av

    with av.open(str(source)) as inp, av.open(str(destination), mode="w", format="wav") as out:
        stream = out.add_stream("pcm_s16le", rate=SAMPLE_RATE)
        stream.layout = "mono"
        resampler = av.AudioResampler(format="s16", layout="mono", rate=SAMPLE_RATE)

        for frame in inp.decode(audio=0):
            for resampled in resampler.resample(frame):
                out.mux(stream.encode(resampled))
        # Flush the resampler, then the encoder. Dropping either truncates the tail, which
        # shows up as a lost final word rather than as an error.
        for resampled in resampler.resample(None):
            out.mux(stream.encode(resampled))
        out.mux(stream.encode(None))

    return destination


#: What an operator may write, and what CTranslate2 and torch actually accept.
#:
#: `gpu` is here because it is the obvious thing to type and CTranslate2 does not take it —
#: `ValueError: unsupported device gpu`, raised from inside a third-party library, is a poor
#: answer to a reasonable guess.
_DEVICE_ALIASES = {
    "auto": "auto",
    "cpu": "cpu",
    "cuda": "cuda",
    "gpu": "cuda",
    "nvidia": "cuda",
}


def _resolve_device(device: str) -> str:
    """The device to ask for, from what the operator wrote.

    Raises on a name that is neither an alias nor a real device, rather than passing it down to
    fail somewhere less legible. `auto` probes, and probing is allowed to fail: a machine with no
    torch, or with a driver too old for its CUDA runtime, is a CPU machine.
    """
    resolved = _DEVICE_ALIASES.get(device.strip().lower())
    if resolved is None:
        raise ValueError(
            f"ROBBIE_TRANSCRIPTION_DEVICE={device!r} is not a device. "
            f"Use one of: {', '.join(sorted(set(_DEVICE_ALIASES)))}."
        )
    if resolved != "auto":
        return resolved

    # CTranslate2 first, because it is the library that will actually run the transcription —
    # and because it is the one that is always here. `transcription` deliberately does not pull
    # torch (that is the `diarization` extra), so asking torch on a GPU image with only the
    # transcription extra installed answers "no CUDA" on a machine where CUDA works fine.
    try:
        import ctranslate2

        if ctranslate2.get_cuda_device_count() > 0:
            return "cuda"
    except Exception:  # noqa: BLE001, S110 - a failed probe means "ask torch next"
        pass

    try:
        import torch

        return "cuda" if torch.cuda.is_available() else "cpu"
    except Exception:  # noqa: BLE001 - probing itself can raise on broken drivers
        # Neither library is here, or probing itself raised — `torch.cuda.is_available()` does
        # that on some broken driver installs. Either way this is a CPU machine, and saying so
        # is better than refusing to start.
        return "cpu"


def _confidence_from_logprob(avg_logprob: float | None) -> float | None:
    """Average token log-probability as a 0–1 number.

    This is a monotone rescaling of what the decoder reported, not a calibrated probability
    that the words are right. It is useful for ranking segments and for setting a review
    threshold, and it is recorded as the model's own confidence (§11.3) so nothing downstream
    can mistake it for the server's judgement.
    """
    if avg_logprob is None:
        return None
    return max(0.0, min(1.0, math.exp(avg_logprob)))


# ---------------------------------------------------------------------------
# Construction
# ---------------------------------------------------------------------------


#: Whisper's prompt window is 224 tokens and hotwords share it with the previous text. A long
#: list crowds out the context that helps more, so the list is capped rather than trusted.
MAX_VOCABULARY_TERMS = 40
MAX_VOCABULARY_CHARS = 400


def parse_vocabulary(raw: str | None) -> list[str]:
    """``ROBBIE_TRANSCRIPTION_VOCABULARY``: comma-separated names and terms, deduplicated.

    Capped by count and length; what does not fit is dropped from the end with a warning, so
    the operator learns that the list was too long instead of wondering why a name was missed.
    """
    if not raw:
        return []
    terms: list[str] = []
    seen: set[str] = set()
    for part in raw.split(","):
        term = " ".join(part.split())
        if term and term.casefold() not in seen:
            seen.add(term.casefold())
            terms.append(term)
    kept: list[str] = []
    length = 0
    for term in terms:
        if len(kept) >= MAX_VOCABULARY_TERMS or length + len(term) > MAX_VOCABULARY_CHARS:
            logger.warning(
                "ROBBIE_TRANSCRIPTION_VOCABULARY is too long: kept %d of %d terms",
                len(kept),
                len(terms),
            )
            break
        kept.append(term)
        length += len(term) + 2
    return kept


def build_transcription_provider(name: str | None = None) -> TranscriptionProvider | None:
    """The configured provider, or ``None`` when transcription is switched off."""
    provider = (name or os.environ.get("ROBBIE_TRANSCRIPTION_PROVIDER", "none")).lower()
    if provider in {"none", "off", ""}:
        return None
    if provider == "stub":
        return StubTranscriptionProvider()
    if provider in {"faster-whisper", "faster_whisper", "whisper"}:
        return FasterWhisperProvider(
            os.environ.get("ROBBIE_TRANSCRIPTION_MODEL", "large-v3-turbo"),
            device=os.environ.get("ROBBIE_TRANSCRIPTION_DEVICE", "auto"),
            compute_type=os.environ.get("ROBBIE_TRANSCRIPTION_COMPUTE_TYPE") or None,
            vocabulary=parse_vocabulary(os.environ.get("ROBBIE_TRANSCRIPTION_VOCABULARY")),
        )
    raise RuntimeError(f"Unknown transcription provider: {provider}")


def build_diarizer(name: str | None = None) -> Diarizer | None:
    """The configured diarizer, or ``None`` when diarization is switched off."""
    provider = (name or os.environ.get("ROBBIE_DIARIZATION_PROVIDER", "none")).lower()
    if provider in {"none", "off", ""}:
        return None
    if provider == "pyannote":
        return PyannoteDiarizer(
            os.environ.get("ROBBIE_DIARIZATION_MODEL", "pyannote/speaker-diarization-3.1"),
            token=os.environ.get("ROBBIE_HF_TOKEN"),
            device=os.environ.get("ROBBIE_TRANSCRIPTION_DEVICE", "auto"),
        )
    raise RuntimeError(f"Unknown diarization provider: {provider}")
