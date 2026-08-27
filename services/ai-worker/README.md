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

**Protocol boundary only.** The `echo` handler exercises lease → execute → complete; there is
no model inference yet.

Transcription (faster-whisper), OCR, embeddings and structured extraction arrive in Fase 3
(spec §27), each registered in `HANDLERS`. The five endpoints this client calls are not yet
implemented on the server side either — that is Epic G (`G03 worker auth`, `G04
lease/heartbeat`).

The boundary exists now because it is much easier to keep a process out of the database than
to remove it later, once a convenient library example has put a connection string in it.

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
ruff check . && pytest
```
