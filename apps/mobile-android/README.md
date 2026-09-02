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
:core    the wire client, the outbox and sync. No UI, so it is testable on the JVM.
:phone   the app: connect, record, queue, watch transcripts arrive.
:wear    not built yet — the Galaxy Watch app (ADR 0017).
```

## The outbox is the point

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

Pulling the list down asks the server again. That gesture is not decoration here: a transcript
arrives when a compute worker completes a job, which is not a change this app is subscribed to,
so there is a real gap between a transcript existing and this screen knowing about it.

## The transcript is editable, and citing it is the point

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

`:core` is a library module with no UI, which is what makes its 24 tests runnable with no
device and no emulator. They cover where an interrupted upload resumes from, what happens when
the server refuses, which lines a transcript correction actually sends, and what appears in a
request body.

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
- **`POST /v1/client-commands/batch`** (§17.2) — the outbox here handles audio, because
  uploads are the only sync endpoint that is built. Text captures and claim decisions made
  offline need the batch endpoint, which does not exist on the server yet.
- **Notifications** (§2.3) — needs a device-token table and an FCM sender on the server.
- **Device registration** (§7.5). The app authenticates as the person, not as a device, so
  per-device revocation is not possible yet.
- **The Wear OS module** (ADR 0017) — record on the wrist, hand the file to the phone over the
  Wearable Data Layer. It belongs in this project rather than a separate one, because the Data
  Layer pairs apps by application id and signing key.
