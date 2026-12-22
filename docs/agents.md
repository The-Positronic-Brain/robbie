# Agents

An agent (Claude Code, Codex, or anything that speaks MCP) gets an identity of its own, which acts for
you in the spaces you pick. The decision behind it is
[ADR 0029](../adr/0029-an-agent-has-its-own-identity.md).

**Never give an agent your own session or a device credential.** With one it is you: it reads all your
spaces, and what it writes counts as said and decided by you. The MCP server refuses to start with
either.

## Create one

There is no screen for it yet. Sign in as yourself, not from a paired device, and ask the server:

```bash
API=http://localhost:8080
# With a local account. In development: TOKEN=$(pnpm -s dev:token alice)
read -rp 'Username: ' NAME; read -rsp 'Password: ' PASSWORD; echo
TOKEN=$(NAME=$NAME PASSWORD=$PASSWORD jq -n '{username: env.NAME, password: env.PASSWORD}' |
  curl -s $API/v1/auth/login -H 'content-type: application/json' -d @- | jq -r .access_token)
unset PASSWORD
ORG=...     # your organization: `organization_id` in the answer to the sign-in
SPACE=...   # GET /v1/me lists your spaces

curl -s $API/v1/agents -H "authorization: Bearer $TOKEN" -H "x-robbie-organization: $ORG" \
  -H 'content-type: application/json' \
  -d "{\"name\": \"Planner\", \"spaces\": [{\"space_id\": \"$SPACE\", \"permission\": \"write\"}]}"
```

The answer has the `token` (`rba_…`), **once**. Add `"expires_at": "2027-01-31T00:00:00Z"` to give it an
end. Put it in the configuration of the MCP server as `ROBBIE_MCP_TOKEN`; its
[README](../packages/mcp-server/README.md) has the other variables.

## What it can do

|                                                       | `read` | `write` |
| ----------------------------------------------------- | :----: | :-----: |
| Search, compile context, see a claim or a timeline    |  yes   |   yes   |
| Capture a note, propose a claim                       |   no   |   yes   |
| Record a decision or an outcome, as a proposal        |   no   |   yes   |
| Accept, link notes, create missions, or anything else |   no   |   no    |

It never has more than you have in that space at that moment. If your role drops to `reader`, it only
reads; if you leave the space, it is out, and stays out if you come back.

Other people in a shared space see what it wrote, its name, and that it acts for you. They do not see its
other spaces. Nobody else, administrators included, can list your agents.

## Change or stop one

| Request                                      | Does                                                     |
| -------------------------------------------- | -------------------------------------------------------- |
| `GET /v1/agents`                             | Your agents, and what each reaches now                   |
| `PATCH /v1/agents/{id}` `{name?, spaces?}`   | Renames it, or replaces the whole list of spaces         |
| `POST /v1/agents/{id}/token` `{expires_at?}` | A new token; the old one stops working                   |
| `DELETE /v1/agents/{id}`                     | Revokes it for good; what it wrote stays, under its name |

All take effect at the agent's next request. A setup code (a forgotten password) revokes all your agents;
changing your password does not.
