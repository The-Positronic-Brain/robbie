# ADR 0030 — A person is known to the people they share a space with

- **Status:** Accepted
- **Date:** 2026-12-22
- **Spec reference:** §7.1, §8.4, ADR 0026

## Context

One installation can serve people who do not know each other: a household, and somebody's company
with a partner in it. To each of them a shared space is an organization of its own. ADR 0026 let
every member list the whole installation and add anybody in it by id, so each could see who the
others live or work with.

## Decision

**A member sees themselves and whoever shares a live space with them that is not a personal one.** The
organization role changes nothing here. Administering accounts is a separate route, as before.

**Anybody else is reached by their exact username.** An owner of a shared space adds them with it. The
user id works only for somebody already seen. One answer covers no such person, a disabled account,
another installation and an id that is not one of the caller's: 404, `No such person.`

**Authority comes first.** Whether the caller owns the space, and whether it can take members, is
settled before anybody is looked up.

**Attempts by username are limited**, to 10 per caller in 15 minutes, successful ones included.

**The database holds the rule** (migration 0036), in the functions that list and add people. The API
only picks one and counts the attempts.

**People see a shared space as an "organization"**, and their own as "Personal". The installation's
own `organizations` row is never shown by name. Tables, routes and fields keep their names.

## Consequences

- To invite somebody new, the owner has to be told their username. A client can no longer offer a list
  of everybody.
- A person who shares nothing is offered nobody, until they add somebody by name or are added.
- A successful add says the username exists, and adds that person without asking them. So does knowing
  the name. Invitations that wait for a yes would close this and are not built.
- The limit is in memory, per server process, like the sign-in limits.

**Not defended:**

- The history of a shared space keeps the ids, without names, of people who have since left it, and
  whoever joins later can read it.
- An administrator sees every account, on their own route and in the trail of account acts.
- Arbitrary SQL as `robbie_app` (see the threat model).

## Alternatives considered

| Option                                     | Verdict                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------ |
| One `organizations` row per group          | An account and its personal memory would have to live in several (ADR 0026).   |
| Keep the list, hide it in the clients      | The API would still answer.                                                    |
| Filter in the route only                   | The functions would still hand out everybody, and the lookup needs one anyway. |
| Find people by part of a name              | A search over strangers is the directory again.                                |
| Invitations the other person has to accept | Better, and more to build: pending state, notification and two screens.        |
