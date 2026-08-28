# ADR 0017 — React Native (Expo) on the phone, native code on the watch

- **Status:** Accepted — supersedes [ADR 0010](0010-mobile-framework-after-spike.md)
- **Date:** 2026-08-28
- **Spec reference:** §2.3, §6.4, §17.1–17.3, §18, §30 decision 2

## Context

ADR 0010 deferred the mobile framework to a spike between Tauri 2 and Flutter, to be decided
from measurements against the eight capabilities in §6.4. Two things have changed since.

**A watch client is now in scope.** Capture audio on the wrist, hand it to the phone. This is
not a variation on the phone app; it is a third and fourth platform, and it settles part of the
question before any spike runs:

- **watchOS apps can only be written in Swift and SwiftUI.** There is no cross-platform
  framework that targets it — not Flutter, not Tauri, not React Native.
- **Wear OS is Kotlin and Compose for Wear OS** in practice. Tiles, complications, ambient
  mode and the foreground-service microphone type have no portable equivalent.

So the watch apps are native under every option. That is a fixed cost, not a differentiator.
What it does change is the phone side: whichever framework runs there must expose a native
module in _both_ Kotlin and Swift to receive from the watch, because the transports are
platform APIs — `ChannelClient` from the Wearable Data Layer on Android, `WCSession` from
WatchConnectivity on iOS. Every candidate now needs some native code, so the framework question
becomes: which one needs the _least remaining_ native code on top of that.

**`@robbie/sdk` turned out to be portable.** It is a plain TypeScript client over `fetch` with
a `fetchImpl` hook — the hook the desktop already uses to route requests through Rust. It has
no DOM dependency, so it runs unchanged anywhere JavaScript runs, including React Native.
`@robbie/contracts` and the pure-TypeScript parts of `@robbie/ui` (the standing rail, the
formatters) travel with it. ADR 0010 was written before that was known.

Measured against §6.4's eight capabilities, the three candidates are not close:

| §6.4                         | Tauri 2                                                                                  | Flutter                  | React Native (Expo)               |
| ---------------------------- | ---------------------------------------------------------------------------------------- | ------------------------ | --------------------------------- |
| 1. Microphone + cancellation | custom Kotlin/Swift plugin                                                               | `record`                 | `expo-audio`                      |
| 2. Recording, screen locked  | custom, both platforms                                                                   | custom-ish, well-trodden | custom-ish, well-trodden          |
| 3. Share sheet               | Android community plugin; **iOS needs a share extension target Tauri does not scaffold** | `receive_sharing_intent` | `expo-share-intent`               |
| 4. Resumable uploads         | write once in Rust — shared with desktop                                                 | Dart                     | `expo-file-system` + our protocol |
| 5. Secure storage            | keychain plugin                                                                          | `flutter_secure_storage` | `expo-secure-store`               |
| 6. Push notifications        | **no official plugin — custom FCM and APNs**                                             | `firebase_messaging`     | `expo-notifications`              |
| 7. SQLite outbox             | `tauri-plugin-sql` or `rusqlite`                                                         | `drift`                  | `expo-sqlite`                     |
| 8. Battery                   | unmeasurable until built                                                                 | unmeasurable until built | unmeasurable until built          |

Only criterion 2 is genuinely uncertain everywhere. Criteria 3 and 6 are where Tauri's mobile
support is thinnest, and they are exactly the two ADR 0010 flagged as the reason not to commit
to it early.

One more constraint that is specific to this project rather than to the frameworks: **this is a Windows and WSL2
machine, and no Mac is assumed.** Flutter and Tauri both require macOS and Xcode to produce an iOS build at all.
Expo builds iOS in the cloud through EAS, so the iPhone app can be developed and shipped from
Windows. The Apple Watch app will still need a Mac eventually — a watchOS target cannot be
developed blind — but that cost lands once, on the smallest of the four codebases, instead of
blocking the phone app.

## Decision

**Phone: React Native via Expo.** One TypeScript codebase for Android and iOS, using
`@robbie/sdk` and `@robbie/contracts` unchanged from the workspace.

**Watch: native, per platform.** Kotlin and Compose for Wear OS; Swift and SwiftUI for watchOS.
Each is a capture device and nothing else.

**The watch never talks to the Brain Server.** It records, buffers locally, and hands the file
to the phone — `ChannelClient` on Wear OS, `WCSession.transferFile` on watchOS, both of which
queue and deliver even when the phone app is not running. The phone enqueues it in the outbox
and performs the resumable upload.

That boundary is deliberate. Letting the watch upload directly would give it its own credential,
its own device identity, its own outbox and its own share of §8's isolation surface, to reach
the same row in the same table. §17.1 already places `device_identity`, `pending_outbox` and
`upload_chunks` on the phone; the watch holds a recording and a transfer queue.

**The spike still runs, but narrowed.** The framework question is answered above from
capabilities that can be checked without building anything. What cannot be checked that way is
criterion 2 and criterion 8: recording with the screen locked, and what a day of it costs in
battery, on both platforms. That is what the spike measures, and it is the one result that can
still overturn this — if Expo cannot hold a background recording reliably on iOS, the phone app
goes native there too, and the watch code is unaffected either way.

## What has to exist first

The framework is not the critical path. Three of the six §17.2 sync endpoints are not built,
and no amount of client work substitutes for them:

- `POST /v1/uploads` and `PATCH /v1/uploads/{id}` — resumable, chunked, content-addressed.
  Nothing can send audio until this exists.
- `POST /v1/client-commands/batch` — how the offline outbox drains (§17.3). The deterministic
  `client_command_id` the desktop bridge already derives is the same mechanism, so replay is
  already solved; batching is not.
- A `transcribe` job type in `services/ai-worker` — today it handles `echo` and `embed` only,
  and §18's voice pipeline begins with transcription.

Push notifications additionally need somewhere to send to: a device-token table, and a sender
for FCM and APNs. Device credentials are specified in §7.5 and are currently the dev-token
stopgap.

## Consequences

Easier: one language across web, desktop, mobile and the server. The SDK, the contracts and the
retry semantics are shared rather than reimplemented, so a change to the wire format cannot
drift between a TypeScript client and a Dart one. iOS is reachable without buying a Mac.

Harder: `packages/ui`'s view components do not come along. They are DOM and CSS, and they are
shaped for a wide window — the mission canvas is not a phone screen. What crosses over is the
design system and the vocabulary, not the components, and a second set of screens has to be
built and kept coherent with the first by discipline rather than by sharing code.

Also harder: four codebases instead of two, and two of them in languages this repo does not
otherwise use. The watch apps are small and should stay small — if a watch app grows a settings
screen, that is a signal something belongs on the phone.

## Alternatives considered

**Tauri 2 everywhere**, for one stack across desktop and mobile and Rust shared with the
existing bridge. Rejected on §6.4 criteria 3 and 6: an iOS share extension is a separate Xcode
target that Tauri's project generation does not scaffold and regenerates over, and push
notifications have no official plugin, so both would be custom native code in Kotlin and Swift —
on top of the watch bridge that is native anyway. The Rust-sharing argument is real but applies
to the resumable uploader alone, which is a few hundred lines.

**Flutter**, ADR 0010's fallback and the strongest offline-first story of the three. Rejected
because it answers a question we no longer have: its advantage over Expo is `drift` versus
`expo-sqlite` for the outbox, and its cost is a Dart reimplementation of `@robbie/sdk`, a second
language, and a Mac requirement for iOS. The outbox is the part of this we understand best —
the idempotency rules are already written and tested server-side.

**Kotlin Multiplatform with Compose Multiplatform**, which would share business logic with the
Wear OS app directly and is the best fit for the Galaxy Watch specifically. Rejected because
watchOS still needs separate Swift, Compose on iOS is younger than the alternatives, and it
shares nothing with the web and desktop clients that already exist.

**A mobile web app**, or a PWA. Rejected for the same reason ADR 0010 rejected it: no background
audio, no share sheet, no reliable notifications. A watch cannot talk to it at all.
