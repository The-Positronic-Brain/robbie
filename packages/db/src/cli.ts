/**
 * Migration CLI. Connects as the migrator role (spec §8.2) — the only identity permitted to
 * run DDL. `pnpm db:migrate`, `db:migrate:down`, `db:status`, `db:seed`.
 */
import { migratorConfig } from './config.js';
import { createPool } from './pool.js';
import { migrateDown, migrateUp, migrationStatus } from './migrate.js';
import { seed } from './seed.js';

const command = process.argv[2] ?? 'status';

async function main(): Promise<void> {
  const pool = createPool(migratorConfig());
  try {
    switch (command) {
      case 'up': {
        const ran = await migrateUp(pool);
        console.log(ran.length ? `Applied:\n  ${ran.join('\n  ')}` : 'Already up to date.');
        break;
      }
      case 'down': {
        const steps = Number.parseInt(process.argv[3] ?? '1', 10);
        const reverted = await migrateDown(pool, steps);
        console.log(
          reverted.length ? `Reverted:\n  ${reverted.join('\n  ')}` : 'Nothing to revert.',
        );
        break;
      }
      case 'status': {
        const rows = await migrationStatus(pool);
        for (const row of rows) {
          console.log(`${row.applied ? '[applied]' : '[pending]'} ${row.name}`);
        }
        break;
      }
      case 'seed': {
        await seed(pool);
        console.log('Seeded two isolated organizations (acme / globex).');
        break;
      }
      default:
        console.error(`Unknown command: ${command}\nExpected: up | down [steps] | status | seed`);
        process.exitCode = 1;
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
