# API

The machine-readable contract is [`openapi.json`](openapi.json), generated from the same
TypeBox schemas Fastify validates with (`pnpm openapi:generate`). CI fails on drift.

This page covers what OpenAPI cannot express.

## Every request

| Header                          |                                                               |
| ------------------------------- | ------------------------------------------------------------- |
| `Authorization: Bearer <token>` | Required on all `/v1/*` routes                                |
| `X-Robbie-Organization: <uuid>` | Required. Selects the tenant — **never inferred server-side** |

A user belongs to several organizations (§7.1 gives everyone a personal one), so there is no
"current" organization on the server. A server-chosen default is how work lands in the wrong
tenant.

## Signing in

Three kinds of bearer token stand for a person and work on the same routes. A fourth is an agent's:

| Token                  | From                                                                                                        | Ends                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Local session (`rbs_`) | `POST /v1/auth/login`, `POST /v1/auth/setup` ([ADR 0026](../adr/0026-local-accounts-and-private-spaces.md)) | After 30 days, 7 days unused, on sign-out, reset or disabling                 |
| Device session         | `POST /v1/devices/tokens` ([ADR 0019](../adr/0019-device-credentials.md))                                   | Within the hour, or when the device is revoked                                |
| OIDC token             | The configured provider, or the dev issuer in development                                                   | When the provider says                                                        |
| Agent (`rba_`)         | `POST /v1/agents` ([ADR 0029](../adr/0029-an-agent-has-its-own-identity.md))                                | At `expires_at` if it has one, when replaced or revoked, or with a setup code |

`login` and `setup` need neither header above. Their answer has `organization_id`, which is what to
send as `X-Robbie-Organization`, and `organizations` when there are several. Both give one 401 for
every reason, and 429 with `retry-after` after 30 attempts from an address, or 10 failed ones on one
username from one address, in 15 minutes. A username tried more than 50 times from anywhere answers up
to 5 seconds late, and still answers. 503 with `retry-after` means too many passwords are being
checked at once; the attempt was not counted as a failed one. `POST /v1/auth/password` answers 403, not 401, to a wrong current password:
the session is still good.

An organization role says who may administer people (`/v1/admin/people`, never from a device session).
It gives no access to a space. `GET /v1/me` lists the spaces the caller can use, each with its `kind`
and the caller's `role` in it.

`GET /v1/people` has the caller and whoever shares a space with them that is not personal, whatever the
caller's role; guests get 403. `POST /v1/spaces/{spaceId}/members` takes `role` and exactly one of
`user_id`, for somebody in that list, or `username`, matched after trimming and lower-casing. Anybody who
cannot be added is one 404. After 10 attempts by username in 15 minutes it answers 429 with
`retry-after` ([ADR 0030](../adr/0030-people-are-known-through-shared-spaces.md)).

## Agents

An agent acts for the person who created it, in the spaces they named ([how to use one](agents.md)). It
reaches these routes and gets 403 on every other: `POST /v1/search`, `POST /v1/context/compile`,
`GET /v1/claims/{id}/provenance`, `GET /v1/missions/{id}/timeline`, `POST /v1/captures`,
`POST /v1/claims/proposals`, `POST /v1/decisions`, `POST /v1/outcomes`.

- `GET` and `POST /v1/agents`, `PATCH` and `DELETE /v1/agents/{id}` and `POST /v1/agents/{id}/token` are
  the person's, about their own agents only; another person's is 404. A device session can list them and
  not change them.
- A capture by an agent is stored as `model`. Declaring any other `source_type` is 400. A `mission_id` is
  kept as a record of what it was for and links nothing.
- A decision or an outcome by an agent is `proposed`. `verified_by` of an outcome defaults to
  `agent_report`; `user_assertion` is 400, and so is a proposal with a `job_id`.
- Claims (review queue, provenance) and timeline entries have `agent`: `{id, name, acts_for: {id,
display_name}}`, or null when no agent made them.
- Retracting or correcting a claim answers with `spared_settled`: the claims that depend on it and were
  left as they are, because a person had settled them and an agent asked. Always empty for a person.
- A `client_command_id` belongs to the caller who used it and to that kind of command. Sent by another
  person or agent, or for another command, it is 409 even when the payload is the same.

## Two rules that shape every endpoint

**Every write is a command** (§3.2). Writes carry a `client_command_id` generated by the
client, which is the idempotency key. Replaying it returns the original result rather than
doing the work twice — that is what lets a phone flush its outbox after a tunnel without
duplicating a voice note. Reusing the id with a _different_ payload is a 409, not a silent
overwrite.

**Every query names its scope** (§3.6). `space_ids` is required and has no default. There is
no implicit search-everything, and a request without scope is refused rather than narrowed.

## Notes

A note is any live evidence a person captured or imported, recordings and typed text alike.
`GET /v1/notes?space_ids=` lists them and `GET /v1/notes/{id}` returns one with its `segments`.
Visibility is that of the voice-note routes, which list recordings only and are unchanged. A note
that is missing and one the caller cannot read are the same 404. Audio playback and transcript
detail stay at `/v1/evidence/{id}/audio`.

- Newest first by `captured_at` (`occurred_at` of the capture, else when it was stored), then id.
  Pass `next_cursor` back as `cursor` with the same filters; a bad cursor is 400. `limit` is 1 to
  100, default 50. `total` counts everything matching the filters.
- Filters: `kind` (`audio` or `text`), `mission_id`, `before` and `after` (both exclusive, on
  `captured_at`), and `q`.
- `q` is split on spaces and every word must appear, as a whole or part of a word, in the title,
  the derived title, a heading or the text. Case and accents are ignored (`ñ` matches `n`). There
  is no ranking and no wildcard. Use `POST /v1/search` for ranked results.
- `preview` is the first 160 characters of the redacted text, and `q` searches the redacted text,
  so a detected secret appears in neither. `segments` are the words as written, like a transcript.
- A note still being processed is listed, with its `ingest_state`. A null `preview` with an
  `ingest_state` before `segmented` means "still being processed": its text has not been scanned
  for secrets yet, so the list does not show it and `q` finds the note by title only.
- On the detail, `unprocessed_text` is the text as captured while a note has no segments, so a
  typed note can be read at once. It is null once there are segments, and always for audio.
- `claims` counts the claims the note supports: `proposed` (including tentative), `accepted`, and
  `in_doubt` (either of those flagged for review, not counted again in the other two).

## Deleting a note

A note can be erased for good ([ADR 0031](../adr/0031-deleting-a-note-erases-it.md)). People only,
online only: a client must never queue it.

- `GET /v1/evidence/{id}/deletion` → `{can_delete, claims_deleted, claims_flagged, missions}`: what
  deleting it now would do. 404 when the note cannot be read.
- `DELETE /v1/evidence/{id}`, no body → `{claims_deleted, claims_flagged}`. 404 when it cannot be read
  or is already gone, 403 when it can be read but is not the caller's to delete: that takes the
  person who captured it, while they can write there, or an owner of the space.

The recording, text, transcript, title, metadata, embeddings and every copy of the words go.
Claims that rested only on the note go too; claims with another source, or accepted on a person's
word, stay and are marked "One of its sources was deleted." The change feed carries
`evidence.deleted` (`aggregate_id` is the note) so other clients drop their copies. There is no
undo. Backups keep the note until they expire.

## Note titles

A note's `title` is whatever a person gave it. When they gave none, the server derives one so a
client never has to show "Untitled note", and reports it in the same field:

- `title` is `COALESCE(person title, derived title)`, and `title_is_auto` (optional boolean) is
  `true` when it is the derived one. A client may show a derived title differently (italics, a
  rename prompt). A client that ignores `title_is_auto` keeps working. `title` is still `null`
  when a note has no title and nothing to derive one from (an empty transcript, say).
- It appears on voice notes (`GET /v1/evidence/audio`, `GET /v1/evidence/{id}/audio`), on search
  hits and related evidence, and as the label of an evidence node in the belief graph.
- The derived title is stored beside the person's title (`evidence.auto_title`,
  `auto_title_source`), never over it: a title a person sets always wins, and no job can replace
  it. A person sets or clears it at any time (below).
- First, always, with no model: the first sentence of the note's redacted text (cut at 60
  characters on a word boundary, ending in "…" when cut), set when a transcript is applied or a
  typed note is indexed. Secrets are already replaced in that text, so a title cannot carry one.
- Optionally a model's: with `ROBBIE_MODEL_TITLES_ENABLED=1` on brain-worker, a `title_note` job
  (capability `title_note`, announced by an ai-worker that has the extraction model configured)
  proposes a short title from the redacted text. The result is validated (one line, no control
  characters, 1 to 80 characters; anything else is ignored) and written only to `auto_title`,
  and only while the note has no title of its own. It replaces the first-sentence title.
- Notes captured before this existed are filled in by `pnpm titles:backfill` (add `--model` to
  also queue the model jobs). It needs `ROBBIE_MIGRATOR_DATABASE_URL` (to list spaces) and the
  worker database URL; it is idempotent and never touches a person's title.

### Naming a note

`PATCH /v1/evidence/{evidenceId}` with `{ "title": string | null }` answers
`200 { title, title_is_auto }`. The name is trimmed, at most 500 characters, and holds no control
characters. Null or blank takes it away: the automatic title is shown again, one is derived if the
note has none, and with model titles on a `title_note` job is queued if it never had a model's.

- Whoever may write in the note's space, as for correcting a transcript. Agents may not. A note
  the caller cannot see, or a deleted one, is 404.
- Sending the same name again changes nothing. SDK: `renameNote(id, title)`. It is online only;
  a client keeps its dialog open and says why when it fails.
- The change feed carries `evidence.renamed` with the note's id and no words.
- Notifications about a note are listed under its current name.
- `GET /v1/notes?q=` matches the name shown: a given name hides the automatic one from search.

## Moving a mission

- `GET /v1/missions/{id}/move?to={spaceId}` answers `200 { can_move, notes_unlinked,
claims_unlinked, entities_unlinked, questions, decisions, artifacts_unlinked }`: what moving would do. Without `to`,
  only `can_move`.
- `POST /v1/missions/{id}/move` with `{ to_space_id, expected_version }` answers
  `200 { mission_id, space_id, version, notes_unlinked, claims_unlinked }`.

For the mission's creator while they can write in its space, or an owner of it; they must also
write in the target, which may belong to another of their organizations. Agents may not.

404 when the mission or the target is not visible, 403 when visible but not theirs to move or
read-only, 409 for a stale version or the space it is already in. Online only: a client keeps its
dialog open and says why when it fails. SDK: `missionMove(id, to?)`, `moveMission(id, to,
version)`.

The counts answered by the move are what it did unlink, which may differ from an earlier
preview. The timeline in the target starts at the arrival.

Questions, decisions and outcomes that people wrote go along; those an agent wrote are withdrawn.
Notes, claims and entities stay and are unlinked. The change feed carries `mission.moved_away` to
the source and `mission.arrived` to the target. What happens to each table is in
[ADR 0032](../adr/0032-moving-a-mission.md).

## Notes and missions

A person says which notes belong to a mission; the server suggests
([ADR 0027](../adr/0027-notes-belong-to-missions.md)).

- `POST /v1/missions/{id}/notes` links a note, `…/notes/{evidence_id}/unlink` takes it out and
  `…/notes/{evidence_id}/dismiss` refuses a suggestion. `POST /v1/missions/{id}/entities` replaces
  what the mission is about. People only: an agent gets 403 before anything is looked up. Both ends
  are in the mission's space, and anything that is not is 404, as if it did not exist. A private
  note cannot be linked to a shared mission.
- The same four are `mission.link_note`, `mission.unlink_note`, `mission.dismiss_note` and
  `mission.set_entities` in `POST /v1/client-commands/batch`. They need no `expected_version`: do not
  send one, it would be compared with the link's own version.
- Link, unlink and dismiss take `expected_decision_version`: the `decision_version` read with the linked
  note, the suggestion or the note's missions, 0 when nobody has decided. If somebody has decided
  otherwise since, the answer is 409: read again and ask the person. Saying what already stands is
  accepted whatever was sent. For a second decision queued behind an unsent one about the same pair,
  send one more than the first named. Without the field, a queued command is refused when its
  `issued_at` is before the decision that stands, and a direct one is taken as decided now. `dismiss`
  never undoes a link, with or without it.
- They do not change the mission's `version`, so a transition queued before or after them still names
  the right one. They do move its `revision`, and so does anything that happens to a claim of a linked
  note, or a merge, split or new name of an entity the mission is about. A later change always has the
  higher `revision`. Titles of notes and suggestions are not part of it.
- A capture takes `mission_id` (`POST /v1/captures`, `POST /v1/uploads`, `capture.create` in the
  batch) and the note is linked as it is created. Capturing the same content again with a mission
  links the note that is already there, unless somebody has decided about the pair since the queued
  capture was issued. Text declared `model` is never linked: the agent chose the mission, not the person.
- `GET /v1/evidence/{id}/missions` has a note's missions, `confirmed`, `dismissed` and `suggested`.
  `GET /v1/missions/{id}` gains `linked_notes` (with their claims as they stand, `source_corrected` when
  the note was corrected since; nothing is accepted by linking), `suggested_notes` and `entities`. `GET /v1/mission-suggestions` lists the notes waiting for
  a decision across the named spaces, 10 at most; more is 400.
- Suggestions are computed for each request from at most 500 notes, read with their secrets replaced as in
  a preview, and every one has a `reason`: its
  `kind`, the `terms` it rests on in the note's own spelling, and the entity or claim involved. Follow
  `next_cursor` until it is null; a page may be empty before that. `suggested_notes` looks at the
  newest notes and at older ones whose claims name what the mission is about.
- In a context pack the accepted claims of linked notes are a section of their own,
  `linked_note_claims`, each with `from_linked_notes`. It gets the room the budget has left, so linking
  a note never costs the mission a section; when some did not fit, `truncated_sections` names it.
- `GET /v1/entities` points out `similar` names in the same space ("Halcyon", "Halcion"). Merging them is
  still `POST /v1/entities/{id}/merge`.

## Corrected notes

`PATCH /v1/evidence/{id}/transcript` also reaches the claims made from the old words (ADR 0028). A
change of case, accents, spacing or punctuation alone reaches nothing.

**On claims** (`GET /v1/claims/review-queue`, `GET /v1/claims/{id}/provenance`), all additive:

- `evidence_id` (review queue only): the note of the claim's first supporting citation, to open it
  (to name its voices, say). Null for a claim without one, a deleted note or one you cannot see.
- `version`: what a command on this claim names as `expected_version`.
- `source_corrected`, `source_corrected_at`: the note was corrected after the claim was made from it,
  and neither a new reading nor a person has looked at the claim since. A **proposal** says it here
  only; `needs_review_since` still means an accepted claim in doubt.
- `version_required`: accepting this claim is a `409` without `expected_version`. It stays true after a
  new reading lifts `source_corrected`, until a person accepts naming the version.
- `replaces`: `[{claim_id, statement}]`, earlier claims this one took the place of.
- `correction_of`: `{claim_id, statement}` or null. The accepted claim this proposal is a new wording
  of, while that claim is still accepted.
- In provenance, each `support` entry has its own `source_corrected`.

**Accepting** (`POST /v1/claims/{id}/accept`, or `claim.accept` in a command batch):

- When `version_required` is true, `expected_version` is required (in the body, or in the batch
  envelope). Without it, or with an older one, the answer is `409 version-conflict`: show the claim
  again. This is what stops an accept queued offline before the correction, from a client of any age.
- `replaces_claim_id`: for a proposal with `correction_of`, that claim's id. The proposal takes its
  place and the answer carries `superseded_claim_id`. Without it both stand and the older one is put
  in doubt, so a client that does not know the field withdraws nothing.
- A proposal that a new reading has replaced answers `400`; correcting one answers `409`.

**`POST /v1/evidence/reread-corrected`** `{client_command_id, space_id}` → `202
{notes, marked, doubted, more}`. For notes corrected before the server did this, and for notes whose
new reading never arrived (extraction off, or failed). People with write access only. Safe to repeat;
repeat while `more` is true. Each call goes on where the last one
stopped. Notes whose reading is already queued, or that were asked for in the last ten minutes, are
skipped.

Events: `claim.source_marked`, `claim.source_doubted`, `claim.source_restored`, `claim.source_confirmed`, `claim.superseded`.

## Errors

RFC 9457 Problem Details, `application/problem+json`, with a `request_id` that also appears in
the server logs.

| Type                          | Status | Meaning                                                  |
| ----------------------------- | ------ | -------------------------------------------------------- |
| `.../validation-failed`       | 400    | Body or query did not match the schema                   |
| `.../explicit-scope-required` | 400    | No `space_ids` (§3.6)                                    |
| `.../unauthenticated`         | 401    | Missing, malformed or expired token                      |
| `.../forbidden`               | 403    | Not for this organization, or not with this role         |
| `.../not-found`               | 404    | No such resource **in the requested scope**              |
| `.../idempotency-key-reused`  | 409    | Same `client_command_id`, different payload              |
| `.../version-conflict`        | 409    | `expected_version` did not match; current state returned |

`404` is deliberately ambiguous. A resource that does not exist and a resource in another
tenant's space return the identical response — distinguishing them would be an enumeration
oracle (§8.4).

## WS /v1/realtime

Not in the OpenAPI document: 3.1 has no vocabulary for WebSocket upgrades.

A browser cannot set an `Authorization` header on a WebSocket, so credentials arrive as query
parameters and are verified before the socket joins the broadcast set:

```
ws://host/v1/realtime?access_token=<jwt>&organization_id=<uuid>&space_ids=<uuid>,<uuid>
```

Every requested space is checked against the same resolver the REST routes use. The
subscription is **pinned at connect time** and is never widened by a later client message — a
socket that could re-scope itself is a socket that could be talked into another tenant's
stream.

Frames:

```jsonc
{ "type": "ready",  "space_ids": ["..."] }                       // after a successful handshake
{ "type": "change", "sequence": "42", "eventType": "capture.created",
  "spaceId": "...", "payload": { } }
{ "type": "error",  "reason": "invalid token" }                  // then the socket closes
```

Close codes: `4400` malformed handshake, `4401` invalid token, `4403` an inaccessible space.

**Delivery is best-effort.** `GET /v1/changes?cursor=` is authoritative — a client that misses
frames replays from its last applied cursor and loses nothing. Treat the socket as an
accelerator, not a delivery guarantee.

The stream is checked against current access before every delivery. Losing one of its spaces narrows
it silently; losing all of them, signing out, or having the device or the account disabled closes it
with code 4401. Ask for a new ticket, and sign in again if that answers 401.

## Cursors

Opaque, server-ordered and scoped (§17.2). Do not parse them; a client that discovers the
cursor is an integer will do arithmetic on it and break the day the ordering changes.

A full page implies more may follow. A short page means the client is caught up and should
switch to the WebSocket rather than continuing to poll.
