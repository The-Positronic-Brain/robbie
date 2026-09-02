# apps/mobile-ios

Robbie for iOS — Swift and SwiftUI. See
[ADR 0017](../../adr/0017-mobile-and-watch-clients.md) for why this is native rather than shared
with the web and desktop clients, and why it owns the Apple Watch app too.

## What it does

Records a voice note and gets it to the Brain Server, including when there is no network at the
moment you speak. That is Fase 5's gate (§27) — _"a voice capture made offline syncs, becomes
reviewable evidence, and appears in a context pack"_ — and it is the whole of this first pass.

```
RobbieKit/   the wire client, the outbox and sync. No UIKit, so it is testable anywhere.
Robbie/      the app: connect, record, queue, watch transcripts arrive.
             the watchOS target is not built yet (ADR 0017).
```

## Building it

You need [XcodeGen](https://github.com/yonaskolb/XcodeGen). `Robbie.xcodeproj` is generated from
`project.yml` and is not committed: a pbxproj is a few thousand lines of generated object graph
that conflicts on every branch and that nobody reviews, and `project.yml` is eighty lines that
say the same thing.

```bash
brew install xcodegen
cd apps/mobile-ios
xcodegen generate
open Robbie.xcodeproj
```

Set your own team under **Signing & Capabilities** — `DEVELOPMENT_TEAM` is deliberately empty in
`project.yml`, because it is yours and not the repository's.

Re-run `xcodegen generate` after pulling a change to `project.yml`. Adding or removing a Swift
file needs no regeneration: the target is a folder reference.

**If you would rather not use XcodeGen**, make a new iOS App project, delete its generated
sources, add `Robbie/Sources` and `RobbieKit` (File → Add Package Dependencies → Add Local), and
copy the `info:` block from `project.yml` into the target's Info.plist. The four keys under it
are load-bearing; see below.

### Tests

`RobbieKit` is a Swift package, so its tests run with no simulator, no scheme, and no Mac:

```bash
cd apps/mobile-ios/RobbieKit && swift test
```

23 of them, covering where an interrupted upload resumes from, what happens when the server
refuses, and what survives a relaunch. **These are the tests that were actually run before this
was committed** — the app target has never been compiled, because it was written on Linux. See
"What has not been verified" below.

### Connecting to your server

Get a token on the machine running the Brain Server:

```bash
pnpm dev:token alice
```

Then enter your server's address, that token, and the organization id. Sign-in is the same
development stopgap as every other client — §7.5 specifies OIDC with PKCE and that provider is
not wired up anywhere yet.

`NSAllowsLocalNetworking` is set, so the app can reach a server at `http://192.168.x.x:8080` on
your own network but not over plain HTTP anywhere else. That is the narrow version of the
exception; `NSAllowsArbitraryLoads` is the wide one and is not set.

## Four things in the Info.plist are load-bearing

Generated from the `info:` block in `project.yml`, and each one is a behaviour rather than a
formality:

| Key                                   | Without it                                                |
| ------------------------------------- | --------------------------------------------------------- |
| `NSMicrophoneUsageDescription`        | The app crashes the first time it asks for the microphone |
| `UIBackgroundModes: audio`            | Recording stops when the screen locks                     |
| `UIBackgroundModes: processing`       | The outbox drains only while the app is open              |
| `BGTaskSchedulerPermittedIdentifiers` | `BGTaskScheduler.register` raises at launch               |

## Where this differs from the Android client

Both apps do the same thing and reach the same endpoints. Three differences are deliberate and
worth knowing before you read either one expecting the other.

**Audio is AAC in an MP4 container, not OGG/Opus.** iOS cannot encode Opus outside a CAF
container, and CAF is the more obscure thing to hand a transcoder. Both are 16 kHz mono at
24 kbps, which is what [faster-whisper](../../adr/0018-transcription-and-diarization.md)
resamples to anyway. This is why `media_type` is declared per upload rather than assumed by the
server: the wire carries `audio/mp4` from an iPhone and `audio/ogg` from an Android.

**The outbox is a JSON manifest, not SQLite.** Room is first-party on Android; the iOS
equivalent is SwiftData, which would bring a schema, a migration story and a dependency on the
UI process's model container to hold a list of the notes made since the phone last had signal.
A single-writer actor over an atomic rename gives that list the one property it needs, which is
that a crash mid-write leaves the previous manifest intact. `OutboxStoring` is where the swap
happens if the queue ever grows past what a person could have recorded offline.

**Background uploading is weaker here, and it is not a bug.** `WorkManager` guarantees a queued
job eventually runs and waits for connectivity to do it. `BGTaskScheduler` promises only that it
may. The iOS mechanism that would close the gap is a background `URLSession`, which continues
transfers after the app is suspended — but the resumable protocol is a sequential loop of
`PATCH`es whose next offset comes from the previous response, and a background session delivers
responses to a delegate after relaunch rather than inline. Moving to it is a redesign of
`Uploader`, not a configuration change. In practice a note recorded offline uploads the next
time its owner opens the app, which is the same moment they would look for it. **This is the
right next piece of work on this app.**

There is also one place where iOS is stricter, and the code reflects it: files are encrypted
with `.complete` protection by default, so both the outbox manifest and the Keychain entry are
explicitly lowered to `...UntilFirstUserAuthentication`. A background upload runs when nobody is
looking at the screen, and a queue that can only be read while unlocked is not an offline
outbox.

## Where this lags the Android client

Two things the Android app now does and this one does not, both added after this app was
written:

- **Correcting a transcript** — `PATCH /v1/evidence/{id}/transcript` (§3.9, ADR 0018). The
  server keeps what the model produced beside the correction, so the screen shows which lines a
  person touched and can put them back. `TranscriptSegment` here has no `original_content`,
  `original_speaker` or `edited_at`, and `AudioEvidence` has no `transcript_edited_at`.
- **Citing a line into a mission** — `POST /v1/claims/proposals` with `segment_id` support.
  This is the step that gets something said out loud into a context pack, because packs are
  compiled from claims and the evidence they cite. Without it a recording made on an iPhone is
  searchable and never reaches an agent.

Neither is hard: both are one method on `BrainClient` and one screen. The wire shapes to mirror
are in `packages/contracts/src/uploads.ts` (`CorrectTranscriptBody`) and
`packages/contracts/src/cognition.ts` (`ProposeClaimBody`), and
`apps/mobile-android/core/.../Transcripts.kt` holds the rule for which lines a correction
sends — worth reading before writing the Swift, because it is the part that goes quietly wrong.

## What has not been verified

`RobbieKit` builds and its 23 tests pass, on Swift 6.0.3. **The app target has never been
compiled**, because it was written on Linux, where there is no iOS SDK. Every file under
`Robbie/Sources` parses (`swiftc -parse`), which catches syntax and nothing else. Treat the
first build in Xcode as a debugging session rather than a formality — the likeliest friction is
in `Recorder.swift`, where `@Observable` sits on an `NSObject` subclass that is also an
`AVAudioRecorderDelegate`.

Nothing here has been run against a real Brain Server from a real phone.

## Not built yet

- **Missions, review and approvals** (§2.3). The endpoints exist; the screens do not.
- **The share extension** — a separate target with its own sandbox, writing into an App Group
  container the main app reads. §2.3 asks for it; nothing here provides it.
- **`POST /v1/client-commands/batch`** (§17.2) — the outbox here handles audio, because uploads
  are the only sync endpoint that is built. Text captures and claim decisions made offline need
  the batch endpoint, which does not exist on the server yet.
- **Notifications** (§2.3) — needs a device-token table and an APNs sender on the server.
- **Device registration** (§7.5). The app authenticates as the person, not as a device, so
  per-device revocation is not possible yet.
- **The watchOS target** (ADR 0017) — record on the wrist, hand the file to the phone with
  `WCSession.transferFile`. It belongs in this project rather than a separate one, because a
  watchOS app is embedded in the iOS bundle and `WCSession` pairs the two. It never talks to the
  server: §17.1 puts `device_identity`, `pending_outbox` and `upload_chunks` on the phone.
  `WKExtendedRuntimeSession` is what keeps a recording alive after the wrist drops.

## Reading it

Nothing here imports from `apps/mobile-android`. The wire contract in `docs/openapi.json` is the
only shared artefact, and it is CI-checked for drift.

Start at `RobbieKit/Sources/RobbieKit/Uploader.swift` — the resume logic is where the thinking
is. `Contracts.swift` is meant to be read side by side with `packages/contracts/src/uploads.ts`;
that comparison is the review a generated client would not permit.

The words for the four standing states and for what is happening to a note come from
`packages/ui`, copied into `UI/Vocabulary.swift` with a comment saying where from — so a person
who records on their phone and reads on the web sees one note that does not change its mind
about what is happening to it.
