# Contributing

Early-stage. The architecture is settling, so the most valuable contributions right now are
questions about the decisions in [`adr/`](adr/) rather than large pull requests.

## Setup

```bash
pnpm install
cp .env.example .env
docker compose -f infra/compose/docker-compose.yml up -d postgres
pnpm db:migrate && pnpm db:seed
```

## Before opening a pull request

```bash
pnpm format && pnpm lint && pnpm typecheck && pnpm test && pnpm test:rls
```

If you touched a route schema, regenerate the contract: `pnpm openapi:generate`. CI fails on
drift between `docs/openapi.json` and the code.

## Things that will be asked in review

The [ten commitments](README.md#design-commitments) are enforced, not aspirational. In
particular:

- **Every write goes through `executeCommand`.** Not "usually" — a handler that writes state
  directly skips the event, the outbox job and the audit entry, and the invariant is only true
  because it is impossible to bypass.
- **Every query names its scope.** No default space, no "current" organization inferred
  server-side.
- **`packages/domain` imports no framework, driver or model SDK.** ESLint enforces this; if
  you need infrastructure there, you need a port instead.
- **No content in logs or audit details.** IDs, hashes and sizes only (§24).
- **Errors must not reveal that another tenant's object exists.** A forbidden read and a
  nonexistent id return the same response.

## Migrations

Plain SQL in `infra/migrations`, as `NNNN_name.up.sql` plus a required `NNNN_name.down.sql`.
CI asserts up → down → up.

Applied migrations are immutable: the runner records a checksum and refuses to run if the file
changed. Add a new migration instead.

Anything touching RLS deserves a test in `tests/rls/` in the same pull request.

## Architecture decisions

A change that contradicts an ADR needs a new ADR superseding it, not a quiet edit. Use
[`adr/0000-template.md`](adr/0000-template.md); the "Alternatives considered" section is the
point of the document.

## Licensing

Contributions are accepted under [AGPL-3.0-or-later](LICENSE).
