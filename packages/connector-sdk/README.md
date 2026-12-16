# @robbie-brain/connector-sdk

**Not implemented — Fase 6** (spec §16.4, Epic L).

The contract a connector implements: permitted actions, JSON schemas, preconditions, preview,
idempotency, timeout, postconditions, compensation, secret references, and a network egress
allowlist.

Connectors run sandboxed with their own tokens. **The model never receives credentials**
(§16.4). Extracted to `herbie-connectors` when third parties are writing them (§22.3).
