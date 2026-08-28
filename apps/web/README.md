# Robbie Web

The browser workspace (spec §2.4, Epic K01–K03). React + TypeScript, built with Vite.

## Running it

```bash
# Against the compose stack
docker compose -f ../../infra/compose/docker-compose.yml up -d
open http://localhost:8081

# Or with hot reload, proxying /v1 to the Brain Server
pnpm dev
```

Sign in with a token from `pnpm dev:token alice` and an organization id. There is no login
provider yet — §7.5 specifies OIDC Authorization Code + PKCE — and the sign-in screen says so
rather than looking finished.

## The standing rail

The one thing to understand before reading the code. A claim in this system has two
independent axes: whether it is **believed**, and whether it has been **examined** since the
premises beneath it last moved (ADR 0012). A claim can be believed and unexamined at once, so
a binary badge would misrepresent the model.

Standing is therefore carried by a rail down the left edge of every statement, defined once in
`styles.css` and derived once in `lib/standing.ts`:

| Standing       | Rail               | Means                                               |
| -------------- | ------------------ | --------------------------------------------------- |
| Held           | solid cyan         | Accepted, nothing outstanding                       |
| Held, in doubt | cyan + gold dashes | Still the best answer; a premise beneath it changed |
| Proposed       | hollow outline     | Suggested, nothing relies on it                     |
| Contradicted   | split rail         | Conflicts with another held claim                   |
| Withdrawn      | muted, struck      | Kept for the record, not used                       |

Nothing else in the app decides standing independently. If you are adding a surface that shows
claims, use `<Claim>` and it will be consistent for free.

## Tests

```bash
pnpm exec playwright install chromium
ROBBIE_TOKEN=$(cd ../.. && pnpm -s dev:token alice) \
ROBBIE_ORGANIZATION_ID=<org-uuid> \
pnpm test:e2e
```

They run against a real Brain Server rather than mocks — the failures worth catching here are
contract mismatches, which a mock cannot produce — and skip themselves when no token is set.

## Not built yet

Organization and team administration (§2.4). It needs invitation and role-change flows that do
not exist in the API, and a settings screen that could not change anything would be worse than
its absence.
