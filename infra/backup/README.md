# Backup

**Not implemented.** Required before any installation holds data that matters (spec §19.4).

Centralization concentrates blast radius, so §19.4 sets the minimum: 3-2-1 backups, periodic
restore tests, PostgreSQL snapshots, object store versioning, offline recovery keys, portable
export, and separate administrative access.

Two properties beyond "copy the database":

- **Restore must be tested**, not assumed. §26 makes "backup restored on a clean installation"
  an MVP completion criterion.
- **Deletion must survive restore.** §19.5 keeps a deletion manifest that is reapplied after
  any restore until the last backup containing the bytes expires. Until then the state is
  `deletion_pending_backup_expiry`, and the system does not claim the data is gone.
