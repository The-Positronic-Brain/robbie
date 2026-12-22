# People and shared spaces

How to run one Robbie for several people: an account each, memory nobody else sees, and
organizations some of them share. The decisions behind it are
[ADR 0026](../adr/0026-local-accounts-and-private-spaces.md) and
[ADR 0030](../adr/0030-people-are-known-through-shared-spaces.md).

## Words

A **shared space** is what people see as an **organization**: a household, a company, a club. Their own
space is **Personal**. The API, the database and these pages' technical parts say `space`.

The installation itself has no visible name. It has one `organizations` row, which holds the accounts,
and no screen shows its name or calls it an organization.

## What is private, and from whom

Everybody has a **personal space**. It has one member and always will. Notes, claims and the names
in them stay there: no other account finds them by searching, in the graph, in the activity log, or
by asking for one by its id. That includes the administrator.

A **shared space** (`project` or `home`) belongs to the people in it. Whoever creates one owns it and
adds the others. Everybody in it sees everything in it, including what was there before they
arrived. The same company noted in your personal space and in a shared one is two separate things,
and nothing in the shared space says that you have the other.

## Who sees whom

You see the people you share an organization with, and nobody else. Two organizations with no member
in common are unknown to each other, even when one person, a member of neither or both, set up the
accounts. Which role somebody has on the installation makes no difference.

To add somebody you do not share one with yet, ask them for their **username** and type it exactly
(capitals and spaces around it do not matter). A name that is wrong, disabled or unknown gets the same
answer. Ten tries by username in 15 minutes is the limit. Somebody you already share one with can be
picked from the list.

Administrators are the exception: the account list under administration has everybody.

An [agent](agents.md) of yours reaches only the spaces you give it. In a shared one the others see what it
wrote and that it acts for you. When you leave, it is out too.

| In a space    | Reads | Writes | Decides who is in it |
| ------------- | :---: | :----: | :------------------: |
| `owner`       |  yes  |  yes   |         yes          |
| `editor`      |  yes  |  yes   |          no          |
| `contributor` |  yes  |  yes   |          no          |
| `reader`      |  yes  |   no   |          no          |

**This separates accounts. It is not encryption against whoever runs the server.** Know this before
you rely on it, and tell the people you make accounts for:

- Whoever controls the machine, its disk, the database or a backup can read everything.
- An administrator can issue a setup code for somebody and sign in as them. It cannot be done
  quietly: that person's password stops working, their devices are unpaired, their agents are revoked,
  and the act is in the
  activity log they can read. But it is not prevented.
- Passwords and tokens cross your network. Over plain `http://` anybody on it can read them, so put
  HTTPS in front of the server, or reach it over a VPN.

An administrator who wants a memory of their own is better off with a second, ordinary account for
it, and with using the administrator one only to administer.

## Deleting a note

Whoever captured a note can delete it for good while they can still write in that space, and so can
an owner of the space. Running the installation gives no such say. It is gone for everybody in the
space; backups keep it until they expire.

## Setting it up

The server runs without the development issuer:

```bash
# .env
ROBBIE_NODE_ENV=production        # for Docker Compose; NODE_ENV when run directly
ROBBIE_DEV_ISSUER_SECRET=         # empty: production refuses to start with one
ROBBIE_DEVICE_TOKEN_SECRET=...    # at least 16 random characters: openssl rand -base64 32
```

Attempts to sign in are limited by the address they come from. Docker Compose already tells the
server to believe its own web proxy about that. If you put another reverse proxy in front, for HTTPS,
name it too, or everybody behind it shares one budget:

```bash
ROBBIE_TRUSTED_PROXIES=172.30.250.6,<your proxy, as the server sees it>
```

List addresses or narrow ranges, and only of proxies: whoever is on that list decides which address
they are counted as. Your proxy has to append to `X-Forwarded-For` or replace it, not pass on what it
was sent. If `172.30.250.0/29` is taken on your network, change `ROBBIE_EDGE_SUBNET` and
`ROBBIE_WEB_PROXY_ADDRESS` together.

The role that runs migrations has to be a superuser or have `BYPASSRLS`. The one Docker Compose
creates is. With another one the migration stops and says so.

`ROBBIE_DEVICE_TOKEN_SECRET` signs the tokens of paired phones and of the compute worker. Without it
neither can connect. Do not run `pnpm db:seed` on this installation: it creates demonstration
accounts and a worker whose secret is public.

```bash
pnpm db:migrate
pnpm admin:init --organization "Meridian" --name "Ines" --username ines
```

It prints a **setup code** and the credentials of the compute worker, once. Put the second in the
worker's environment. Use the first to choose your password.

From then on people are created from the administrator's account. Each gets a setup code that works
once, within a day, and chooses their own password with it. The administrator never learns it.

### An installation that already has data

Migration 0032 gives an explicit owner to every shared space that had none, or whose owners are all
gone, and otherwise takes away the
access organization owners and admins had to every space. If you were using a space only because you
administered its organization, and it has another owner, ask them to add you.

A **personal** space whose person is gone, or that never said whose it was, is left alone: its content
is kept and nobody can open it, administrators included. As the migrator, this lists them:

```sql
SELECT s.id, s.name, s.created_at FROM spaces s
 WHERE s.kind = 'personal' AND s.deleted_at IS NULL AND NOT app_space_has_owner(s.id, NULL);
```

If you know whose one is, name them. It has to be one transaction, and they have to belong to the
organization:

```sql
BEGIN;
DELETE FROM space_memberships WHERE space_id = '<space id>';
INSERT INTO space_memberships (space_id, user_id, role) VALUES ('<space id>', '<their id>', 'owner');
COMMIT;
```

This also ends what the [agents](agents.md) of whoever was in the space could reach in it, even when the
same person goes back in. They can give it to them again.

An administrator from before has no username. List them, and give yours one:

```bash
pnpm admin:recover
pnpm admin:recover --user-id <id> --username ines
```

The account, its spaces and everything in them stay as they are. The existing compute worker is not
marked as such by the migration, because it cannot know which one it is. Until you mark it, new
spaces are not processed: no search index from it, no transcripts.

```sql
UPDATE service_principals SET is_compute_worker = true WHERE client_id = '<client id of the worker>';
```

A worker is also only handed work from spaces it holds a write grant on. If it was serving a space
without one, grant it.

Rolling 0032 back is refused while the same recording is stored in two spaces: the older schema can
hold only one of them, and the other would become unreadable. Take a backup before migrating.

Rolling 0035 back is refused while an agent is live, and once an agent has written a note or reported an
outcome: the older schema could only record those as somebody else's.

## When something goes wrong

- **Somebody forgot their password.** Issue them a new setup code. The old password works until they
  use it. Using it signs them out everywhere, unpairs their devices and revokes their
  [agents](agents.md).
- **A phone is lost.** Its owner revokes it under their devices. Changing the password does not
  unpair devices; a setup code does.
- **Somebody should no longer have access.** Disable them. Every browser, phone, agent and open stream of
  theirs stops at the next request. Their data stays, and nobody else gains access to it. If they
  were the only owner of a shared space, the others keep working in it, but nobody can change its
  members until they are enabled again.
- **Somebody else keeps guessing at your password.** Ten wrong ones from their address and that
  address is refused for 15 minutes. Yours is not. If the guesses come from very many addresses your
  own sign-in takes a few seconds longer.
- **You are locked out as the administrator.** `pnpm admin:recover --username <you>` on the server.
