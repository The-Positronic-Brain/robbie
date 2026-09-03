# apps/mobile-android

Robbie for Android — Kotlin and Jetpack Compose. See
[ADR 0017](../../adr/0017-mobile-and-watch-clients.md) for why this is native rather than
shared with the web and desktop clients.

## What it does

Records a voice note and gets it to the Brain Server, including when there is no network at
the moment you speak — then lets you fix what the transcript misheard and turn a line of it
into a claim. That is Fase 5's gate (§27): _"a voice capture made offline syncs, becomes
reviewable evidence, and appears in a context pack"_.

The last clause is the one that needs the citing. A context pack is compiled from claims and
the evidence those claims cite, so a recording nobody cites is searchable and never part of
what an agent is told.

```
:core    the wire client, the device credential, the outbox and sync. No UI, so it is
         testable on the JVM.
:phone   the app: pair, record, queue, listen, correct, cite.
:wear    not built yet — the Galaxy Watch app (ADR 0017).
```

## This phone has a credential of its own

The app used to ask for a bearer token minted for a _person_ and an organization UUID, both
typed in by hand. §7.5 forbids exactly that — _"nunca sesiones humanas reutilizadas"_ — and it
had every problem the rule exists to prevent: revoking a lost phone meant revoking the person,
the token did not meaningfully expire, and it sat in preferences as the whole credential.

Now the phone generates a **P-256 key pair in the Android Keystore** and sends only the public
half, redeeming a single-use pairing code from `pnpm dev:pair` or the web workspace's Inbox
page. Every session after that is a signature over a nonce the server chose. The private key
cannot be read out of the process, the access token lasts an hour, and the device is revoked on
its own without touching anything else the person is signed in to.

P-256 rather than Ed25519 is not a cryptographic preference — Ed25519 is the better curve. It
is that the key has to be _in hardware_ to be worth anything, and P-256 is what the Android
Keystore holds in hardware across every version this app runs on.

`DeviceAuth` refreshes a minute before expiry rather than after a 401, and holds a mutex while
it does: each challenge is single-use, so two coroutines waking together on a new connection
would otherwise spend a signature on a nonce the other had already redeemed — at exactly the
moment the connection is worst.

## Notifications are polled, not pushed

No Firebase. A push service would deliver a transcript's arrival faster and would also mean
that a self-hosted, air-gapped Brain Server could not notify its owner's phone without routing
every notification through Google, which is the opposite of what this project is.

`InboxWorker` asks every fifteen minutes — WorkManager's floor, not a tuning choice — plus
immediately whenever the app comes to the foreground. It fetches
`GET /v1/notifications?undelivered=true`, which the server marks as delivered in the same
request, and posts only what this phone has not already shown. Two filters, not one: the
server's mark stops a _second device_ repeating the news, and a local `postedAtEpochMs` stops a
_restarted poll on this phone_ repeating it before the server's mark arrived.

Whether something is allowed to interrupt at all is the server's decision, taken once when the
notification was created and carried on the row as `interrupt` (ADR 0020). This app obeys it
and never recomputes it — a phone and a laptop applying the same rule at different moments
disagree, and the person is then interrupted by whichever is more permissive.

## Capture never touches the network

A recording becomes a row in a local database the instant the microphone stops, before any
network call is attempted. Everything else follows from that ordering:

- **§17.3 requires capture to work with the server unreachable.** The only way to guarantee it
  is for the capture path never to touch the network, so it does not.
- **The upload session id is persisted.** A force-quit mid-upload resumes _that_ session rather
  than opening a second one, which is what stops one recording becoming two notes.
- **The server decides where to resume, not the phone.** `sentBytes` on the device is a hint
  for the progress bar. Before sending anything, the uploader asks
  `GET /v1/uploads/{id}` how far it got. The phone cannot tell a chunk that never arrived from
  one whose response was lost, and guessing wrong in that direction produces a recording of
  the right length that is wrong in the middle.
- **A refusal is distinguished from a network failure.** A 4xx is the server's considered
  answer and repeating it forever only drains the battery; the note is marked refused, the
  reason is shown, and the recording stays on the phone. A 5xx or a dropped socket leaves it
  queued.

`WorkManager` drains the queue: it survives the app being closed, survives a reboot, and waits
for connectivity rather than failing on it.

## There are two outboxes

Recordings were never the hard part. A recording carries a file, and files had a resumable
protocol from the start (§17.2). Everything _else_ a person does to a recording — correcting a
transcript, citing a line — was a direct call that simply failed with no signal, which made
"works offline" true of one write out of three.

So decisions queue too, in `pending_commands`, and drain through
`POST /v1/client-commands/batch` (§17.2, §17.3). A row is written **before** any network call is
attempted, exactly as a recording is, and for the same reason: the only way to guarantee §17.3
is for the path never to depend on reaching the server. The drain that follows is an
optimisation for the case where there is signal, not the mechanism.

`BrainClient` deliberately has **no** method for correcting a transcript or proposing a claim
directly, even though both endpoints exist. A second, synchronous path to the same writes would
be a way to bypass the queue by accident.

Two properties are worth knowing:

- **Order is kept, inside each queue and between them.** Recordings drain before decisions,
  because a citation of a transcript is a claim about evidence the server has to have already.
- **A lost response costs nothing.** `clientCommandId` is minted when the row is written and
  never regenerated, so the retry is recognised as the same command and returns the first
  result (§10.4) instead of correcting the same line twice.

`payload_hash` is computed at enqueue, over the same canonical JSON the server recomputes —
keys sorted recursively, no whitespace. `CommandHashTest` pins that agreement against digests
generated by `packages/domain/src/hashing.ts`, because two implementations in two languages
silently disagreeing is a queue that never delivers.

**Pulling the list down means "sync now", and does the sending itself** — inline, right then,
after the list call has proven there is a connection. Not through WorkManager, and that
distinction is load-bearing: a worker that failed while offline waits out a doubling backoff,
and `ExistingWorkPolicy.KEEP` drops any request to run sooner. Coming back into signal could
therefore leave a recording and a correction sitting there with no gesture available to make
them go. WorkManager is the path for when nobody is watching; pulling down is the path for when
someone is.

Anything that does not go out schedules a worker on its way past, including a correction or a
citation. Recording used to be the only thing that enqueued one, so a decision made offline had
nothing scheduled to send it and waited for the next cold start.

Refreshing is also how a transcript arrives: it is written by a compute worker completing a job,
which is not a change this app is subscribed to, so there is a real gap between a transcript
existing and this screen knowing about it.

## What the phone remembers

Recording offline worked from the start; opening an old note did not, because that was a bare
network call. Which meant the queue for corrections and citations was unreachable exactly when
it mattered: a person on a train could record, but could not get to the screen those commands
come from.

So notes, their transcripts and the open missions are cached locally (§17.1 permits a
"non-sensitive UI cache" and `recent_mission_summaries`; it forbids "la memoria completa"). The
cache answers first and the server second — when both answer, the server wins; when only the
cache does, the screen says so, which is §17.3's _"mostrar claramente que el contexto puede
estar obsoleto"_.

**Text only.** Recordings are never cached: the line §17.1 draws between a cache and an archive
is the point, and a phone holding every recording it has seen is the archive.

A correction is applied to the cached copy immediately, using the same rule the server applies —
`applyCorrection` in `:core`, with the cases `voice-notes.test.ts` asserts against the real
handler. That is server logic living on a client, which is the kind of duplication that drifts,
and it is here because the alternative is worse: a line someone just fixed still reading the way
the machine heard it, which is indistinguishable from the edit having been discarded. The
server's answer replaces it on the next successful refresh, including when the command was
refused.

Signing out empties the cache. Queued work is deliberately kept — it belongs to whoever signs
back in to the same server, and discarding it would delete something a person did.

## Correcting a transcript, and citing a line

Open a note and every line carries its timestamp, its voice, and whether a person has been
through it.

**Correct the words.** ASR mishears names and jargon, and a transcript nobody can fix is one
nobody should cite. Correcting sends only the lines that actually changed, in one command —
one editing pass is one act of judgement, and a journal entry per keystroke would bury that.
The recording never changes: audio is content-addressed evidence and a transcript is derived
material (§3.9). What the model produced is kept, shown, and restorable.

The rule for which lines count as changed lives in `:core` as `transcriptPatches`, not in the
screen. It is wire logic — it decides what a request contains — and it is the part that can be
quietly wrong in a way that still succeeds. It has tests.

**Tap a line to cite it.** That proposes a claim citing both the recording and the segment, so
provenance can play back the seconds the claim came from. The statement starts as the line and
is meant to be edited: "so yeah I think we should probably move to eighteen" is what was said,
and "we are moving to PostgreSQL 18" is what was meant.

It lands as `proposed`. Nothing on this phone can accept a claim — §3.4 — so the confirmation
says where it went rather than pretending it is settled. Correcting a transcript is not queued
when offline either: it is an edit of something the server already holds, and it needs the
current text to merge against. `POST /v1/client-commands/batch` (§17.2) is where that belongs
when it exists.

## Recording

A foreground service with `foregroundServiceType="microphone"`. A voice note outlives the
screen — someone starts talking, pockets the phone, keeps talking — and a recording that lived
in the activity would stop the moment it was backgrounded. From Android 14 the service type and
its permission are both required or the system kills the service.

Audio is OGG/Opus, 16 kHz mono at 24 kbps: about 180 KB a minute, and what
[faster-whisper](../../adr/0018-transcription-and-diarization.md) handles best.

The service is driven by intents rather than by a binder. Binding is asynchronous, which leaves
a dead window under the record button in the moment after launch — which is exactly when
someone is most likely to press it.

## Building it

Open `apps/mobile-android` in Android Studio (Ladybug or newer) and run the `phone`
configuration, or build it from the command line — the Gradle wrapper is committed:

```bash
./gradlew :phone:assembleDebug
./gradlew :core:testDebugUnitTest
```

A headless machine needs an SDK with `platforms/android-35` and `build-tools/34.0.0`, named in
`local.properties` as `sdk.dir`. That file is per-machine and is not committed.

### Checking a Room migration before someone's phone does

The database holds unsent recordings and unsent decisions, so its migrations are hand-written
rather than destructive — and a hand-written `CREATE TABLE` that does not match what Room
expects crashes on upgrade. A fresh install never runs the migration at all, so building and
running the app proves nothing about it.

Room will tell you what it expects. Temporarily set `exportSchema = true` on `OutboxDatabase`
and add to `core/build.gradle.kts`:

```kotlin
ksp { arg("room.schemaLocation", "$projectDir/schemas") }
```

Compile, then compare the `createSql` of each entity in `schemas/…/<version>.json` against the
DDL in the migration, ignoring whitespace. Revert both changes afterwards. Every migration in
this file has been checked that way.

`:core` is a library module with no UI, which is what makes its 60 tests runnable with no
device and no emulator. They cover where an interrupted upload resumes from, what happens to a
queued decision when the server refuses one of a batch or answers for none of them, which lines
a transcript correction actually sends, what a correction does to the cached copy, what appears
in a request body, and — since the credential moved into the keystore — a cached token used
without a round trip, one refreshed a minute early, a forced refresh after a 401, two
coroutines racing for one nonce, and a failed pairing that must leave nothing behind.

`SessionStore` and `SigningKey` are interfaces for that last group. Their only production
implementations are `Credentials` (EncryptedSharedPreferences) and `KeystoreSigningKey`, both
of which need a device; the interfaces are what let the interesting behaviour be tested on an
ordinary JVM.

That last group is not paranoia. `kind` once had a Kotlin default, this client encodes with
`encodeDefaults = false`, and a property equal to its default is dropped before it leaves the
phone — so every upload declaration went out without a field the server requires. The Kotlin
looked right and the app compiled. `ContractsTest` asserts that each required field is present
_in the JSON_, which is not the same claim as "the object has it set".

The same lesson applies to the assertions themselves. `firstOffset` is a `Long?`, so
`assertEquals(20_000, …)` resolves to JUnit's `(Object, Object)` overload and compares an
`Integer` to a `Long` — which is never equal. The test guarding server-authoritative resume,
the single most important property of the outbox, failed on every run for that reason while the
behaviour it guards was correct. Widen the literal: `20_000L`.

### Connecting to your server

Get a token on the machine running the Brain Server:

```bash
pnpm dev:token alice
```

Then enter your server's address, that token, and the organization id. Sign-in is the same
development stopgap as every other client — §7.5 specifies OIDC with PKCE and that provider is
not wired up anywhere yet.

**Debug builds allow plain HTTP** so they can reach a server on your local network. Release
builds do not: `src/main/res/xml/network_security_config.xml` requires HTTPS, and
`src/debug/.../network_security_config.xml` overrides it for development only. On an emulator
the host machine is `http://10.0.2.2:8080`.

## Not built yet

- **Missions, review and approvals** (§2.3). A claim can be proposed from a transcript; there
  is no screen here to accept one. That is the next gap worth closing on this app.
- **Text capture** (§17.3). The batch endpoint accepts `capture.create`; this app has no screen
  for typing a note, only for speaking one.
- **Notifications** (§2.3) — needs a device-token table and an FCM sender on the server.
- **Device registration** (§7.5). The app authenticates as the person, not as a device, so
  per-device revocation is not possible yet.
- **The Wear OS module** (ADR 0017) — record on the wrist, hand the file to the phone over the
  Wearable Data Layer. It belongs in this project rather than a separate one, because the Data
  Layer pairs apps by application id and signing key.
