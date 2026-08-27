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
  spaceId: string;
  payload: unknown;
}

export interface Subscriber {
  organizationId: string;
  spaceIds: Set<string>;
  send: (change: Change) => void;
}

export class Broadcaster {
  readonly #subscribers = new Map<string, Subscriber>();

  subscribe(id: string, subscriber: Subscriber): () => void {
    this.#subscribers.set(id, subscriber);
    return () => this.#subscribers.delete(id);
  }

  /**
   * Publish to subscribers of the affected space only.
   *
   * The space check is not an optimization — it is the last hop of the isolation model. A
   * subscriber is only ever registered with spaces its token was verified against, so a
   * change cannot reach a socket whose owner could not have read it via the API.
   */
  publish(organizationId: string, change: Change): void {
    for (const subscriber of this.#subscribers.values()) {
      if (subscriber.organizationId !== organizationId) continue;
      if (!subscriber.spaceIds.has(change.spaceId)) continue;
      try {
        subscriber.send(change);
      } catch {
        // A dead socket must not take down the request that triggered the publish; the
        // connection's own close handler removes it.
      }
    }
  }

  get size(): number {
    return this.#subscribers.size;
  }
}
