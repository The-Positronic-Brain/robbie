# Security

## Reporting

Report vulnerabilities privately through GitHub's _Report a vulnerability_ on this repository,
or by email to the maintainer listed on the organization profile. Please do not open a public
issue for an unfixed vulnerability.

Include what you did, what happened, and what you expected. A proof of concept helps. You will
get an acknowledgement within a few days; this is a small project and there is no paid bounty.

## Scope and status

Robbie is pre-1.0 and has not been audited. Do not put data you cannot afford to lose or
expose into an internet-facing installation yet.

[`docs/threat-model.md`](docs/threat-model.md) maps the twelve threats in §19.1 of the spec to
their controls and marks honestly which are implemented, partial, or designed only. Read it
before deploying.

## Especially interested in

- **Cross-tenant leakage.** Any path where one organization observes another's data, ids,
  counts, timings or error differences. This is the property the whole design rests on
  ([ADR 0002](adr/0002-postgres-tenancy-and-rls.md)).
- **RLS bypass.** A query shape, function, or role configuration that escapes the policies in
  migration 0005.
- **Idempotency abuse.** Causing a command to apply twice, or a replay to return another
  caller's result.
- **Authorization confusion.** Anything that lets a token act for an organization, space or
  device it was not issued for.

## Known gaps in this build

Not vulnerabilities — unimplemented work, listed so reports can focus elsewhere:

- no rate limiting;
- no encrypted backups, and no restore tooling;
- verifiable deletion (§19.5) is designed in the schema but not implemented;
- the dev issuer is not a real OIDC provider (it refuses to run under `NODE_ENV=production`);
- connectors, actions and grant issuance do not exist yet.
