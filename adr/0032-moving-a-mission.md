# 0032 — Moving a mission to another space

Status: accepted (2026-12-22). Migration 0038, security-sensitive.

## Context

A mission created in the wrong space, or one that stops being private, has to go elsewhere,
possibly to another organization. Everything is scoped by space (spec §3.5), and notes, claims
and entities belong to the space where they were said: moving a mission must not carry their
words to people who could not read them, nor leave the mission visible where it no longer is.

## Decision

`POST /v1/missions/{id}/move` moves the mission, with what people wrote in it, in one
transaction. One `SECURITY DEFINER` function (`app_move_mission`, fixed `search_path`, not
executable by `PUBLIC`) decides and does it, taking who is asking from the session. It holds
both spaces' erasure locks alone, in id order (ADR 0031), so nothing else writes in either
meanwhile and two opposite moves cannot deadlock.

Who: the mission's creator (`missions.created_by`) while they can write where it is, or an owner
of that space; and they must be able to write in the target. Never an agent, and an
administrator only as anyone else.

## What happens to everything that names a mission

| Where                                                                               | What happens                                                                              |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `missions`                                                                          | Moves. `intent_id` is cleared, and so is a state reason an agent gave                     |
| `open_loops` a person wrote                                                         | Move. An agent's pending or unconfirmed answer is dropped, and the question is open again |
| `decisions`, `decision_options`, `outcomes` a person wrote                          | Move. A reference to one that did not is cleared                                          |
| `open_loops`, `decisions`, `outcomes`, `artifacts` an agent wrote                   | Withdrawn (soft-deleted) and unlinked: they may repeat what stays                         |
| `artifacts`, `plan_nodes`, `plan_edges` of a person                                 | Move; an artifact loses its note                                                          |
| `mission_links`                                                                     | Deleted: a dependency cannot cross spaces                                                 |
| `mission_members`                                                                   | Agents, and people who cannot read the target, are removed                                |
| `grants` on the mission                                                             | Deleted                                                                                   |
| `claims`, `evidence`                                                                | Stay; `mission_id` cleared                                                                |
| `mission_evidence` (links and dismissals), `mission_entities`                       | Deleted                                                                                   |
| `upload_sessions.intent`                                                            | `mission_id` removed, so the upload still completes                                       |
| `intents.promoted_to`                                                               | Cleared                                                                                   |
| `context_requests`, `context_compilations`, `context_items` about the mission       | Deleted; compiled again on demand                                                         |
| `notifications` about the mission or what moved                                     | Move for who can read the target, deleted for the rest                                    |
| `aggregate_versions`                                                                | Move; the mission's version goes up by one                                                |
| `events`, `commands`, `audit_entries`, `idempotency_keys`, `outbox_jobs`, `ai_jobs` | Stay where they happened                                                                  |
| Contradictions, claim dependencies                                                  | Stay: they are between claims                                                             |
| Suggestions, briefs, the graph, search                                              | Computed when read, so they follow                                                        |

The change feed gets `mission.moved_away` in the source and `mission.arrived` in the target,
with the mission's id and nothing else.

## Consequences

- The timeline read from the target starts at the arrival: earlier events stay in the space they
  happened in. Someone who reads both spaces sees the whole history.
- The source's feed and audit keep the history they had, titles included.
- Links are not restored by moving back.
- A command queued on a phone for the old space finds no mission there and is refused. A request
  that names only the mission follows it, under its permissions in the new space.
- Going down removes the functions; a mission already moved stays where it is.
