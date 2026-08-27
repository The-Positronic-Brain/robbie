#!/bin/bash
# Sets login passwords for the runtime roles (spec §8.2).
#
# Migration 0001 creates robbie_app and robbie_worker as NOLOGIN roles, because the schema
# should not decide how a deployment authenticates. This script — run once by the PostgreSQL
# entrypoint on first boot — grants them LOGIN and a password for this installation.
#
# The roles are created here too, so the database is connectable before migrations run.
set -euo pipefail

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-SQL
  DO \$\$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'robbie_app') THEN
      CREATE ROLE robbie_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'robbie_worker') THEN
      CREATE ROLE robbie_worker NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT;
    END IF;
  END
  \$\$;

  ALTER ROLE robbie_app    LOGIN PASSWORD '${ROBBIE_APP_PASSWORD:-change-me-app}';
  ALTER ROLE robbie_worker LOGIN PASSWORD '${ROBBIE_WORKER_PASSWORD:-change-me-worker}';

  GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO robbie_app, robbie_worker;
SQL
