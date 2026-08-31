# apps/mobile-android

Robbie for Android — Kotlin and Jetpack Compose. See
[ADR 0017](../../adr/0017-mobile-and-watch-clients.md) for why this is native rather than
shared with the web and desktop clients.

## What it does

Records a voice note and gets it to the Brain Server, including when there is no network at
the moment you speak. That is Fase 5's gate (§27) — _"a voice capture made offline syncs,
becomes reviewable evidence, and appears in a context pack"_ — and it is the whole of this
first pass.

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
configuration.

**There is no `gradlew` in this directory.** The wrapper's JAR is a binary and is not committed
here; Android Studio will offer to use its own Gradle distribution on first open, or you can
generate the wrapper yourself:

```bash
gradle wrapper --gradle-version 8.11.1
```

Unit tests need no device and cover the part worth covering — where an interrupted upload
resumes from, and what happens when the server refuses:

```bash
./gradlew :core:testDebugUnitTest
```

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

- **Missions, review and approvals** (§2.3). The endpoints exist; the screens do not.
- **`POST /v1/client-commands/batch`** (§17.2) — the outbox here handles audio, because
  uploads are the only sync endpoint that is built. Text captures and claim decisions made
  offline need the batch endpoint, which does not exist on the server yet.
- **Notifications** (§2.3) — needs a device-token table and an FCM sender on the server.
- **Device registration** (§7.5). The app authenticates as the person, not as a device, so
  per-device revocation is not possible yet.
- **The Wear OS module** (ADR 0017) — record on the wrist, hand the file to the phone over the
  Wearable Data Layer. It belongs in this project rather than a separate one, because the Data
  Layer pairs apps by application id and signing key.
