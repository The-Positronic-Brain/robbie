# ADR 0010 — Defer the mobile framework choice to a spike

- **Status:** Superseded by [ADR 0017](./0017-mobile-and-watch-clients.md)
- **Date:** 2026-08-27
- **Spec reference:** §6.4, §30 decision 2

## Context

Mobile is the capture surface: push-to-talk, share sheet, photos, resumable uploads, an
offline outbox, secure storage and notifications (§2.3). Tauri 2 covers desktop, Android and
iOS from one codebase and would share the React workspace UI. Flutter has mature offline-first
patterns and unambiguous native access.

The honest position is that nobody knows yet which one survives contact with the requirements
in §6.4 — particularly recording with the screen locked, and battery cost.

## Decision

**Do not choose yet.** Record the criteria now and decide from measurements in Fase 5.

The spike must demonstrate, on both platforms:

1. microphone capture with echo cancellation;
2. recording with the screen locked;
3. share-sheet ingestion;
4. resumable uploads across a network change;
5. secure token storage;
6. push notifications;
7. a SQLite outbox surviving a force-quit;
8. measured battery cost of a typical capture day.

Nothing in the server depends on the answer: mobile is a client of the same REST + WebSocket
contract as everything else (ADR 0007), and this build ships no mobile code.

## Consequences

Easier: the decision is made with evidence, and the server is not shaped around a guess.

Harder: mobile work cannot start until the spike runs, and `apps/mobile/` stays a stub.

## Alternatives considered

**Commit to Tauri 2 now** for a single stack across desktop and mobile. Rejected: §6.4 lists
eight capabilities whose Tauri support is exactly what is uncertain, and discovering a gap
after building the app is far more expensive than a spike.

**Commit to Flutter now** for the safest native story. Rejected: it duplicates the UI layer
for a risk that may not exist, and it splits the codebase from web and desktop.

**Ship a mobile web app.** Rejected: no background audio, no share sheet, no reliable
notifications — it fails §2.3 outright.
