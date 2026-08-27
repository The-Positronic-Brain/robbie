# Deployment profiles

Spec §21. Only the personal profile is implemented; the others are named so it is clear what
is missing rather than left to inference.

| Profile                  | Spec  | Status                                               |
| ------------------------ | ----- | ---------------------------------------------------- |
| Personal PC              | §21.1 | **Implemented** — `docker-compose.yml`               |
| Home server + RTX worker | §21.2 | Not yet. Needs the compute-worker protocol (Fase 3). |
| VPS multi-user           | §21.3 | Not yet. Needs OIDC, S3, TLS termination and quotas. |

## Personal profile

```bash
cp ../../.env.example ../../.env      # then edit the passwords
docker compose up -d
pnpm db:migrate && pnpm db:seed
```

PostgreSQL binds to `127.0.0.1:5433` only. Spec §19.4: the database and object store are
never published to the internet. Remote access to a personal installation goes over a private
VPN or an HTTPS reverse proxy in front of `brain-api`, never by exposing port 5433.

## Roles

`init-roles.sh` runs once on first boot and gives `robbie_app` and `robbie_worker` a login and
a password. Migration 0001 creates them as NOLOGIN roles because the schema should not decide
how a given installation authenticates.

Changing a password later is an `ALTER ROLE`, not a re-init — the script only runs when the
data volume is empty.
