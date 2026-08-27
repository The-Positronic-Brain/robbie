# packages

Shared libraries.

| Package          | State                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| `contracts/`     | **Built.** TypeBox schemas — wire types, runtime validation, generated OpenAPI                        |
| `domain/`        | **Built.** Pure domain logic; imports no framework, driver or model SDK (§5.2)                        |
| `db/`            | **Built.** Pool, tenant transactions, migration runner                                                |
| `sdk-ts/`        | Fase 4 — generated from OpenAPI. Extracted to `the SDK package` when it has independent consumers (§22.3) |
| `mcp-server/`    | Fase 4 — MCP adapter over the same commands and queries (§14.1)                                       |
| `connector-sdk/` | Fase 6 — the contract third-party connectors implement (§16.4)                                        |
| `ui/`            | Fase 5 — shared React components                                                                      |
