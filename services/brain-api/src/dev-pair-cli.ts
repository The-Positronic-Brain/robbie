/**
 * Mints a pairing code for a new device. `pnpm dev:pair [subject]`
 *
 * Goes through the HTTP route rather than writing the row directly, deliberately: this is the
 * exact call a settings screen makes, so the CLI cannot drift into being a second, easier path
 * that works when the real one does not.
 *
 * Development only, in the same structural sense as `dev:token` — it signs its own bearer
 * token with ROBBIE_DEV_ISSUER_SECRET, which `loadConfig` refuses under NODE_ENV=production.
 */
import { DEV_ISSUER, SEED } from '@robbie-brain/db';
import { DevIssuerProvider } from './modules/identity/infrastructure/dev-issuer.js';
import { loadConfig } from './platform/config.js';

const subject = process.argv[2] ?? 'alice';
const label = process.argv[3] ?? 'Phone';
const apiUrl = process.env.ROBBIE_API_URL ?? 'http://localhost:8080';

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
if (!known) {
  console.error(`Unknown seeded subject '${subject}'. Use 'alice' or 'bob'.`);
  process.exit(1);
}

const provider = new DevIssuerProvider({
  issuer: config.oidcIssuer,
  audience: config.oidcAudience,
  secret: config.devIssuerSecret,
});

const token = await provider.issue({ subject, email: known.email });

const response = await fetch(`${apiUrl}/v1/devices/enrollments`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    authorization: `Bearer ${token}`,
    'x-robbie-organization': known.organizationId,
  },
  body: JSON.stringify({ label }),
});

if (!response.ok) {
  console.error(`${apiUrl} answered ${response.status}:`);
  console.error(await response.text());
  process.exit(1);
}

const enrollment = (await response.json()) as {
  code: string;
  expires_at: string;
  organization_id: string;
};

console.warn(`# server        ${apiUrl}`);
console.warn(`# organization  ${enrollment.organization_id}`);
console.warn(`# expires       ${enrollment.expires_at}`);
console.warn('# Type this into the app’s pairing screen. It works once.');
process.stdout.write(`${enrollment.code}\n`);
