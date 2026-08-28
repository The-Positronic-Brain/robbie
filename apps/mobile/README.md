# apps/mobile

**Not implemented — Fase 5.**

Capture and control: push-to-talk, share sheet, quick queries, reviewing proposed memories, approving actions, and an offline outbox (spec §2.3).

React Native via Expo, using `@robbie/sdk` and `@robbie/contracts` unchanged — see [ADR 0017](../../adr/0017-mobile-and-watch-clients.md). The watch clients are native (Kotlin for Wear OS, Swift for watchOS) and hand their recordings to this app rather than to the server.

Blocked on three server endpoints that do not exist yet: `POST /v1/uploads`, `PATCH /v1/uploads/{id}` and `POST /v1/client-commands/batch` (§17.2), plus a `transcribe` job type in `services/ai-worker` (§18).
