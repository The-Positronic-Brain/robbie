# ADR 0018 — faster-whisper for transcription, pyannote for speakers, assembled directly

- **Status:** Accepted
- **Date:** 2026-08-28
- **Spec reference:** §2.5, §11.2, §11.3, §15.2, §18

## Context

§18's voice pipeline begins `push-to-talk → audio → resumable upload → transcription job →
transcript tentative`. Everything downstream — the intent classifier, the capture, the claims
extracted from it — reads the transcript, so its errors propagate into the memory and are
expensive to find later.

The constraints are unusually specific for this project:

- **Both devices.** There is a GPU here, and the same code has to run on a machine without
  one. A choice that is only good on CUDA is not a choice.
- **Multiple speakers.** Meetings and conversations, not only dictated notes.
- **Spanish and English.** The spec itself is Spanish. Anything English-only is disqualified,
  which is not obvious from benchmark tables where the English-only models look best.
- **Self-hosted and offline.** No API. A model that needs a licence server or a phone-home is
  not self-hostable, and §15.2 exists so that `secret` audio can be routed to the owner's own
  machine rather than to a cloud endpoint.

### What was considered

| Option                                                        | Verdict                                                                                                                                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **faster-whisper** — Whisper on CTranslate2                   | **Chosen for ASR.** int8 on CPU and float16 on GPU from one code path, word timestamps, bundled Silero VAD, no torch.                                                                                         |
| **WhisperX** — faster-whisper + wav2vec2 alignment + pyannote | Rejected as a package; adopted as a design. See below.                                                                                                                                                        |
| **whisper.cpp** / pywhispercpp                                | Best pure-CPU throughput and the smallest install, but its only diarization is `tinydiarize`: English-only and coarse. Fails the multi-speaker requirement outright.                                          |
| **NVIDIA NeMo** (Parakeet, Sortformer)                        | Parakeet is the fastest accurate ASR on a GPU, and `parakeet-tdt-0.6b-v2` is English-only. NeMo is a very large dependency built around CUDA; CPU inference is not what it is for. Fails the CPU requirement. |
| **OpenAI `whisper`** (the reference implementation)           | Same models, several times slower, no int8 path. Superseded by faster-whisper for every case here.                                                                                                            |
| **sherpa-onnx**                                               | Genuinely attractive: ONNX Runtime, no torch, ungated diarization models. Kept as the fallback if pyannote's gating becomes intolerable — its ASR model zoo is fiddlier and the Whisper ports lag.            |
| **pyannote.audio 3.1**                                        | **Chosen for diarization.** The accuracy reference for speaker diarization, and the model everything else is measured against.                                                                                |

### Why not WhisperX, given it already works elsewhere

WhisperX is the obvious answer — it is exactly this pipeline in one package, and it is in use
on another project here, so it is known to work. Three things decided against taking the
package while taking its design:

1. **Diarization has to be optional per job.** Most captures from a phone or a watch are one
   person talking for ten seconds, and diarizing those is pure waste — it roughly doubles the
   work for a question with one possible answer. WhisperX's value is the integrated pipeline;
   making half of it conditional means reaching past its interface anyway.
2. **The alignment step buys little here.** WhisperX's distinguishing feature is wav2vec2
   forced alignment for precise word timings. That matters for subtitles. What this pipeline
   needs word timings for is deciding where a speaker changes, and Whisper's own
   cross-attention timestamps — which faster-whisper exposes directly — are accurate enough
   for that at a fraction of the cost. Forced alignment also needs a _per-language_ model, so
   Spanish audio means another download and another version to track.
3. **Dependency surface.** This worker's defaults are deliberately torch-free so the pipeline
   is runnable and testable with no model download. WhisperX pins torch, torchaudio,
   transformers and ctranslate2 together, and those pins have a history of colliding with
   whatever else is in the environment.

So: faster-whisper and pyannote as separate, separately-optional pieces, with roughly fifty
lines of glue in `transcription.py` doing what `assign_word_speakers` does. If that glue ever
grows past what it is worth, adopting WhisperX is a small change and this ADR should be
revisited rather than defended.

## Decision

**ASR: `faster-whisper`, model `large-v3-turbo` by default.**

Turbo is multilingual, which `distil-large-v3` is not — the distilled models are English-only,
and that single fact removes the option that every English benchmark recommends. Device and
precision are detected rather than configured: `float16` on CUDA, `int8` on CPU. int8 is what
makes CPU-only viable at all, and the accuracy it costs does not survive contact with a voice
note recorded in a car.

Recommended by machine, all through `ROBBIE_TRANSCRIPTION_MODEL`:

| Machine               | Model                                | Notes                                                              |
| --------------------- | ------------------------------------ | ------------------------------------------------------------------ |
| GPU, ≥6 GB VRAM       | `large-v3-turbo`                     | The default. Use `large-v3` if accuracy matters more than latency. |
| GPU, ~4 GB VRAM       | `large-v3-turbo` with `int8_float16` | Set `ROBBIE_TRANSCRIPTION_COMPUTE_TYPE`.                           |
| Modern multi-core CPU | `small`                              | The practical ceiling for anything resembling responsiveness.      |
| Weak CPU, or a Pi     | `base`                               | Usable for dictation, poor on conversation.                        |

**Diarization: `pyannote/speaker-diarization-3.1`, off by default, requested per job.**

A job sets `diarize: true`, optionally with `min_speakers` / `max_speakers`. A worker with no
diarizer returns the transcript anyway, unlabelled, and marks the result
`diarization_unavailable` — see "Asking for speaker labels destroyed the transcript" below for
why this is not the permanent failure it started out as. Dropping a requested capability
_silently_ remains the thing to avoid; the fix was to report the absence rather than to destroy
the words.

pyannote's models are MIT-licensed but **gated**: using them means accepting their conditions
on Hugging Face and supplying a read token as `ROBBIE_HF_TOKEN`. That is real friction for a
project whose promise is that you can clone it and run it, and it is the main reason
`sherpa-onnx` stays on the list — its diarization models are not gated. The diarizer refuses
to construct without a token, so the friction lands at startup with an explanation rather than
on the first job with a stack trace.

The gate is also three gates. `speaker-diarization-3.1` is a recipe: it loads
`pyannote/segmentation-3.0` and `pyannote/wespeaker-voxceleb-resnet34-LM`, each gated on its
own, and accepting the conditions on the pipeline does not accept them on the models underneath
it. Hugging Face's answer to a token that reaches the recipe and not the ingredients is to hand
back `None` rather than to raise, which — left alone — becomes `'NoneType' object is not
callable` on the first job that asks for speakers: hours later, in a different log, attached to
a recording rather than to the setup step that was skipped. So a pipeline that comes back empty
raises at startup, naming all three repositories.

**Both are off by default.** A handler is registered only when its provider is configured, and
`capabilities` is derived from the registered handlers, so a worker announces `transcribe`
only when it can genuinely do it. This is what makes §15.2's routing meaningful: an
installation is a Pi that embeds and a GPU box that transcribes, described accurately to the
server, rather than every worker claiming everything and failing selectively.

### Three decisions inside the implementation

**Decode once, to 16 kHz mono WAV.** faster-whisper decodes through PyAV and handles the
m4a/AAC and Opus that phones and watches actually produce. pyannote reads through torchaudio,
whose format support depends on which backend is installed. Handing both a plain WAV removes a
class of "works on my machine", and it is cheaper than decoding twice.

**Split segments at speaker changes, do not label them wholesale.** Whisper picks segment
boundaries by its own decoder and has no notion of who is speaking, so a segment routinely
runs across a change of voice. Attributing it to whichever voice overlaps most puts half of it
in the wrong person's mouth, and nothing downstream can see the error. So each word is
attributed on its own and consecutive same-voice words are regrouped. This is the part of the
pipeline written here, and it is the part with tests.

**Speakers are anonymous and stay that way.** Labels are `speaker_1`, `speaker_2`, numbered by
first appearance. Diarization establishes that two voices are _different_; it does not
establish whose they are. Binding a voice to a person is a claim, and claims go through review
(§3.4, §11.3) — voice identification would additionally be biometric data, with everything
that implies for §19 and for anyone else recorded in the room.

### Corrections edit the segment in place, and keep what the model produced

A transcript is a machine's reading of a recording, and machines mishear names, jargon and
anything said over a passing bus. A transcript nobody can fix is one nobody should cite, so
`PATCH /v1/evidence/{id}/transcript` lets a person correct the words and the speaker labels.
Migration 0019 adds `original_content`, `original_speaker`, `edited_by` and `edited_at` to
`document_segments`.

**In place, not superseded** — which is the opposite of what §11.3 does for a claim, and the
difference is worth stating. A claim correction creates a new row and marks the old one
superseded, because a claim is an assertion the system believed and history has to survive its
revision. A transcript line is not an assertion; it is a reading of a span of audio, and
`claim_support.segment_id` cites _the span_. Fixing a misheard word does not move the span.
Superseding the row would break every citation into it, or force a rewrite of them, in order to
record a typo. What must survive is "what did the model actually produce, and who changed it",
and four columns answer that without touching anyone's citations.

The recording is unreachable from this endpoint. Audio is content-addressed evidence and the
transcript is derived material (§3.9) — editing the reading cannot alter the thing being read.
Restoring a line to exactly the model's output clears its marks, because a line that matches
what the machine said _is_ the machine's again.

Two consequences follow, and both are enforced rather than documented. Correcting a segment
nulls its `embedded_at` and enqueues `transcript.reembed`, because a vector describing words
nobody said any more keeps the note findable by them; full-text needs nothing, since
`search_vector` is generated from `content`. And a `transcribe` job that completes against a
transcript a person has already corrected is **refused permanently** rather than applied: the
completion path rebuilds segments by deleting and re-inserting them, so a re-transcription
after a model change would otherwise discard a person's work silently. A person's reading of a
recording outranks a model's (§3.4).

### A worker re-authenticates; a note knows its own length

Two operational faults found by running the stack for an afternoon, both of which looked like
transcription being broken:

**The compute worker authenticated once, at startup.** Its client-credentials token has a
lifetime and the process outlives it, so the first request after expiry got a 401 and so did
every request after that — forever. The container stayed up, kept polling, kept logging, and did
no work at all. `BrainClient._send` now re-authenticates once on a 401 and retries; a 401 that
survives a fresh token is a revoked credential (§7.5) rather than an expiry, and retrying that in
a loop would turn an operator's mistake into a denial of service against their own token
endpoint.

### Running it on a GPU is an overlay, not a setting

`ROBBIE_TRANSCRIPTION_DEVICE=cuda` on the default stack cannot work, and the reason is worth
stating because the variable makes it look like it should: the default worker image is
`python:3.12-slim` with no CUDA libraries in it, and the default compose service reserves no GPU.
Both are deliberate — the base image is ~150 MB and a CUDA one is measured in gigabytes, and a
self-hosted installation must not require a graphics card to transcribe a voice note.

So the GPU path is `infra/compose/docker-compose.gpu.yml`, an overlay that swaps in
`Dockerfile.python-cuda` and reserves the device. It also raises the default model, because
`small` is a concession to CPU that no longer applies.

The CUDA version in that image is load-bearing rather than incidental. A Blackwell card is
compute capability 12.0, and a CUDA runtime older than 12.8 has no kernels for it — the failure
is a driver or "no kernel image" error at model load, which reads like a broken installation
rather than an unsupported one. `cudnn` rather than `base` for the same class of reason:
CTranslate2 links cuDNN and cuBLAS when the model loads, not when the process starts.

**A device name took down the whole worker.** Providers are built at import, so
`ROBBIE_TRANSCRIPTION_DEVICE=gpu` — which CTranslate2 does not accept, though it is the obvious
thing to type — raised during module load and crash-looped the container, taking `echo` and
`embed` with it. Neither has any use for a GPU.

Three changes. `gpu` and `nvidia` are accepted as names for `cuda`, and an unrecognised name now
fails immediately naming the valid ones instead of surfacing from inside a third-party library.
A CUDA device that will not load falls back to CPU with a warning — the usual cause is a host
driver older than the container's CUDA runtime, which nothing can detect before a model is
actually placed on the device, and a transcript arriving slowly beats no transcript. And a
provider that cannot be built at all no longer propagates: §15.2 already says "capabilities
describe this machine rather than this codebase", so the worker logs the reason, does not
announce the capability, and keeps doing everything else it can.

**Asking for speaker labels destroyed the transcript.** A job with `diarize` on a worker with no
diarizer raised a permanent failure, on the theory that the server would route the retry to one
that had a diarizer, or accept a transcript without speakers. Neither was implemented, and there
is no second worker — so ticking "more than one person" produced a note marked `failed` with no
words at all. The primary artefact was destroyed to protect a secondary one.

The job's `required_capability` is `transcribe`, and the worker announced `transcribe` (§15.2):
it can do what it was asked to do. It now does it, returns the words unlabelled, and sets
`diarization_unavailable` on the result — which the server records on the note, and both
interfaces show, because quietly passing a conversation off as a one-voice recording is the
other way to get this wrong.

**A note had no length until a transcript gave it one.** `duration_ms` was absent from
`CreateUploadBody`, so every client measured the recording to stop its own clock and then threw
the number away — leaving notes reading "0:00" while they waited, and permanently on an
installation with transcription switched off. It is now declared with the upload, and the
transcript's own duration overwrites it on arrival, being the more accurate of the two.

### Diarization on the GPU: torch is pinned, and pinned to a CUDA version

The GPU image (`infra/compose/Dockerfile.python-cuda`) installs torch from the CUDA 12.8 wheel
index rather than from PyPI, at an exact version, and only when the `diarization` extra is
requested. Both halves of that are compatibility rather than preference.

PyPI's plain `torch` is built against whatever CUDA the PyTorch project currently defaults to,
and that default has moved on to CUDA 13. This image is a CUDA 12.8 runtime because that is
what CTranslate2 — the library faster-whisper runs on — links its cuDNN from, and the worker
imports both libraries into one process. A default wheel puts two CUDA generations of cuDNN in
one address space and leaves it to load order which one answers.

The exact version matters for the card rather than the image. A Blackwell GPU is `sm_120`, and
a torch wheel built without `sm_120` kernels installs cleanly, reports `cuda.is_available()` as
true, and then fails on the first real operation with "no kernel image is available for
execution on the device" — a message that reads like a driver problem and is not one.

The pin sits at 2.8.0 rather than at the newest `+cu128` build, and that upper bound was found
by running the image rather than by reading anything: torchaudio 2.9 removed `AudioMetaData`,
which pyannote.audio 3.x imports at module scope, so the worker started, announced
`transcribe`, and logged an `AttributeError` from inside `pyannote/audio/core/io.py` where a
diarizer should have been. Raising the pin means checking two things — that the cu128 index
publishes the version, and that pyannote still imports against its torchaudio.

For the same reason `pyannote.audio` is held below 4.0. Version 4 replaces torchaudio with
torchcodec, whose builds are matched to an exact torch version _and_ need FFmpeg shared
libraries this image does not carry. Adopting it is a decision that belongs here, not a range
that drifts across a generation.

`huggingface_hub<1` is part of the same pin, one layer further down. pyannote 3.x fetches its
pipeline with `hf_hub_download(..., use_auth_token=...)`, an argument that function never
actually had: `@validate_hf_hub_args` translated it to `token`, and huggingface_hub 1.0 removed
the translation. So the image built, pyannote imported, and the diarizer died on
`hf_hub_download() got an unexpected keyword argument 'use_auth_token'`.

Three pins, then, and every one was found by starting the container rather than by reading a
changelog: each failure was in a dependency the code does not name, and each one left the
worker announcing `transcribe` and quietly not diarizing. That is the intended degradation
(§15.2) and it is also why the failures were quiet — the log line is the only place they
appear, which is the argument for the worker-health surface that is still unbuilt.

Nothing about the CPU image changes: without `diarization` in `ROBBIE_AI_WORKER_EXTRAS` no
torch is installed at all, which is the whole reason the extras are separate.

## Consequences

Easier: transcription runs on whatever hardware is present, with one code path and one
configuration switch. The provider seam matches the embeddings one, so a future NeMo or
sherpa-onnx provider is a new class, not a refactor. Nothing about the server changes when the
model does — a transcript is a proposal either way.

Harder: two more optional dependency sets to keep working, and the gated pyannote models are a
setup step that cannot be automated away. Diarization on CPU is slow enough that in practice
it wants the GPU box, which makes §15.2 routing load-bearing rather than theoretical.

Accepted risk: `avg_logprob` is reported as segment confidence. It is a monotone rescaling of
what the decoder reported, not a calibrated probability that the words are right, and it will
be tempting to threshold on it as though it were. It is recorded as the _model's_ confidence
precisely so that nothing downstream can mistake it for the server's judgement (§11.3).

Addendum (2026-12-17), two things found by recording real notes on a phone:

- `faster-whisper` 1.2.1 opens audio with an argument PyAV 19 removed, so an unpinned install
  failed every transcription with a `TypeError`. The `transcription` extra holds PyAV below 19.
- Proper nouns come back as the nearest common word (the project's own name, spoken, was
  written "Robby"). `ROBBIE_TRANSCRIPTION_VOCABULARY` lists names and terms that reach the
  decoder as Whisper hotwords: a hint, not a filter, capped at 40 terms and 400 characters
  because it shares the prompt window with the preceding text. It is set per worker, which in
  a self-hosted install is per person; a vocabulary stored per person on the server is not
  built.

## What this does not include

The transcribe handler is complete and the worker announces the capability. The server side of
§18 is not built: there is no `POST /v1/uploads`, so no audio can reach the object store, and
nothing enqueues a `transcribe` job or applies its result. That work is listed in
[ADR 0017](./0017-mobile-and-watch-clients.md) as what has to exist before any mobile client
is useful, and it is the same list.

## Addendum: a GPU that cannot take diarization

When the GPU runs out of memory while diarizing, that job frees the cache and diarizes on the
CPU, and the pipeline goes back to the GPU afterwards; if that move fails, a later job tries
again. A lease cannot be extended, so such a CPU run is only started when a generous estimate
(a minute, plus four seconds for each second of audio) fits in what is left of it. Otherwise,
and for any failure of the diarizer, the transcript is returned at once without speakers, marked
`diarization_unavailable`. A worker configured for the CPU is not bounded this way.
