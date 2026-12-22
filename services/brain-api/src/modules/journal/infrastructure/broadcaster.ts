/**
 * In-process fan-out for WS /v1/realtime (spec §17.2, §25 budget: delivery p95 < 1 s).
 *
 * A Map of subscribers is the right shape for the deployment profiles this MVP targets:
 * §21.1 and §21.2 run a single brain-api process, so there is nothing to coordinate. The
 * moment §21.3's replicated VPS profile arrives, this becomes the one place that needs a
 * PostgreSQL LISTEN/NOTIFY or Redis backing — the interface does not change, which is why it
 * is isolated here rather than inlined into the route.
 *
 * Crucially, clients that miss messages are not broken: §17.2's cursor feed is authoritative
 * and a reconnecting client replays from `GET /v1/changes`. This is an accelerator, not a
 * delivery guarantee.
 */

export interface Change {
  sequence: string;
  eventType: string;
  /**
   * The space the change happened in, or null for something addressed to a person rather than
   * to a space — a notification (§5.1). A null here REQUIRES `userId`; see `publish`.
   */
  spaceId: string | null;
  /**
   * Deliver only to this person's own sockets.
   *
   * Notifications need this: they carry a title written for one recipient, and the space they
   * are about is often readable by several people. Space membership is the wrong question for
   * "was this addressed to you".
   */
  userId?: string;
  payload: unknown;
}

export interface Subscriber {
  organizationId: string;
  userId: string;
  spaceIds: Set<string>;
  /** The credential the stream was opened with, when it can be revoked on its own. */
  sessionId?: string;
  deviceId?: string;
  send: (change: Change) => void;
  /** Ends the stream from this side. */
  close: () => void;
}

/**
 * The spaces of a subscriber's scope it may still read, or null when whoever opened the stream
 * can no longer sign in. See `realtime_scope` in migration 0032.
 */
export type Authorize = (
  subscriber: Omit<Subscriber, 'send' | 'close'>,
) => Promise<readonly string[] | null>;

export class Broadcaster {
  readonly #subscribers = new Map<string, Subscriber>();
  readonly #authorize: Authorize;
  /** Deliveries wait for each other: each asks the database first, and order must survive that. */
  #queue: Promise<void> = Promise.resolve();

  constructor(authorize: Authorize) {
    this.#authorize = authorize;
  }

  subscribe(id: string, subscriber: Subscriber): () => void {
    this.#subscribers.set(id, subscriber);
    return () => this.#subscribers.delete(id);
  }

  /**
   * Publish to subscribers of the affected space only.
   *
   * The space check is not an optimization — it is the last hop of the isolation model. A
   * subscriber is only ever registered with spaces its token was verified against, and it is
   * asked again before each delivery, because a stream outlives the request that opened it: a
   * member removed an hour ago still has the socket (ADR 0026). The user check narrows further,
   * for changes that were addressed rather than merely visible.
   *
   * Returns at once. The caller has already committed and has nobody to tell if this fails.
   */
  publish(organizationId: string, change: Change): void {
    // A change with neither a space nor a recipient has nothing to scope it, and fanning it
    // out to the organization would be the one way this class can leak. Dropped rather than
    // broadcast: a missing delivery is recoverable from the cursor feed, a wrong one is not.
    if (change.spaceId === null && !change.userId) return;

    this.#queue = this.#queue.then(async () => {
      for (const [id, subscriber] of [...this.#subscribers]) {
        if (subscriber.organizationId !== organizationId) continue;
        if (change.userId && subscriber.userId !== change.userId) continue;
        if (change.spaceId !== null && !subscriber.spaceIds.has(change.spaceId)) continue;
        if (!(await this.#stillAllowed(id, subscriber))) continue;
        if (change.spaceId !== null && !subscriber.spaceIds.has(change.spaceId)) continue;
        try {
          subscriber.send(change);
        } catch {
          // A dead socket must not take down the request that triggered the publish; the
          // connection's own close handler removes it.
        }
      }
    });
  }

  /**
   * Ask again about one person's streams, or everybody's, and close what may not stay open.
   *
   * Nothing would be delivered to them anyway. This is so that a stream ends when its reason to
   * exist does, rather than at the next change.
   */
  async recheck(userId?: string): Promise<void> {
    for (const [id, subscriber] of [...this.#subscribers]) {
      if (userId === undefined || subscriber.userId === userId) {
        await this.#stillAllowed(id, subscriber);
      }
    }
  }

  async #stillAllowed(id: string, subscriber: Subscriber): Promise<boolean> {
    let spaces: readonly string[] | null;
    try {
      spaces = await this.#authorize(subscriber);
    } catch {
      // Not knowing is not permission. The change is still in the cursor feed.
      return false;
    }
    if (spaces !== null && spaces.length > 0) {
      subscriber.spaceIds = new Set(spaces);
      return true;
    }
    this.#subscribers.delete(id);
    subscriber.close();
    return false;
  }

  get size(): number {
    return this.#subscribers.size;
  }
}
