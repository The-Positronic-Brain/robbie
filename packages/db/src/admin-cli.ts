/**
 * The first administrator, and getting one back in (ADR 0026). Connects as the migrator.
 *
 *   pnpm admin:init --organization <name> --name <display name> --username <username>
 *   pnpm admin:recover                                   lists the administrators
 *   pnpm admin:recover --username <username>             issues a setup code
 *   pnpm admin:recover --user-id <id> --username <new>   gives a local account to one without
 *
 * Codes and secrets go to standard output once and are stored only as digests. Mind the
 * terminal's scrollback, and do not redirect this into a file that is kept.
 */
import { parseArgs } from 'node:util';
import {
  AdminError,
  initializeInstallation,
  listAdministrators,
  recoverAdministrator,
} from './admin.js';
import { migratorConfig } from './config.js';
import { createPool } from './pool.js';

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    organization: { type: 'string' },
    name: { type: 'string' },
    username: { type: 'string' },
    'user-id': { type: 'string' },
  },
});

async function main(): Promise<void> {
  const pool = createPool(migratorConfig());
  try {
    switch (positionals[0]) {
      case 'init': {
        const { organization, name, username } = values;
        if (!organization || !name || !username) {
          throw new AdminError(
            'Usage: pnpm admin:init --organization <name> --name <display name> --username <username>',
          );
        }
        const made = await initializeInstallation(pool, {
          organization,
          displayName: name,
          username,
        });
        console.log(
          [
            `Organization ${made.organizationId}`,
            '',
            `Administrator:  ${made.username}`,
            `Setup code:     ${made.setupCode}`,
            `Valid until:    ${made.setupCodeExpiresAt.toISOString()}`,
            '',
            'Compute worker, for its environment:',
            `ROBBIE_WORKER_CLIENT_ID=${made.workerClientId}`,
            `ROBBIE_WORKER_CLIENT_SECRET=${made.workerClientSecret}`,
            '',
            'None of this is shown again.',
          ].join('\n'),
        );
        break;
      }
      case 'recover': {
        const { username, 'user-id': userId } = values;
        if (!username && !userId) {
          for (const person of await listAdministrators(pool)) {
            console.log(
              `${person.userId}  ${person.username ?? '(no username)'}  ${person.displayName}  ` +
                `${person.role} of ${person.organization}${person.disabled ? '  disabled' : ''}`,
            );
          }
          break;
        }
        const code = await recoverAdministrator(
          pool,
          userId
            ? { userId, ...(username ? { newUsername: username } : {}) }
            : { username: username! },
        );
        console.log(
          [
            `Administrator:  ${code.username}`,
            `Setup code:     ${code.setupCode}`,
            `Valid until:    ${code.expiresAt.toISOString()}`,
            '',
            'Using it ends their open sessions and unpairs their devices. It is not shown again.',
          ].join('\n'),
        );
        break;
      }
      default:
        throw new AdminError('Expected: init | recover');
    }
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof AdminError ? error.message : error);
  process.exit(1);
});
