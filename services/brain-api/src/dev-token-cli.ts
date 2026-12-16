/**
 * Mints a development bearer token. `pnpm dev:token <subject> [deviceId]`
 *
 * Development only, and structurally so: it signs with ROBBIE_DEV_ISSUER_SECRET, which
 * `loadConfig` refuses to accept under NODE_ENV=production. There is no HTTP route that
 * issues tokens — a real deployment gets them from its OIDC provider via Authorization Code
 * + PKCE (spec §7.5).
 */
import { DEV_ISSUER, SEED } from '@robbie-brain/db';
import { DevIssuerProvider } from './modules/identity/infrastructure/dev-issuer.js';
import { loadConfig } from './platform/config.js';

const subject = process.argv[2] ?? 'alice';
const config = loadConfig();

if (!config.devIssuerSecret) {
  console.error('ROBBIE_DEV_ISSUER_SECRET is not set; nothing to sign with.');
  process.exit(1);
}
if (config.oidcIssuer !== DEV_ISSUER) {
  console.error(
    `ROBBIE_OIDC_ISSUER is ${config.oidcIssuer} but the seeded identities were created for ` +
      `${DEV_ISSUER}. A token signed here would verify and then fail to resolve to a user.`,
  );
  process.exit(1);
}

const known = subject === 'alice' ? SEED.alice : subject === 'bob' ? SEED.bob : null;
const deviceId = process.argv[3] ?? known?.deviceId;

const provider = new DevIssuerProvider({
  issuer: config.oidcIssuer,
  audience: config.oidcAudience,
  secret: config.devIssuerSecret,
});

const token = await provider.issue({
  subject,
  ...(known ? { email: known.email } : {}),
  ...(deviceId ? { deviceId } : {}),
});

if (process.stdout.isTTY) {
  console.warn(`# subject=${subject}`);
  if (known) console.warn(`# organization=${known.organizationId}\n# space=${known.spaceId}`);
}
process.stdout.write(`${token}\n`);
