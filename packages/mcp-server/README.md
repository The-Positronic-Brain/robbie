# @robbie-brain/mcp-server

**Not implemented — Fase 4** (spec §14.1, Epic J).

An MCP adapter over the existing commands and queries — not a parallel implementation
([ADR 0007](../../adr/0007-rest-websocket-mcp-adapters.md)).

Planned tools: `brain_search`, `brain_get`, `brain_context`, `brain_timeline` (read);
`brain_capture` (low-risk write); `brain_propose_claim`, `brain_propose_action` (proposals
only); `brain_record_decision`, `brain_report_outcome` (writes).

There is deliberately **no** generic `brain_execute` (§14.1). Authorization is OAuth 2.1/OIDC
with a validated audience, per-tool and per-space scopes, short-lived tokens, and no token
passthrough (§14.2). The read server is logically separate from the action endpoint.
