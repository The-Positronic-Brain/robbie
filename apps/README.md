# apps

Client interfaces. **None are implemented yet — Fase 5** (spec §27).

| Directory  | Spec | Plan                                                                              |
| ---------- | ---- | --------------------------------------------------------------------------------- |
| `web/`     | §2.4 | React + TypeScript. Universal access, org/team administration, audit review       |
| `desktop/` | §2.2 | Tauri 2 + React. Mission canvas, filesystem bridge, local compute worker host     |
| `mobile/`  | §2.3 | Framework undecided — see [ADR 0010](../adr/0010-mobile-framework-after-spike.md) |

All three are clients of the same REST + WebSocket contract as everything else
([ADR 0007](../adr/0007-rest-websocket-mcp-adapters.md)), so nothing in the server waits on
them. They hold a cache and an offline outbox, never a replica of the memory (§17.1).
