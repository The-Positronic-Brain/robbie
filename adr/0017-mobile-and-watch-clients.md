# ADR 0017 — Native clients per platform, with the watch app inside each

- **Status:** Accepted — supersedes [ADR 0010](./0010-mobile-framework-after-spike.md)
- **Date:** 2026-08-28
- **Spec reference:** §2.3, §6.4, §17.1–17.3, §18, §30 decision 2

## Context

ADR 0010 deferred the mobile framework to a spike between Tauri 2 and Flutter, to be decided
from measurements against the eight capabilities in §6.4. Three things have changed.

**A watch client is in scope.** Record audio on the wrist, hand it to the phone. This is not a
variation on the phone app, and it settles part of the question before any spike runs:

- **watchOS apps can only be written in Swift and SwiftUI.** No cross-platform framework
  targets it — not Flutter, not Tauri, not React Native.
- **Wear OS is Kotlin and Compose for Wear OS** in practice. Tiles, complications, ambient
  mode and Android 14's typed microphone foreground service have no portable equivalent.

So the watch apps are native under every option. What that changes is the phone side: whichever
framework runs there must expose a native module in _both_ Kotlin and Swift to receive from the
watch, because the transports are platform APIs — `ChannelClient` from the Wearable Data Layer
on Android, `WCSession` from WatchConnectivity on iOS. Every candidate needs native code; the
question becomes which needs the least _remaining_ native code on top of that.

**The iOS app has a separate owner.** A colleague will build it. That removes the single
strongest argument for a cross-platform framework — that one person cannot maintain two native
apps — and replaces it with a cost. A shared codebase means shared build tooling, shared
dependency upgrades, shared merge conflicts and a shared release cadence between two people
working on different platforms with different release constraints. Two codebases with one wire
contract between them is the arrangement that lets each side move without asking.

**`@robbie-brain/sdk` turned out to be portable**, which mattered while the phone app was going to be
one JavaScript codebase. It is a plain `fetch` client with no DOM dependency, so it would have
run unchanged in React Native. With separate native codebases that advantage disappears — and
§6.4 already anticipated the replacement: _"SDK generado desde OpenAPI"_. `docs/openapi.json`
is generated and CI-checked for drift, so a Kotlin client and a Swift client are generated
artefacts, not hand-maintained ones.

## Decision

Two codebases, each owning its platform's phone _and_ watch app:

```
apps/mobile-android/     Kotlin, Jetpack Compose
  :phone                 §2.3 — capture, review, approvals, outbox
  :wear                  Compose for Wear OS — record and hand over
  :core                  contract types, outbox, sync; shared by both
apps/mobile-ios/         Swift, SwiftUI
  Robbie (iOS)           §2.3
  Robbie Watch (watchOS) record and hand over
  RobbieKit              shared framework target
```

**The watch app lives inside its platform's project, not in a folder of its own.** The tooling
requires it: a Wear OS module must share the Gradle project, application id and signing key
with the phone app for the Data Layer to pair them, and a watchOS target must sit in the same
Xcode project to be embedded in the iOS bundle and to use WatchConnectivity. Splitting them
out would fight both toolchains for a tidier directory listing.

**The watch never talks to the Brain Server.** It records, buffers locally, and hands the file
to the phone — `ChannelClient` on Wear OS, `WCSession.transferFile` on watchOS, both of which
queue and deliver even when the phone app is not running. The phone enqueues it in the outbox
and performs the resumable upload.

That boundary is deliberate. Letting the watch upload directly would give it its own
credential, its own device identity, its own outbox and its own share of §8's isolation
surface, to reach the same row in the same table. §17.1 already places `device_identity`,
`pending_outbox` and `upload_chunks` on the phone; the watch holds a recording and a transfer
queue, and is offline-tolerant by being dumb rather than by being careful.

**The wire contract is the only shared artefact.** Neither client imports from the other and
there is no shared runtime; `docs/openapi.json` is what keeps them agreeing, and it is
CI-checked for drift.

Generating the client code from it remains the intent, and is not what the first pass on either
platform does. Each app touches six endpoints — enough to fit on one screen, and fewer than the
moving parts a generator adds to the build. Hand-written types in `:core` and in `RobbieKit` are
reviewable against `packages/contracts` by reading them side by side, which a generated file is
not. Generate when the surface outgrows what a reviewer can hold in their head; the shapes are
already named after their wire fields, so that change is mechanical when it comes.

Three divergences between the two clients came out of building them, and none of them is an
accident of who wrote which:

- **The audio format differs.** Android records OGG/Opus; iOS records AAC in MP4, because iOS
  cannot encode Opus outside a CAF container. This is the reason `media_type` is declared per
  upload rather than assumed by the server, and the reason the transcription path decodes with
  ffmpeg rather than parsing a container it expects.
- **The outbox is stored differently.** Room on Android, a JSON manifest written through an
  atomic rename on iOS. SwiftData is the nominal equivalent of Room and brings a schema, a
  migration story and a coupling to the UI process's model container, to hold the notes made
  since the phone last had signal.
- **The two are no longer at the same feature line.** Transcript correction (§3.9) and citing
  a line into a mission (§3.4) were built on Android and on the web; the iOS app has neither
  yet. This is the cost the decision accepted made concrete — two codebases with separate
  owners move at separate speeds — and it is a schedule difference rather than a design one:
  both are one client method and one screen against contracts that already exist.
- **Background uploading is weaker on iOS**, and the platforms are genuinely unequal here.
  `WorkManager` guarantees a queued job eventually runs; `BGTaskScheduler` promises only that it
  may. Closing the gap means driving the chunked upload from a background `URLSession`
  delegate — a redesign of the uploader rather than a setting. Until then an iOS note recorded
  offline uploads when the app is next opened.

**ADR 0010's spike is cancelled, not deferred.** Six of its eight criteria were framework
comparisons, and there is no longer a framework to compare — native code either has the
capability or the platform does not offer it. Criteria 2 and 8 survive as ordinary engineering
work on both platforms: recording with the screen locked, and what a day of it costs in
battery. Those are measured during the build, not before it.

## What has to exist first

The clients are not the critical path. Three of the six §17.2 sync endpoints do not exist:

- `POST /v1/uploads` and `PATCH /v1/uploads/{id}` — resumable, chunked, content-addressed.
  Nothing can send audio until this exists, on any platform.
- `POST /v1/client-commands/batch` — how the offline outbox drains (§17.3). The deterministic
  `client_command_id` the desktop bridge derives is the same mechanism, so replay is already
  solved; batching is not.

Transcription itself is built — see [ADR 0018](./0018-transcription-and-diarization.md) — but
nothing enqueues a `transcribe` job, because nothing can receive audio yet.

Push notifications additionally need a device-token table and a sender for FCM and APNs.
Device credentials are specified in §7.5 and are currently the dev-token stopgap.

## Consequences

Easier: each platform uses its own idioms with nothing in the way — background audio, the share
sheet, notifications and secure storage are all first-party APIs rather than a plugin wrapping
one. Two people can work without coordinating on tooling. The watch app is a module of the
phone app, which is what both platforms expect, so the fiddliest integration in the whole plan
is the one the tooling is designed for.

Harder: two full UI implementations of §2.3, in two languages this repository does not
otherwise use, and — until a generator runs — two hand-maintained copies of the wire types. They will drift — in wording, in interaction, in what a state means — and
nothing prevents it structurally. The mitigations are that `docs/openapi.json` is CI-checked so
the _contract_ cannot drift silently, and that both clients take their vocabulary from
`packages/ui`, whose standing rail already fixes what the four states are called — on iOS that
is `UI/Vocabulary.swift`, which carries the labels and a comment naming the file they came from,
so a reader can check them rather than trust them.

Also harder: the iOS side is unbuildable without a Mac, which makes it genuinely dependent on
its owner rather than nominally so. That was true of every option that shipped an iOS app.

## Alternatives considered

**React Native via Expo**, one TypeScript codebase for both phones, reusing `@robbie-brain/sdk`
unchanged and building iOS in the cloud through EAS. This was the recommendation before the
separate iOS owner was known, and it was the right one then: it answered seven of §6.4's eight
criteria with first-party modules and kept everything in one language. Rejected now because a
shared codebase is a coordination cost that only pays back when one person maintains it. Its
remaining advantage — that the maintainer would not write Kotlin — is smaller than it looks, since the
Wear OS app is Kotlin regardless and the Expo route additionally needs a hand-written Kotlin
module to bridge the Data Layer to JavaScript.

**Flutter**, ADR 0010's fallback and the strongest offline-first story. Rejected for the same
coordination reason, plus a Dart reimplementation of the client and a second UI framework that
neither platform's watch can use.

**Tauri 2 everywhere**, for one stack across desktop and mobile. Rejected on §6.4 criteria 3
and 6 before the ownership question even arises: an iOS share extension is a separate Xcode
target that Tauri's project generation does not scaffold and regenerates over, and push
notifications have no official plugin — both would be custom Kotlin and Swift anyway.

**Kotlin Multiplatform with Compose Multiplatform**, sharing logic between the Android phone
and Wear apps and compiling to iOS. Genuinely strong on the Android side, which is why
`:core` exists as a plain Kotlin module — if the iOS side ever wants to consume it, KMP is the
migration path rather than a rewrite. Rejected as the primary structure because watchOS still
needs separate Swift, and it would hand the iOS owner a toolchain they did not choose.

**A mobile web app**, or a PWA. Rejected as ADR 0010 rejected it: no background audio, no share
sheet, no reliable notifications. A watch cannot talk to it at all.
