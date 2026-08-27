-- Extensions, roles and schema_migrations are intentionally left in place.
--
-- Extensions may be shared with other databases in the cluster; dropping a role that still
-- owns grants elsewhere fails; and schema_migrations belongs to the migration runner, which
-- needs it to record that this very rollback happened.
--
-- Rolling 0001 back therefore only releases the privileges it granted.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM robbie_app, robbie_worker;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE USAGE, SELECT ON SEQUENCES FROM robbie_app, robbie_worker;
