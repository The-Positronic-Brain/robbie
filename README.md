<p align="center">
  <img src="brand/horizontal_logo.svg" alt="The Positronic Brain" width="520">
</p>

<p align="center">
  <strong>Continuity for human–AI work.</strong><br>
  <em>Your work should survive every model.</em>
</p>

---

**The Positronic Brain is an open cognitive infrastructure for verifiable continuity across
people, agents, tools and models. Robbie is its self-hostable reference implementation.**

The Positronic Brain preserves missions, evidence, beliefs, decisions, actions, outcomes and
learning as portable, verifiable state. Robbie centralizes that state in an owner-controlled
**Brain Server** and connects it to mobile, desktop, IDE, automation and AI interfaces —
without allowing models to become the authority.

## Status

**Fase 5, partial.** Fases 0–4 are complete and their gates met. Fase 5 has delivered the web
workspace, the Tauri desktop app, the filesystem bridge and the Android client; **its gate is
met in tests and has never been run from a phone**, which is the distinction the table keeps.
What is still missing is listed below it.

What runs today is one complete path through the architecture, so that the load-bearing parts
are proven by executing code rather than by a diagram:

```
authenticated user → explicit space scope → POST /v1/captures
  → command + event + outbox job + audit entry, in ONE transaction
  → worker leases the job (FOR UPDATE SKIP LOCKED) → segments → indexes
  → POST /v1/search returns it with a citation to the exact span
  → WS /v1/realtime delivered the change as it happened
  → and a user in another organization cannot see any of it
```

| Area                                                       | State                                                                            | Proven by                                                                       |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| Tenancy: organizations, teams, spaces, memberships, grants | Schema and RLS policies                                                          | `infra/migrations/0005_rls`                                                     |
| Multi-tenant isolation                                     | **Enforced by PostgreSQL RLS**                                                   | `pnpm test:rls` — 67 tests                                                      |
| Journal: commands, events, idempotency, outbox, audit      | Working                                                                          | `tests/integration/journal.test.ts`                                             |
| Evidence: text, audio, versions, segments                  | Working; resumable upload sessions (§17.2) for audio                             | `tests/integration/voice-notes.test.ts`                                         |
| Markdown notes: one, or a whole folder                     | Front matter and fenced code understood; `brain import markdown <folder>`        | `tests/integration/markdown-capture.test.ts`                                    |
| Identity                                                   | OIDC Relying Party _port_, backed by a local dev issuer                          | ADR: §7.5 provider deferred                                                     |
| Device credentials                                         | Keystore key pair, single-use pairing, signed challenges                         | `tests/integration/device-auth.test.ts` — 15                                    |
| Attention: notifications and the interruption budget       | Server decides once and records why; inbox always complete                       | `tests/integration/attention.test.ts` — 13                                      |
| Change stream                                              | `GET /v1/changes` cursor + `WS /v1/realtime`                                     | `tests/integration/`                                                            |
| Missions, claims, contradictions, truth maintenance        | Working; only a person accepts a claim (ADR 0023)                                | `tests/integration/cognition.test.ts`, `poisoning-write-path.test.ts`           |
| Provenance in search                                       | Every hit names its source; search can keep to the person's own words (ADR 0024) | `tests/integration/provenance-search.test.ts`                                   |
| Compute worker protocol                                    | Client and server endpoints                                                      | `tests/integration/worker-protocol.test.ts`                                     |
| Embeddings and hybrid retrieval                            | Lexical + vector, fused by RRF (k=60), with citations; optional cross-encoder    | `tests/integration/retrieval-benchmark.test.ts`, `cross-encoder-search.test.ts` |
| Context compiler                                           | ContextIR, budgeting, manifest hash, deltas                                      | `packages/domain/src/context-budget`                                            |
| MCP server and CLI                                         | 8 tools over stdio; `brain` CLI                                                  | `packages/mcp-server/src/server.test.ts`                                        |
| Web workspace                                              | Missions, review, search, audit, voice notes                                     | `robbie-web` — `apps/web/e2e`, 10 tests                                         |
| Desktop app and local bridge                               | Authorised folders, capture with provenance, read-only Git                       | `robbie-web` — `cargo test` 33; e2e 20                                          |
| Voice notes: record, upload, play, timed transcript        | Web, desktop and Android                                                         | `tests/integration/voice-notes.test.ts` — 31                                    |
| Transcription and speaker diarization                      | Worker handler; off unless configured (§18)                                      | `services/ai-worker/tests/`                                                     |
| Correcting a transcript, and citing a line as a claim      | Keeps what the model produced; citation reaches the pack                         | `tests/integration/voice-notes.test.ts`                                         |
| Offline outbox: recordings **and** decisions               | `POST /v1/client-commands/batch`, ordered, not atomic                            | `tests/integration/client-commands.test.ts` — 12                                |
| Android app                                                | Capture, correct, cite and review claims offline; plays back; pairs by key       | `robbie-android` — 71 unit tests                                                |
| Watch apps and iOS parity                                  | **Not yet — the rest of Fase 5**                                                 | ADR 0017                                                                        |
| Actions and connectors                                     | Not yet — Fase 6                                                                 | —                                                                               |

Fase 5's gate is _"a voice capture made offline syncs, becomes reviewable evidence, and appears
in a context pack"_ (§27). All three clauses now hold, and each is covered by a test that walks
the whole chain: a recording queued with no network, uploaded resumably, transcribed, corrected
by a person, cited as a claim, accepted in review, and rendered as a citation in a compiled
context pack.

**It has now been run end to end on a real Android phone**: recording, upload, transcription
and extraction. That run was done by hand and is deliberately not claimed by any test above.

Still missing from Fase 5: iOS parity with Android, and the two watch apps
([ADR 0017](adr/0017-mobile-and-watch-clients.md)).

Device credentials ([ADR 0019](adr/0019-device-credentials.md)) and notifications
([ADR 0020](adr/0020-attention-and-the-interruption-budget.md)) landed on 2026-09-03. A phone
now holds a key pair in its own hardware keystore and signs a server-issued nonce for each
session, so a lost device is revoked on its own without touching the person's other sessions —
§7.5's rule that a device never reuses a human session is finally structural rather than
aspirational. Notification delivery to phones is **polling, not push**: fifteen-minute
WorkManager passes plus an immediate check when the app opens. Firebase would be faster and
would also mean an air-gapped Brain Server could not reach its owner's phone without Google.

The `§` numbers cited throughout the code and ADRs refer to the design specification, which is kept privately; what is load-bearing in it is restated in the ADRs and the threat model.

## Design commitments

These are not aspirations; they are enforced, and the tests fail when they are violated.

1. **One authoritative writer.** PostgreSQL is the system of record, not a projection.
2. **Every write is a command.** Clients request; the server validates and records.
3. **Every mutation emits an event.** The journal is authoritative history.
4. **Models propose, never write.** Model output is untrusted data with provenance.
5. **Every record belongs to exactly one space.** No accidental sharing.
6. **Every query names its scope.** There is no implicit "search everything".
7. **A memory never confers authority.**
8. **Original evidence is kept separate from inferences and indexes.**
9. **Indexes are reconstructible.**
10. **Everything is exportable**, without depending on any AI provider.

## Quick start

Requires Node 24+, pnpm 11+, and Docker.

```bash
pnpm install
cp .env.example .env          # then change the passwords; every pnpm script reads it

docker compose -f infra/compose/docker-compose.yml up -d postgres
pnpm db:migrate && pnpm db:seed

pnpm dev:api      # in one terminal
pnpm dev:worker   # in another
```

Then walk the loop:

```bash
TOKEN=$(pnpm -s dev:token alice | tail -1)
ORG=01930000-0000-7000-8000-0000000000a0
SPACE=01930000-0000-7000-8000-0000000000a1

curl -s -H "Authorization: Bearer $TOKEN" -H "X-Robbie-Organization: $ORG" \
  localhost:8080/v1/me

curl -s -X POST localhost:8080/v1/captures \
  -H "Authorization: Bearer $TOKEN" -H "X-Robbie-Organization: $ORG" \
  -H 'Content-Type: application/json' \
  -d "{\"client_command_id\":\"$(uuidgen)\",\"device_id\":\"01930000-0000-7000-8000-0000000000ad\",
       \"space_id\":\"$SPACE\",\"kind\":\"text\",\"title\":\"First capture\",
       \"text\":\"The retrieval engine uses reciprocal rank fusion.\"}"

curl -s -X POST localhost:8080/v1/search \
  -H "Authorization: Bearer $TOKEN" -H "X-Robbie-Organization: $ORG" \
  -H 'Content-Type: application/json' \
  -d "{\"query\":\"reciprocal rank fusion\",\"space_ids\":[\"$SPACE\"]}"
```

The seed creates **two** organizations that must never see each other. Try Alice's token with
Bob's organization id — you should get a 403, and Bob searching Alice's space should return
nothing at all.

### Loading Markdown notes

A folder of notes (an Obsidian vault, a docs directory) loads in one command. Each `.md` file
becomes one capture, declared as Markdown: front matter is kept but not cited, a fenced code block
is one citation however many blank lines it has, and the title comes from the front matter or the
first heading.

```bash
export ROBBIE_TOKEN=$TOKEN ROBBIE_ORGANIZATION_ID=$ORG
pnpm exec tsc --build
node packages/cli/dist/main.js import markdown ~/notes --space $SPACE
```

Running it again captures only what changed; unchanged files replay their first result. Hidden
folders (`.git`, `.obsidian`) and `node_modules` are skipped, and links are not followed. A single
note can be sent to `POST /v1/captures` with `"media_type": "text/markdown"`, and a capture whose
`metadata.path` ends in `.md` (what the desktop app sends for a file in an authorised folder) is
read as Markdown without saying so.

Imported notes are recorded as `import`, not as something you typed
([ADR 0024](adr/0024-provenance-reaches-retrieval.md)). Search finds them as usual and labels
them; `brain search --sources user,device` keeps to what you wrote or said yourself.

### The cognitive loop

Create a mission, assert a premise, derive a claim from it, then correct the premise:

```bash
MISSION=$(curl -s -X POST localhost:8080/v1/missions \
  -H "Authorization: Bearer $TOKEN" -H "X-Robbie-Organization: $ORG" \
  -H 'Content-Type: application/json' \
  -d "{\"client_command_id\":\"$(uuidgen)\",\"space_id\":\"$SPACE\",
       \"title\":\"Atlas plan\",\"objective\":\"Deliver the technical plan\",
       \"definition_of_done\":\"Plan approved\"}" | jq -r .mission_id)

# … propose a premise, accept it, propose a dependent claim with `depends_on`, then:
curl -s -X POST localhost:8080/v1/claims/$PREMISE/correct \
  -H "Authorization: Bearer $TOKEN" -H "X-Robbie-Organization: $ORG" \
  -H 'Content-Type: application/json' \
  -d "{\"client_command_id\":\"$(uuidgen)\",
       \"statement\":\"The budget was raised to 90k.\",
       \"reason\":\"Client confirmed in kickoff.\"}"
```

The correction supersedes the original — which stays readable, with its history — and returns
the dependent claims it **flagged for review**. It does not retract them: a retraction
propagates doubt, not falsehood ([ADR 0012](adr/0012-retraction-flags-dependents.md)). The
mission snapshot then shows the new premise under `verified_claims` and the dependent under
both `verified_claims` and `claims_needing_review`.

> The dev issuer signs real JWTs with a shared secret and exists only so the identity _port_
> can be exercised before an OIDC provider is wired up. `brain-api` refuses to start if it is
> enabled with `NODE_ENV=production`.

## Tests

```bash
pnpm test              # unit — pure domain logic
pnpm test:integration  # real PostgreSQL via Testcontainers, incl. the retrieval benchmark
pnpm test:rls          # the multi-tenant non-interference matrix
```

### The web workspace

```bash
pnpm up            # docker compose, with .env
pnpm up:gpu        # the same, plus CUDA transcription — needs an NVIDIA GPU
open http://localhost:8081
```

`up:gpu` builds whatever `ROBBIE_AI_WORKER_EXTRAS` names. `transcription` gives you words;
`transcription,diarization` also gives you who said them, which pulls torch and needs a Hugging
Face token for pyannote's gated models — all three of them, listed in `.env.example`. Changing
that variable is a rebuild, not a restart.

Sign in with a token from `pnpm dev:token alice` (run here, in the core) and the organization id. That
is for development. To run Robbie for several people, each with an account and a space of their own,
see [People and shared spaces](docs/people-and-spaces.md).

The web workspace lives in [`robbie-web`](https://github.com/The-Positronic-Brain/robbie-web); `pnpm up` runs its published image. For
development with hot reload, clone that repository and run `pnpm dev:web`: it serves on :5173 and
proxies `/v1` to the Brain Server.

Every statement in the interface carries a **standing rail** down its left edge, because in
this system a claim can be believed _and_ in doubt at the same time and a binary badge would
misrepresent that: solid cyan for held, cyan-and-gold for held-but-in-doubt, hollow for
proposed, split for contradicted. See
[ADR 0015](adr/0015-web-workspace-design.md).

### The desktop app

It lives in [`robbie-web`](https://github.com/The-Positronic-Brain/robbie-web) (`pnpm dev:desktop` there opens a Tauri window against your
Brain Server).

Same workspace, plus the part a browser cannot have: a bridge to this computer. Robbie can
reach the folders you authorise and nothing else — no filesystem plugin exists in the
capability manifest, and every command takes a folder id and a path relative to it. Each folder
carries its own grants for reading, capture and Git, and starts with reading only.

Scanning digests files locally and sends nothing; content leaves only when you select files and
press Capture, and the bar you press names the space and server it is going to. Files wear the
same standing rail as claims, because it is the same question — in the brain and current, in
the brain and out of date, never taken in, or gone.

The token is verified before it is stored, kept with owner-only permissions, and never handed
to the WebView. See [ADR 0016](adr/0016-desktop-local-bridge.md).

### The Android app

```bash
pnpm dev:pair                          # a single-use pairing code, valid ten minutes
```

Then, in the app: the server's address, that code, and a name for the phone. Nothing secret is
typed. The phone generates a P-256 key pair in its hardware keystore, sends only the public
half, and signs a server-issued nonce for every session after that — so the credential cannot
be read off the device, expires within the hour, and is revoked on its own from
`/inbox` in the web workspace ([ADR 0019](adr/0019-device-credentials.md)).

Recording works with no signal. So does opening a note you have opened before, correcting its
transcript, and citing a line — all three queue on the phone and drain in order when a
connection returns (§17.3). Tapping a line in a transcript seeks the recording to the moment it
was spoken, which is what makes correcting one possible: a person asked to fix a misheard word
without hearing the word is being asked to guess.

The app lives in [`robbie-android`](https://github.com/The-Positronic-Brain/robbie-android); building it needs an Android SDK, and its README also
documents how to verify a Room migration before someone's phone runs it.

### Notifications

A transcript takes minutes and the person who dictated it has put their phone away. Robbie tells
them — and decides **once, on the server**, whether that was worth an interruption, against the
budget they set in `/inbox`: quiet hours in their own time zone, a cap per hour, a minimum
priority. The decision and its reason are recorded on the notification, so "held during your
quiet hours" is something a person can read afterwards rather than a silence they have to
interpret ([ADR 0020](adr/0020-attention-and-the-interruption-budget.md)).

The inbox is always complete. Only the interruption is rationed.

### Handing a mission between two agents

The point of the whole design (spec §26). One agent compiles a mission, works, and a second
picks it up from a revision rather than re-reading the history:

```bash
export ROBBIE_TOKEN=$(pnpm -s dev:token alice) \
       ROBBIE_ORGANIZATION_ID=$ORG ROBBIE_API_URL=http://localhost:8080

brain mission open $MISSION --space $SPACE   # writes .brain/{context.md,revision,…}
brain context compile --mission $MISSION --space $SPACE --known-revision $(cat .brain/revision)
```

`ROBBIE_TOKEN` is yours, and the `brain` CLI is your own tool: an agent holding that token is you. Give an
agent an identity of its own instead, as below.

Both agents get the same `manifest_hash` for the same state; the second gets
`is_delta: true` and only the sections that moved.

To wire it into an agent, [create one](docs/agents.md) with the spaces it may use, and add the MCP server
to its config with the token you get:

```jsonc
{
  "mcpServers": {
    "robbie": {
      "command": "node",
      "args": ["/path/to/robbie/packages/mcp-server/dist/main.js"],
      "env": {
        "ROBBIE_API_URL": "http://localhost:8080",
        "ROBBIE_MCP_TOKEN": "rba_…",
        "ROBBIE_ORGANIZATION_ID": "<org uuid>",
      },
    },
  },
}
```

The server refuses to start with your session or a device credential: with either, what the agent wrote
would count as decided by you ([ADR 0029](adr/0029-an-agent-has-its-own-identity.md)).

It exposes eight tools. It deliberately exposes no `brain_execute`, and no way to accept or
retract a claim — an agent proposes, a person accepts
([ADR 0014](adr/0014-context-compiler-and-mcp-adapter.md)).

Text an agent captures through it is recorded as the agent's (`source_type: model`), and every
search hit names its source. Add `"ROBBIE_MCP_SOURCE_TYPES": "user,device"` to the `env` above to
let the agent search only what you wrote or said yourself: a passage planted in an imported file
or by another agent is then never served to it
([ADR 0024](adr/0024-provenance-reaches-retrieval.md)).

### The retrieval benchmark

`pnpm test:integration` runs `tests/integration/retrieval-benchmark.test.ts`, which asserts
the three claims of the Fase 3 gate separately — citations, scope, and beating the lexical
baseline — and prints the comparison:

```
  strategy   recall@1  recall@5  nDCG@10  citations  leakage  p50   p95
  ---------------------------------------------------------------------
  lexical       0.500     0.500    0.500      1.000    0.000     3     5
  vector        1.000     1.000    1.000      1.000    0.000     4     4
  hybrid        1.000     1.000    1.000      1.000    0.000     5     7
```

The cases are in `evals/retrieval/dataset.ts`. They target a real weakness: PostgreSQL
full-text search is configured with the `simple` dictionary, which does no stemming, so
`deadline` and `deadlines` are unrelated terms to the lexical arm and a transposed letter is a
different word. Character n-gram embeddings close exactly that gap.

The shipped default provider does **not** do synonymy — `deadline` and `due date` share no
characters. That needs `ROBBIE_EMBEDDING_PROVIDER=sentence-transformers`; see
[ADR 0013](adr/0013-hybrid-retrieval-and-embedding-provider.md).

`pnpm test:rls` is the suite that must never go red. It asserts every clause of §8.4 as the
same non-owner role the API uses, including that knowing another tenant's exact UUID gets you
nothing, that a retraction cascade cannot reach across tenants, and that an agent acts only
through a grant naming it. See [`docs/threat-model.md`](docs/threat-model.md).

## Layout

```
services/brain-api      HTTP, WebSocket, auth, commands, queries
services/brain-worker   Deterministic jobs: ingestion, parsing, indexing
services/ai-worker      Compute worker — no database access, by design
packages/contracts      TypeBox schemas: wire types, validation, OpenAPI
packages/domain         Pure domain logic; imports no framework or driver
packages/db             Pool, tenant transactions, migrations
packages/sdk-ts         Typed client shared by every interface
packages/mcp-server     MCP adapter over the same API
packages/cli            `brain` — the command-line client
infra/migrations        Versioned SQL — 0005 is the RLS boundary
adr/                    Architecture decisions and why the alternatives lost
docs/                   Spec, generated OpenAPI, threat model
```

### Repositories

The Brain Server, the contracts and the tooling live here. The clients live in their own
repositories in the same organisation and talk to this one only through the published API
contract (`docs/openapi.json`, attached to each release) and the npm packages
[`@robbie-brain/contracts`](https://www.npmjs.com/package/@robbie-brain/contracts) and
[`@robbie-brain/sdk`](https://www.npmjs.com/package/@robbie-brain/sdk):

| Repository                                                                 | What                                                              |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [`robbie-web`](https://github.com/The-Positronic-Brain/robbie-web)         | Web workspace, desktop app and shared UI; publishes the web image |
| [`robbie-android`](https://github.com/The-Positronic-Brain/robbie-android) | Android app                                                       |
| [`robbie-ios`](https://github.com/The-Positronic-Brain/robbie-ios)         | iOS app and RobbieKit                                             |

Some ADRs mention the old `apps/` paths: they record decisions as they were made.

## Documentation

- [Architecture decisions](adr/) — including
  [how the desktop gets a filesystem without getting the filesystem](adr/0016-desktop-local-bridge.md),
  [how the interface encodes belief and doubt](adr/0015-web-workspace-design.md),
  [how context is compiled and why MCP is a thin adapter](adr/0014-context-compiler-and-mcp-adapter.md),
  [how retrieval is fused and why two embedding providers](adr/0013-hybrid-retrieval-and-embedding-provider.md),
  [why a retraction flags rather than cascades](adr/0012-retraction-flags-dependents.md),
  [why AGPL](adr/0011-license-agpl.md) and [why RLS](adr/0002-postgres-tenancy-and-rls.md)
- [People and shared spaces](docs/people-and-spaces.md) — accounts, what is private, and from whom
- [Threat model](docs/threat-model.md) — what is defended, and what is not
- [Brand](brand/README.md) — identity, palette, voice
- [Contributing](CONTRIBUTING.md)

## License

[AGPL-3.0-or-later](LICENSE). Running a modified Robbie as a network service obliges you to
offer that modified source. Reasoning: [ADR 0011](adr/0011-license-agpl.md).

---

<sub>The literary names are public codenames within an explicit technical architecture. This
project asserts no affiliation with, authorization by, or official status regarding Isaac
Asimov, his estate, or any adaptation.</sub>
