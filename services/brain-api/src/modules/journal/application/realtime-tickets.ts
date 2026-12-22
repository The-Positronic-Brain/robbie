/**
 * Single-use tickets for WS /v1/realtime (spec §17.2, §19.2).
 *
 * A browser cannot set an Authorization header on a WebSocket, so *something* has to travel in
 * the URL. The question is what. A bearer token there is replayable against the entire REST
 * API and lands in every access log, proxy trace and browser history along the way — a
 * credential in a place with none of a credential's protections.
 *
 * A ticket is the smallest thing that opens one socket: minted by an already-authenticated
 * REST call, valid for seconds, redeemable once, and useless for anything else. Leaking one
 * costs a single change stream for a few seconds; leaking the token costs everything.
 *
 * The store is in-process, matching `Broadcaster` next door and for the same reason (§21.1,
 * §21.2): a single brain-api process, so there is nothing to coordinate. Tickets are also
 * inherently local — the instance that mints one is the instance that will hold the socket.
 * When §21.3's replicated profile arrives, this and the broadcaster move together.
 */

import { randomUUID, timingSafeEqual } from 'node:crypto';

/** Long enough to survive a slow page load, short enough that a leak is worth little. */
const TICKET_TTL_MS = 30_000;

export interface TicketScope {
  userId: string;
  organizationId: string;
  spaceIds: string[];
  /**
   * The credential that asked, when it can be revoked by itself. The socket ends with it, so
   * signing out or unpairing a phone also closes what it had open (ADR 0026).
   */
  sessionId?: string;
  deviceId?: string;
}

interface StoredTicket extends TicketScope {
  expiresAt: number;
}

export class RealtimeTickets {
  readonly #tickets = new Map<string, StoredTicket>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /**
   * Mint a ticket for a scope the caller has already proven it holds.
   *
   * The scope is captured here, not read from the socket's query string later. A ticket that
   * carried no scope would let the redeeming client name its own spaces, which is the
   * re-scoping hazard the socket route exists to prevent.
   */
  issue(scope: TicketScope): { ticket: string; expiresIn: number } {
    this.#sweep();
    const ticket = `${randomUUID()}${randomUUID()}`.replace(/-/g, '');
    this.#tickets.set(ticket, { ...scope, expiresAt: this.#now() + TICKET_TTL_MS });
    return { ticket, expiresIn: Math.floor(TICKET_TTL_MS / 1_000) };
  }

  /**
   * Redeem a ticket, returning its scope exactly once.
   *
   * Deleted before the expiry check rather than after: a replay of an expired ticket and a
   * replay of a live one should be indistinguishable to the caller, and leaving a consumed
   * ticket in the map for even one more comparison is a window that does not need to exist.
   */
  redeem(candidate: string): TicketScope | null {
    this.#sweep();

    // Constant-time comparison against the stored keys. A Map lookup on attacker-supplied
    // input leaks timing about key prefixes, which for a 64-character random value is not much
    // — but "not much" is not a reason to hand it over.
    const found = [...this.#tickets.keys()].find((key) => constantTimeEquals(key, candidate));
    if (!found) return null;

    const stored = this.#tickets.get(found);
    this.#tickets.delete(found);
    if (!stored || stored.expiresAt <= this.#now()) return null;

    return {
      userId: stored.userId,
      organizationId: stored.organizationId,
      spaceIds: stored.spaceIds,
      ...(stored.sessionId ? { sessionId: stored.sessionId } : {}),
      ...(stored.deviceId ? { deviceId: stored.deviceId } : {}),
    };
  }

  /** Expired tickets are dropped on every use, so an idle process does not accumulate them. */
  #sweep(): void {
    const now = this.#now();
    for (const [key, stored] of this.#tickets) {
      if (stored.expiresAt <= now) this.#tickets.delete(key);
    }
  }

  /** Test seam. */
  get size(): number {
    return this.#tickets.size;
  }
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  // timingSafeEqual throws on a length mismatch, which is itself a (harmless) length oracle:
  // the ticket length is fixed and public.
  return left.length === right.length && timingSafeEqual(left, right);
}
