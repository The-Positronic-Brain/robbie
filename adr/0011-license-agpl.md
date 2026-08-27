# ADR 0011 — AGPL-3.0-or-later

- **Status:** Accepted
- **Date:** 2026-08-27
- **Spec reference:** §30 decision 5

## Context

§30 lists licensing as a decision that must not stay implicit. Robbie is a self-hostable
server holding people's private memory. The promise in §0.2 — "your work should survive every
model" — is only credible if the implementation stays open and inspectable, and if a person
running it can verify what it does with their data.

The realistic risk is not someone reading the code; it is a hosted, closed derivative of
Robbie becoming the way most people encounter it, with the modifications that matter — the
policy engine, the retention behaviour — unavailable to the people whose memory it holds.

## Decision

**AGPL-3.0-or-later** for the repository.

The network-use clause is the operative part: anyone offering Robbie as a service must offer
the corresponding source, including their modifications.

Extracting `packages/contracts` under a permissive licence is anticipated but deliberately not
done yet. §22.3 says to split a repository only once independent consumers exist; the same
logic applies to licensing, and relicensing a subtree is easy while the contributor list is
short.

## Consequences

Easier: modifications to a hosted Robbie flow back. It also preserves the option to sell
commercial exceptions later, since the copyright holder can dual-license.

Harder: some organizations will not deploy AGPL software, and some contributors avoid it.
Permissive-licensed projects will not embed this code.

Explicitly unresolved: §0.6 and §30 decision 11 still require formal trademark and IP
clearance for the names before any commercial launch. A licence choice is not that clearance.

## Alternatives considered

**Apache-2.0.** Maximum adoption and an explicit patent grant, and the right answer for the
future protocol and SDK repositories. Rejected for the server: it permits precisely the closed
hosted derivative this decision exists to prevent.

**BSL / SSPL.** Rejected: neither is an OSI-approved open source licence, and §0.2 claims the
category "open cognitive infrastructure". Claiming open infrastructure under a source-available
licence would be a marketing claim the licence does not support.

**No licence yet.** Rejected: "all rights reserved" by default, which blocks contribution.
