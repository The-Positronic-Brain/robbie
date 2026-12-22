import { isIP } from 'node:net';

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
  /**
   * Dev-issuer signing secret. Absent in any real deployment, where people sign in with local
   * accounts (ADR 0026) or through an OIDC provider.
   */
  devIssuerSecret: string | null;
  /**
   * Signs device-key sessions (spec §7.5). Null disables device credentials entirely — the
   * routes are not registered and a device token cannot verify.
   *
   * Separate from the OIDC provider on purpose: a device key answers "which registered device
   * is this, acting for that person", which no identity provider knows about, and which must
   * keep working when the dev issuer is replaced by a real one.
   */
  deviceTokenSecret: string | null;
  /** Lifetime of a device access token. Short: a device mints another whenever it likes. */
  deviceTokenTtlSeconds: number;
  objectStoreRoot: string;
  /**
   * Reverse proxies in front of this server, as addresses or CIDR ranges. Only a connection from
   * one of these may say, with X-Forwarded-For, which address it is forwarding for. Absent or
   * empty means none.
   */
  trustedProxies?: string[];
  logLevel: string;
  /**
   * How search queries are embedded (ADR 0013). Absent means the in-process hashing provider.
   * `endpoint` calls an OpenAI-compatible embeddings server serving the same model the compute
   * worker uses for documents.
   */
  embedding?: {
    provider: string;
    endpoint?: string;
    model?: string;
    modelId?: string;
    timeoutMs?: number;
    queryPrefix?: string;
  };
  /**
   * The cross-encoder that reorders the head of hybrid search (ADR 0013, addendum). Absent
   * means the stage does not run. `endpoint` is a `/v1/rerank` server (llama.cpp, vLLM, Jina).
   */
  rerank?: {
    endpoint?: string;
    model?: string;
    timeoutMs?: number;
    /** Blend weight against the incoming order; see `blendWithCrossEncoder`. */
    weight?: number;
    /** How many of the top segments the cross-encoder reads. */
    depth?: number;
  };
}

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

/**
 * Addresses and ranges only. "Trust everything", a hop count, and a range wide enough to be the
 * same thing all let any client choose the address it is limited by, so they are refused at
 * startup and not quietly accepted.
 */
export function parseTrustedProxies(value: string | undefined): string[] {
  const entries = (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  for (const entry of entries) {
    const [address = '', prefix, ...rest] = entry.split('/');
    const family = isIP(address);
    const widest = family === 6 ? 128 : 32;
    const valid =
      family !== 0 &&
      rest.length === 0 &&
      (prefix === undefined ||
        (/^\d{1,3}$/.test(prefix) && Number(prefix) >= 8 && Number(prefix) <= widest));
    if (!valid) {
      throw new Error(
        `ROBBIE_TRUSTED_PROXIES: "${entry}" is not an IP address or a CIDR range of /8 or narrower.`,
      );
    }
  }
  return entries;
}

export function loadConfig(): ApiConfig {
  // `||`: Docker Compose passes a variable that is not set as an empty string.
  const devSecret = process.env.ROBBIE_DEV_ISSUER_SECRET || null;

  // Spec §30 decision 3 is "port-first with a dev issuer"; that is a development posture, not
  // a deployment one. Refusing to start rather than warning is the difference between a
  // decision that gets revisited and one that quietly ships.
  if (process.env.NODE_ENV === 'production' && devSecret) {
    throw new Error(
      'ROBBIE_DEV_ISSUER_SECRET is set with NODE_ENV=production. The dev issuer is for local ' +
        'development only — use local accounts (`pnpm admin:init`, ADR 0026) or a real OIDC ' +
        'provider (spec §7.5).',
    );
  }

  /*
   * Falls back to the dev-issuer secret so the local profile works from one setting, and is
   * still a different signing key: `DeviceSessions` derives its own via HKDF, so a token minted
   * for one purpose cannot be presented for the other even where the input material is shared.
   */
  // `|| devSecret`, not `??`: Docker Compose passes an unset variable through as the empty
  // string, and `??` would keep it — leaving device auth quietly disabled with a variable that
  // looks set.
  const deviceSecret = process.env.ROBBIE_DEVICE_TOKEN_SECRET?.trim() || devSecret;

  return {
    host: env('ROBBIE_API_HOST', '0.0.0.0'),
    port: Number.parseInt(env('ROBBIE_API_PORT', '8080'), 10),
    oidcIssuer: env('ROBBIE_OIDC_ISSUER', 'https://dev-issuer.robbie.localhost'),
    oidcAudience: env('ROBBIE_OIDC_AUDIENCE', 'robbie-brain-api'),
    devIssuerSecret: devSecret,
    deviceTokenSecret: deviceSecret,
    deviceTokenTtlSeconds: Number.parseInt(env('ROBBIE_DEVICE_TOKEN_TTL_SECONDS', '3600'), 10),
    trustedProxies: parseTrustedProxies(process.env.ROBBIE_TRUSTED_PROXIES),
    objectStoreRoot: env('ROBBIE_OBJECT_STORE_ROOT', './var/objects'),
    logLevel: env('ROBBIE_LOG_LEVEL', 'info'),
    embedding: {
      // The compute worker also reads ROBBIE_EMBEDDING_PROVIDER and calls the in-process model
      // `sentence-transformers`; for brain-api that same intent is served by an endpoint.
      provider: (process.env.ROBBIE_QUERY_EMBEDDING_PROVIDER || 'hashing').toLowerCase(),
      ...(process.env.ROBBIE_EMBEDDING_ENDPOINT
        ? { endpoint: process.env.ROBBIE_EMBEDDING_ENDPOINT }
        : {}),
      ...(process.env.ROBBIE_EMBEDDING_MODEL ? { model: process.env.ROBBIE_EMBEDDING_MODEL } : {}),
      ...(process.env.ROBBIE_EMBEDDING_MODEL_ID
        ? { modelId: process.env.ROBBIE_EMBEDDING_MODEL_ID }
        : {}),
      ...(process.env.ROBBIE_QUERY_PREFIX ? { queryPrefix: process.env.ROBBIE_QUERY_PREFIX } : {}),
      ...(process.env.ROBBIE_EMBEDDING_TIMEOUT_MS
        ? { timeoutMs: Number.parseInt(process.env.ROBBIE_EMBEDDING_TIMEOUT_MS, 10) }
        : {}),
    },
    rerank: {
      ...(process.env.ROBBIE_RERANK_ENDPOINT
        ? { endpoint: process.env.ROBBIE_RERANK_ENDPOINT }
        : {}),
      ...(process.env.ROBBIE_RERANK_MODEL ? { model: process.env.ROBBIE_RERANK_MODEL } : {}),
      ...(process.env.ROBBIE_RERANK_TIMEOUT_MS
        ? { timeoutMs: Number.parseInt(process.env.ROBBIE_RERANK_TIMEOUT_MS, 10) }
        : {}),
      // Not ROBBIE_RERANK_WEIGHT: that is the query-coverage reranker's weight (ADR 0013).
      ...(process.env.ROBBIE_RERANK_BLEND
        ? { weight: Number(process.env.ROBBIE_RERANK_BLEND) }
        : {}),
      ...(process.env.ROBBIE_RERANK_DEPTH
        ? { depth: Number.parseInt(process.env.ROBBIE_RERANK_DEPTH, 10) }
        : {}),
    },
  };
}
