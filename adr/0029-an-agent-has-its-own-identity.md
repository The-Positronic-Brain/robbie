# ADR 0029 — An agent has an identity of its own

- **Status:** Accepted
- **Date:** 2026-12-22
- **Spec reference:** §3.4, §7.5, §11.3, §14.1, ADR 0014, ADR 0019, ADR 0023, ADR 0024, ADR 0026

## Context

ADR 0023 says that an agent proposes and a person accepts, and every handler checks it. But the
documented setup of the MCP server gave the agent a **device credential**, and a device is its person.
The checks were right and the identity that reached them was wrong: a decision an agent recorded was
stored as accepted, decided, and made by the person. The same token could accept claims, link notes and
read every space of that person. No route outside the compute worker's could produce anything but a
person.

## Decision

**An agent is a service principal of kind `agent` that acts for one person.** The database does not let
one exist without that person, change hands, or become a compute worker.

**Its credential is an opaque token** (`rba_`, 32 random bytes), stored as a SHA-256 digest, shown once,
revoked or replaced at once, with an expiry if the person wants one. It is looked up by one function that
answers one exact digest. It is good for nothing else: not for `/v1/auth/token`, not for a worker route.

**It reaches the spaces its person names, to read or to write, and never more than the person has now.**
The effective permission is the lower of the two and is computed by the database at each request, in
the function every policy already asks. Leaving a space, or the organization, also ends the
agent's grants there, so that coming back does not silently bring the agent back. A trigger on the two
membership tables does it, so removing somebody with SQL is no different. Only the person can grant, their personal space included.
An administrator learns nothing: neither that the agent exists nor what it reaches.

**Everything is closed unless listed.** An agent reaches the eight routes the MCP tools call
(`AGENT_ROUTES`). A test walks every registered route and fails when another one answers it.

**What it writes says so.** A capture is `model`, whatever the client declares, and a constraint refuses
`user` and `device`. A decision and an outcome wait as proposals, an outcome is `agent_report`, and
claims, timeline and review queue name the agent and whom it acts for, to those who can read the space.
It links no note and creates no mission. A `client_command_id` belongs to whoever used it, for that kind
of command: anybody else, person or agent, gets a mismatch and not the stored result. Only a compute job's
retry may come from another worker, because its lease passes to whichever is free. A new reading of a
corrected note (ADR 0028) never replaces its proposals.

**Taking back its own proposal does not reach what a person settled.** The doubt of ADR 0012 passes to
the claims nobody has settled, and the answer lists the settled ones it left alone (`spared_settled`).
A person's retraction and a corrected source work as before.

**Only a signed-in person manages agents**, and only their own. Not a paired device, because a credential
that makes others outlives its own revocation. A setup code revokes the person's agents, as it ends their
sessions and devices: whoever had the account may have made one.

**The MCP server refuses to start with any other token.**

## Consequences

- An existing MCP setup stops working until its person creates an agent. That is the point.
- What agents already wrote through a device credential stays recorded as the person's. Nothing in the
  data tells it apart, so nothing is rewritten.
- Disabling a person suspends their agents; enabling them again brings the agents back, like devices.
- Revoking keeps the row, because it is the author of what it wrote. The migration does not go down while
  an agent is live, or once one has written a note or reported an outcome: the schema before could only
  record that a person vouched for it.

**Not defended:**

- A person's session or a device credential handed to an agent makes it that person, and the server
  cannot tell. The `brain` CLI is the person's own tool and works this way.
- An agent running on the person's machine, under their user, can take the session from the browser or the
  shell.
- A person who accepts proposals in bulk without reading them.
- Arbitrary SQL as `robbie_app` (see the threat model).

## Alternatives considered

| Option                                  | Verdict                                                                  |
| --------------------------------------- | ------------------------------------------------------------------------ |
| A flag on a device ("this is an agent") | Still the person's identity; each handler would have to remember to ask. |
| Client credentials, as the worker's     | A long-lived secret in exchange for a JWT that outlives revocation.      |
| A copy of the person's access           | An agent for one project would read the personal space.                  |
| Check scope in TypeScript               | One forgotten query is a leak; the policies already ask one function.    |
| List the routes that are closed instead | The next route would be open by default.                                 |
