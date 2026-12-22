# @robbie-brain/mcp-server

The MCP adapter over the Brain Server's existing commands and queries — not a parallel
implementation ([ADR 0007](../../adr/0007-rest-websocket-mcp-adapters.md),
[ADR 0014](../../adr/0014-context-compiler-and-mcp-adapter.md)). Stdio, newline-delimited JSON-RPC.

Tools: `brain_search`, `brain_context`, `brain_get`, `brain_timeline` (read); `brain_capture`
(low-risk write); `brain_propose_claim` (proposal only); `brain_record_decision`,
`brain_report_outcome` (writes; both are stored as proposed, ADR 0023).

There is deliberately **no** generic `brain_execute` (§14.1), and no tool to accept, retract or
correct a claim: an agent proposes, a person decides.

## Configuration

| Variable                  | Meaning                                                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ROBBIE_API_URL`          | Brain Server base URL (default `http://localhost:8080`)                                                                                                        |
| `ROBBIE_MCP_TOKEN`        | The token of an [agent](../../docs/agents.md) (`rba_…`). Nothing else is accepted: a session or a device credential would make the agent its person (ADR 0029) |
| `ROBBIE_ORGANIZATION_ID`  | The organization to act in                                                                                                                                     |
| `ROBBIE_MCP_SOURCE_TYPES` | Optional, e.g. `user,device`: the only evidence sources the agent may search                                                                                   |

## Provenance (ADR 0024)

What the agent captures is stored as `source_type: model`, whatever it asks for. Every search hit
names its source. With `ROBBIE_MCP_SOURCE_TYPES` set, the agent's own `source_types` can narrow
the list but never widen it, and a search for nothing allowed is refused before it reaches the
server.
