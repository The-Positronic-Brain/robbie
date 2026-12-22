# ADR 0031 — Deleting a note erases it

- **Status:** Accepted
- **Date:** 2026-12-22
- **Spec reference:** §1 (olvido), §19.2, §19.5

## Context

A person could correct a note and retract what was made of it, but not take the note back. Its
words are not in one place: they are copied into derived text, claims, the journal, job queues,
context packs and notifications. Several of those are append-only.

## Decision

`DELETE /v1/evidence/{evidenceId}` erases a note of any kind, in one transaction. A marker on the
row would leave the words where they are, so nothing is only hidden. There is no undo.

**Who.** The person who captured it, also through their own device, while they can still write in
that space, or an owner of the space. Never an agent. Administering the installation gives no say.

**One function.** `app_erase_note` (migration 0037) is the only way past the append-only rules. It
takes a note's id and nothing else; who is asking comes from the session. No table gains an UPDATE
or DELETE policy.

**Claims.** A row of support rests on a note through its evidence, a line of it, or an observation
of it (`app_support_notes`, used here and by the walk of a withdrawal). A claim is erased when the
note was what it rested on: no other live source, and not a
person's own word (`source_type = 'user'`: written, corrected or accepted on their word). A model's
or agent's rewording with no source of its own goes with the claim it reworded. A claim with another
basis stays, loses this citation and is marked "One of its sources was deleted." What depends on an
erased claim is marked by the same walk as a withdrawal (ADR 0012, ADR 0028).

**Entities** that no remaining claim, mission or relation names are erased with their names.

### Where a note's words are stored

| Place                                                                                                                | What happens                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `evidence` (title, derived title, metadata, content hash, ingest error)                                              | row deleted                                                                                                            |
| `evidence_versions.text_content`, `documents`                                                                        | deleted with the note                                                                                                  |
| `document_segments` (content, original content and speaker, redacted text, headings, `search_vector`)                | deleted                                                                                                                |
| `segment_embeddings.embedding`                                                                                       | deleted with the segments                                                                                              |
| `claims` that rested on it (statement, reasons, metadata), their support, dependencies, entity links, contradictions | deleted                                                                                                                |
| `claim_support.excerpt` on claims that stay                                                                          | rows citing only the note deleted; a row that also names another note loses the deleted reference and its excerpt      |
| `claims.needs_review_reason` of claims that rested on an erased one                                                  | replaced with a fixed sentence                                                                                         |
| `entities`, `entity_aliases` nothing else names; `relations` of erased claims                                        | deleted                                                                                                                |
| `observations` of the note or of one of its lines, `intents`, `artifacts`                                            | deleted                                                                                                                |
| `mission_evidence`                                                                                                   | deleted; missions stay, their revision moves                                                                           |
| `commands.payload`, `rejection_reason`                                                                               | emptied                                                                                                                |
| `events.payload`, `audit_entries.detail`, `idempotency_keys.result`                                                  | ids, instants, numbers and fixed vocabulary kept, every other string blanked                                           |
| `outbox_jobs.payload`, `last_error`                                                                                  | blanked; waiting jobs closed. A run records its outcome only while it still holds the lease                            |
| `ai_jobs.payload`, `last_error`; `ai_job_attempts.result`, `error_message`                                           | blanked; waiting and leased jobs cancelled. A batch of claim statements keeps the other claims and is queued again     |
| `context_requests`, `context_compilations.content`, `context_items` that used the note or an erased claim            | deleted                                                                                                                |
| `notifications` about the note or an erased claim                                                                    | deleted                                                                                                                |
| `upload_sessions` (title, intent, declared hash)                                                                     | cleared; the session stays completed                                                                                   |
| `objects` row                                                                                                        | deleted when no note of the space has the same content                                                                 |
| the file in the object store                                                                                         | removed by brain-worker after the commit (`object.remove`), once no row anywhere holds that digest; retried until done |
| `idempotency_keys.payload_hash`, `commands.payload_hash`                                                             | kept: a digest, needed to answer a replay                                                                              |
| logs                                                                                                                 | brain-api logs no bodies. Worker logs may quote an error and are not rewritten                                         |
| backups                                                                                                              | keep the note until they expire                                                                                        |

No trigger forbade a delete; append-only was, and remains, the absence of RLS policies.

**Work in flight.** Jobs are locked before the note, in the order a completion takes them. A result
that arrives afterwards is a 404, which `ai-worker` drops without retrying. A replay of the command
that captured the note is answered from the idempotency record and creates nothing.

### Writers that had read the note first

A writer that reads words in one statement and writes them in a later one could put them back after
the erasure had looked for them. One guard covers this: **every tenant transaction holds an
advisory lock on each of its spaces, shared, from its first statement** (`withTenantTransaction`),
and the deletion holds its space's alone. So a writer has either committed before the erasure looks,
or starts after it and finds nothing. The lock order is: space, then job rows, then note, claims and
entities, then the journal. Nobody takes it after a row lock, so it adds no cycle. The rule that
follows: **read the words and write them in one tenant transaction.**

| Writer                                                                                                                                                                                                                                                                                                                                                                 | Why it is safe                                                                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Every command (`executeCommand`): captures and their duplicate detection, transcript corrections, claim propose, accept, reject, retract, correct, confirm, contradictions, decisions, open loops and proposed answers, outcomes, missions, note links, entity merge, split, rename and names, rereads of corrected notes, the phone's queued batch, agents' proposals | one tenant transaction for reads, rows, `commands`, `events`, `audit_entries`, `outbox_jobs` and `idempotency_keys`                                                                |
| Context compiler (packs, agents' included)                                                                                                                                                                                                                                                                                                                             | reads and inserts in one tenant transaction                                                                                                                                        |
| Notifications of a transcript ready or failed                                                                                                                                                                                                                                                                                                                          | **changed:** the title was read in one transaction and written in another; now one                                                                                                 |
| Upload completion                                                                                                                                                                                                                                                                                                                                                      | **changed:** the session is marked completed with the capture, not after it                                                                                                        |
| brain-worker jobs: index, transcribe, re-embed, extract, reread                                                                                                                                                                                                                                                                                                        | `runJob` runs each in one tenant transaction                                                                                                                                       |
| Worker completions: embeddings, transcript, claims, entities, title                                                                                                                                                                                                                                                                                                    | every writing transaction holds the job's lease (migration 0024), and the erasure ends the job. A step that reads in an earlier transaction checks the lease again where it writes |
| Worker failures                                                                                                                                                                                                                                                                                                                                                        | the message is stored under the job's lease; `evidence.ingest_error` updates a row that is then gone                                                                               |
| Entity backfill, title backfill, derived titles                                                                                                                                                                                                                                                                                                                        | read and write in one tenant transaction                                                                                                                                           |
| Change feed, broadcaster, search, review queue, briefs, suggestions, graph                                                                                                                                                                                                                                                                                             | store nothing. Search runs `READ ONLY` and takes no lock, so a slow reranker holds nothing back                                                                                    |

**Telling clients.** The change feed carries `evidence.deleted`, whose aggregate is the note, and
`mission.evidence_removed` for each mission. Both carry ids only. Clients drop their copies.

## Consequences

- A deletion waits for the transactions open in its space, and those that start meanwhile wait for
  it. A writer must go through `withTenantTransaction`; a system transaction that copies a note's
  words would not be covered.
- Going down removes the functions and cannot bring anything back. It is refused while a deleted
  note's file is still waiting to be removed.
- The journal no longer replays to the text a deleted note once had.
- What a person wrote themselves stays, even when they wrote it after reading the note: decisions,
  open questions, proposed answers, mission titles, claims typed by hand. Nothing records that they
  came from the note.
- A claim marked because a source was deleted keeps its wording, which may repeat that source.
- As with a withdrawal, only claims the person deleting can see and write are marked.
- A name an entity got from the note stays when something else still names that entity.

## Alternatives considered

| Alternative                                            | Why it lost                                                                               |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Set `deleted_at` and hide                              | The words remain; the person asked for them to be gone                                    |
| Encrypt each note with its own key and destroy the key | Claims, packs and the journal hold copies; search needs the text                          |
| Delete journal rows                                    | Events and jobs reference commands, and who did what would be lost                        |
| Each writer locks the rows it read                     | Every new writer must remember which rows, in which order; RLS refuses a lock to a reader |
| Let brain-worker erase later                           | A window in which the note is half there, and two sets of rules                           |
