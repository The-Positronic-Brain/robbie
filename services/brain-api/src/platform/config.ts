/**
 * brain-api configuration. Everything is ROBBIE_* (spec §22.4 — branding stays in env vars,
 * container names and the CLI, and never reaches the domain model).
 */

export interface ApiConfig {
  host: string;
  port: number;
  /** Spec §7.5 — the OIDC issuer this server trusts. */
  oidcIssuer: string;
  oidcAudience: string;
  /** Dev-issuer signing secret. Absent in any deployment using a real OIDC provider. */
  devIssuerSecret: string | null;
  objectStoreRoot: string;
  logLevel: string;
}

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

export function loadConfig(): ApiConfig {
  const devSecret = process.env.ROBBIE_DEV_ISSUER_SECRET ?? null;

  // Spec §30 decision 3 is "port-first with a dev issuer"; that is a development posture, not
  // a deployment one. Refusing to start rather than warning is the difference between a
  // decision that gets revisited and one that quietly ships.
  if (process.env.NODE_ENV === 'production' && devSecret) {
    throw new Error(
      'ROBBIE_DEV_ISSUER_SECRET is set with NODE_ENV=production. The dev issuer is for local ' +
        'development only — configure a real OIDC provider (spec §7.5) before deploying.',
    );
  }

  return {
    host: env('ROBBIE_API_HOST', '0.0.0.0'),
    port: Number.parseInt(env('ROBBIE_API_PORT', '8080'), 10),
    oidcIssuer: env('ROBBIE_OIDC_ISSUER', 'https://dev-issuer.robbie.localhost'),
    oidcAudience: env('ROBBIE_OIDC_AUDIENCE', 'robbie-brain-api'),
    devIssuerSecret: devSecret,
    objectStoreRoot: env('ROBBIE_OBJECT_STORE_ROOT', './var/objects'),
    logLevel: env('ROBBIE_LOG_LEVEL', 'info'),
  };
}
