# apps

Client interfaces.

| Directory         | Spec | Status                                                                                                   |
| ----------------- | ---- | -------------------------------------------------------------------------------------------------------- |
| `web/`            | §2.4 | Built. React + TypeScript, served by nginx                                                               |
| `desktop/`        | §2.2 | Built. Tauri 2 + React, plus the local bridge                                                            |
| `mobile-android/` | §2.3 | Voice capture, outbox, transcript correction and citing. Kotlin + Compose; owns the Galaxy Watch app too |
| `mobile-ios/`     | §2.3 | Voice capture and outbox. Swift + SwiftUI; owns the Apple Watch app too                                  |

`web/` and `desktop/` share their views through [`@robbie-brain/ui`](../packages/ui). The two mobile
codebases share nothing with them and nothing with each other — see
[ADR 0017](../adr/0017-mobile-and-watch-clients.md) — beyond the wire contract in
`docs/openapi.json`, which is CI-checked for drift.

Every client speaks the same REST + WebSocket contract as everything else
([ADR 0007](../adr/0007-rest-websocket-mcp-adapters.md)), so nothing in the server waits on
them. They hold a cache and an offline outbox, never a replica of the memory (§17.1).
