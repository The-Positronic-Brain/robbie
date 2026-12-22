/**
 * @robbie-brain/db — connection management, tenant context and migrations.
 *
 * Every consumer reaches tenant data through `withTenantTransaction`. That is the whole point
 * of this package: one entry point that cannot be used without declaring who is asking and
 * which spaces they asked for.
 */
export { appConfig, workerConfig, migratorConfig, type DbConfig } from './config.js';
export { createPool, type Pool } from './pool.js';
export {
  withTenantTransaction,
  withSystemTransaction,
  type TenantContext,
  type TenantClient,
} from './tenant-context.js';
export { migrateUp, migrateDown, migrationStatus, discoverMigrations } from './migrate.js';
export { seed, SEED, DEV_ISSUER, DEV_CLIENT_SECRET } from './seed.js';
export {
  AdminError,
  initializeInstallation,
  listAdministrators,
  recoverAdministrator,
  type Administrator,
  type Initialized,
} from './admin.js';
export {
  TITLE_SOURCE_CHARS,
  applyDerivedTitle,
  refreshDerivedTitle,
  enqueueTitleJob,
  modelTitleIsStale,
  setAutoTitle,
  titleSourceText,
  type AutoTitleSource,
} from './auto-title.js';
export { objectFilePath, OBJECT_LOCK_KEY_SQL } from './object-path.js';
