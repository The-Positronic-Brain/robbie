# ADR 0026 — Local accounts, and an administrator who cannot read

- **Status:** Accepted
- **Date:** 2026-12-21
- **Spec reference:** §3.5, §7.1, §7.2, §7.4, §7.5, §8

## Context

A household wants to run one installation for several people. Each person needs memory nobody
else sees, and some projects need to be written and read by more than one of them.

The schema already has users, organizations, spaces and memberships, and every entity, claim and
note belongs to exactly one space (ADR 0005). Two things stood in the way:

1. Nothing could create a user, a space or a membership except the development seed, and the only
   human sign-in was the development issuer.
2. An organization owner or admin implicitly reached **every** space in the organization
   (`has_space_permission`, migration 0005). Whoever administered a household would read everyone's
   private notes, silently.

## Decision

**One organization, one personal space per person, and a shared space per joint project.** A
company named in a personal note is an entity of that personal space. The same name in a shared
space is a different entity. Nothing links the two or reveals that the other exists.

**Administration is not access.** Organization roles stop granting anything on a space. Contents
are reached only through an explicit space membership or grant. An administrator creates people,
disables them, changes their organization role and issues setup codes. They do not see the names or
the existence of spaces they are not a member of.

**Personal spaces have exactly one member.** The database refuses a second one, whoever asks.

**A member creates shared spaces and their owner invites.** Any organization member other than a
guest can create a `project` or `home` space and becomes its owner. Only a space owner changes its
members, and only to people in the same organization. A space always keeps at least one owner, and
an organization keeps at least one enabled owner or admin.

**Local accounts, beside OIDC and not instead of it.** A person signs in with a username and a
password. The administrator never chooses or learns the password: creating a person returns a
single-use, expiring setup code, shown once and stored as a digest, with which that person sets
their own. A reset is a new setup code. Redeeming it ends every existing session of that person.

**Sessions are opaque and server-side.** The token is random and only its digest is stored, so
signing out, resetting a password or disabling a person takes effect on the next request. Devices
keep using their own keys (ADR 0019), paired from the person's own session.

**The first administrator comes from a CLI on the server**, using the migrator role. There is no
unauthenticated "become the first admin" route to race for.

**The compute worker is granted each new space when it is created.** Only principals explicitly
marked as the installation's compute worker receive that grant. Other agents still need a grant
made on purpose.

## Consequences

- An administrator who also wants a memory of their own uses a second, ordinary account.
- This is isolation between accounts, **not encryption against the operator**. Whoever controls the
  machine, the database or its backups can read everything. An administrator can also issue a setup
  code and sign in as someone. That cannot be hidden, since the person's own password stops
  working and the act is audited, but it is not prevented. The user guide has to say so.
- Existing organization owners lose implicit reach. The migration makes them explicit owners only of
  spaces that would otherwise have no owner.
- Disabling the only owner of a shared space leaves it without someone who can change its members
  until that person is enabled again. Other members keep working in it.
- Moving a note between spaces is still not possible (ADR 0005). Sharing means capturing into the
  shared space.

## Alternatives considered

| Option                                       | Verdict                                                                                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| One organization per person                  | Clean isolation, but a shared project would belong to one of them, and each worker principal is per tenant. |
| Keep admin reach, except for personal spaces | A private project would still be exposed. The rule should not depend on picking the right kind.             |
| Require an external OIDC provider            | Still supported. Too much to operate for a home network.                                                    |
| Administrator sets the initial password      | The administrator then knows it, and people keep initial passwords.                                         |
