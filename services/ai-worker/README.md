# ai-worker

The compute worker of spec §2.5 — **outside** the Brain Server's trust boundary.

|                           | `brain-worker`                     | `ai-worker` (this)                     |
| ------------------------- | ---------------------------------- | -------------------------------------- |
| Language                  | TypeScript                         | Python                                 |
| Database access           | Yes, connects to PostgreSQL        | **Never**                              |
| How it gets work          | Leases from `outbox_jobs` directly | HTTP `/v1/workers/jobs/lease`          |
| Authenticates as          | A database role                    | A service principal (§7.5)             |
| Can write cognitive state | Yes, within the job's tenant scope | No — returns proposals (§3.4)          |
| Runs where                | Beside the Brain Server            | Anywhere: an RTX box, a Pi, a GPU host |

## Status

Three handlers, and a worker announces only the ones it can actually run:

| Job type     | Provider                          | Default            |
| ------------ | --------------------------------- | ------------------ |
| `echo`       | none                              | always on          |
| `embed`      | hashing, or sentence-transformers | always on, hashing |
| `transcribe` | faster-whisper (+ pyannote)       | **off**            |

`capabilities` is derived from the registered handlers, so it describes this machine rather
than this codebase. An installation without the transcription extra never announces
`transcribe`, and §15.2 routes audio to a machine that can do the work. That is the point: a
worker that claims a capability and then fails every job is worse than one that never claims
it.

OCR and structured extraction join the same way.

## Why the constraints are shaped this way

Spec §15.2 routes jobs by sensitivity: a document classified `secret` may only ever reach a
worker whose `sensitivity_ceiling` allows it — in practice, the owner's own machine, never a
cloud provider. That routing decision is only trustworthy if a worker cannot reach past the
job it was handed, which is why this process gets no database credentials, no space ids and
no ability to enumerate storage.

## Development

```bash
python -m venv .venv && . .venv/bin/activate
pip install -e ".[dev]"
ruff check . && ruff format --check . && pytest
```

### Turning transcription on

```bash
pip install -e ".[dev,transcription]"          # speech to text — no torch
pip install -e ".[dev,transcription,diarization]"   # + who spoke when — brings torch
```

Then set `ROBBIE_TRANSCRIPTION_PROVIDER=faster-whisper` (see `.env.example` for the model and
device options). The device is detected: `float16` on CUDA, `int8` on CPU. On a CPU-only
machine set `ROBBIE_TRANSCRIPTION_MODEL=small` — the default `large-v3-turbo` is chosen for a
GPU, and `distil-large-v3` is not an option here because the distilled models are English-only.

Diarization additionally needs a Hugging Face token: pyannote's models are MIT but gated, so
accept their conditions and set `ROBBIE_HF_TOKEN`. Without it the diarizer refuses to start,
rather than failing on the first job that asks for speakers.

For a CUDA build of torch, install it from PyTorch's own index before the extras — the PyPI
wheel is CPU-only on Linux.

See [ADR 0018](../../adr/0018-transcription-and-diarization.md) for why these models and not
the others, and what the tests actually cover.
