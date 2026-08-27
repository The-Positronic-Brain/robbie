-- 0001 — extensions and the two-role split.
--
-- Spec §8.2 requires the runtime role to be a non-owner without SUPERUSER, without BYPASSRLS,
-- unable to disable RLS and unable to run migrations. That is not a hardening nicety: a table
-- owner bypasses its own RLS policies unless FORCE ROW LEVEL SECURITY is set, so running the
-- application as the owner would quietly void the entire isolation model.
--
--   robbie_migrator — owns the schema, runs DDL, used only by the migration runner
--   robbie_app      — the runtime pool (brain-api), subject to every policy, no DDL
--   robbie_worker   — brain-worker only; identical to robbie_app except that one policy on
--                     outbox_jobs lets it *lease* across tenants. It performs the work itself
--                     inside a tenant-scoped transaction like everyone else.
--
-- robbie_worker exists as a separate role rather than a flag on robbie_app so that the
-- cross-tenant capability is enforced by PostgreSQL and visible in \du, instead of resting on
-- brain-api choosing not to set a session variable.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS vector;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'robbie_app') THEN
    -- NOINHERIT so the runtime role cannot pick up privileges from any group it is added to.
    CREATE ROLE robbie_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'robbie_worker') THEN
    CREATE ROLE robbie_worker NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
  END IF;
END
$$;

-- The application role may use the schema but may not create objects in it.
GRANT USAGE ON SCHEMA public TO robbie_app, robbie_worker;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM robbie_app, robbie_worker;

-- Future tables created by the migrator are readable/writable by the app role by default.
-- Policies, not grants, decide which *rows* it may touch.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO robbie_app, robbie_worker;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO robbie_app, robbie_worker;

-- `schema_migrations` is deliberately NOT created here. It belongs to the migration runner,
-- which creates it before applying anything: a migration that owned the bookkeeping table
-- would have to drop it on the way down, destroying the record of what is still applied
-- while the rollback is still in progress.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC;
