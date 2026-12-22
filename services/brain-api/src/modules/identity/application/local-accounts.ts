import type { Pool } from 'pg';
import { withSystemTransaction, withTenantTransaction } from '@robbie-brain/db';
import {
  generateSessionToken,
  hashPassword,
  hashSessionToken,
  hashSetupCode,
  verifyPassword,
} from '@robbie-brain/domain';
import type { LocalSession } from '@robbie-brain/contracts';
import { busy } from '../../../platform/problem.js';

/**
 * Signing in with a username and a password (ADR 0026).
 *
 * The database decides everything that matters here (migration 0032): which account a name is,
 * whether a code is still good, whether a session is still live. This module does the one thing
 * it cannot, which is the hashing, and takes care that a refusal costs the same as a success.
 */

/** A month at most, and a week without use. */
const SESSION_SECONDS = 30 * 86_400;
const IDLE_SECONDS = 7 * 86_400;

/**
 * Each hash holds 32 MB and a thread of the pool file reads also use. Two at a time bounds what
 * a flood of logins can take from everybody else; the rest wait their turn. Up to a point: a line
 * without an end is memory anybody can fill, and nobody is still there when their turn comes.
 */
const MAX_HASHING = 2;
const MAX_WAITING = 16;
const BUSY_RETRY_SECONDS = 5;
let hashing = 0;
const waiting: (() => void)[] = [];

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (hashing < MAX_HASHING) hashing += 1;
  else if (waiting.length < MAX_WAITING)
    await new Promise<void>((resolve) => waiting.push(resolve));
  else
    throw busy('Too many people are signing in right now. Try again shortly.', BUSY_RETRY_SECONDS);
  try {
    return await work();
  } finally {
    // Handed over rather than released, so a newcomer cannot slip in between.
    const next = waiting.shift();
    if (next) next();
    else hashing -= 1;
  }
}

/** The two expensive calls, named so a test can count them. */
export interface PasswordHasher {
  hash: (password: string) => Promise<string>;
  verify: (password: string, stored: string) => Promise<boolean>;
}

export class LocalAccounts {
  readonly #pool: Pool;
  readonly #hasher: PasswordHasher;
  /** What a name with no account behind it is checked against, so it costs what a real one does. */
  #decoy: Promise<string> | undefined;

  constructor(pool: Pool, hasher: PasswordHasher = { hash: hashPassword, verify: verifyPassword }) {
    this.#pool = pool;
    this.#hasher = hasher;
  }

  /** Null for a wrong password, an unknown name and a disabled account alike. */
  async login(username: string, password: string): Promise<LocalSession | null> {
    const fallback = await (this.#decoy ??= this.#hasher.hash(generateSessionToken()));
    const account = await withSystemTransaction(this.#pool, async (client) => {
      const { rows } = await client.query<{ user_id: string; password_hash: string }>(
        'SELECT user_id, password_hash FROM local_login_lookup($1)',
        [username],
      );
      return rows[0] ?? null;
    });
    // No connection is held while this runs.
    const ok = await inTurn(() =>
      this.#hasher.verify(password, account?.password_hash ?? fallback),
    );
    if (!account || !ok) return null;

    const token = generateSessionToken();
    const opened = await withSystemTransaction(this.#pool, async (client) => {
      const { rows } = await client.query<{ expires_at: Date }>(
        'SELECT expires_at FROM open_local_session($1, $2, $3, $4, $5)',
        [
          account.user_id,
          account.password_hash,
          hashSessionToken(token),
          SESSION_SECONDS,
          IDLE_SECONDS,
        ],
      );
      return rows[0] ?? null;
    });
    return opened ? this.#describe(account.user_id, token, opened.expires_at) : null;
  }

  /** Sets a password with a setup code. Null when the code is wrong, spent, or expired. */
  async setup(code: string, password: string): Promise<LocalSession | null> {
    // Before the code is looked at, so an invalid one takes as long as a valid one.
    const passwordHash = await inTurn(() => this.#hasher.hash(password));
    const token = generateSessionToken();
    const redeemed = await withSystemTransaction(this.#pool, async (client) => {
      const { rows } = await client.query<{ user_id: string; expires_at: Date }>(
        'SELECT user_id, expires_at FROM redeem_setup_code($1, $2, $3, $4, $5)',
        [hashSetupCode(code), passwordHash, hashSessionToken(token), SESSION_SECONDS, IDLE_SECONDS],
      );
      return rows[0] ?? null;
    });
    return redeemed ? this.#describe(redeemed.user_id, token, redeemed.expires_at) : null;
  }

  /** False when the current password is wrong, or the person has none to change. */
  async changePassword(
    who: { userId: string; organizationId: string; sessionId: string | null },
    current: string,
    replacement: string,
  ): Promise<boolean> {
    const scope = { userId: who.userId, organizationId: who.organizationId, spaceIds: [] };
    const stored = await withTenantTransaction(this.#pool, scope, async (client) => {
      const { rows } = await client.query<{ password_hash: string }>(
        `SELECT l.password_hash FROM users u, local_login_lookup(u.username) l
          WHERE u.id = $1 AND l.user_id = u.id`,
        [who.userId],
      );
      return rows[0]?.password_hash ?? null;
    });
    if (!stored || !(await inTurn(() => this.#hasher.verify(current, stored)))) return false;
    const next = await inTurn(() => this.#hasher.hash(replacement));
    return withTenantTransaction(this.#pool, scope, async (client) => {
      const { rows } = await client.query<{ changed: boolean }>(
        'SELECT change_local_password($1, $2, $3) AS changed',
        [stored, next, who.sessionId],
      );
      return rows[0]?.changed === true;
    });
  }

  async #describe(userId: string, token: string, expiresAt: Date): Promise<LocalSession | null> {
    const organizations = await withSystemTransaction(this.#pool, async (client) => {
      const { rows } = await client.query<LocalSession['organizations'][number]>(
        'SELECT * FROM list_user_organizations($1)',
        [userId],
      );
      return rows;
    });
    const first = organizations[0];
    // Belongs nowhere, so there is nothing to sign in to.
    if (!first) return null;
    const user = await withTenantTransaction(
      this.#pool,
      { userId, organizationId: first.id, spaceIds: [] },
      async (client) => {
        const { rows } = await client.query<LocalSession['user']>(
          'SELECT id, display_name, username FROM users WHERE id = $1',
          [userId],
        );
        return rows[0];
      },
    );
    if (!user) return null;
    return {
      access_token: token,
      token_type: 'Bearer',
      expires_at: expiresAt.toISOString(),
      user,
      organization_id: first.id,
      organizations,
    };
  }
}
