import { useEffect, useState } from 'react';
import { useSession } from './session';

/**
 * The number of claims waiting on a person.
 *
 * This is the only live number in the navigation of any client, because it is the only one
 * that means "a person is needed" (§2.1, Attention). It refreshes on the change stream
 * rather than by polling: §17.2 delivery is best-effort, so a stale count costs a refresh
 * rather than correctness, and a client with no stream at all still gets a correct count on
 * every navigation.
 */
export function useReviewCount(): number | null {
  const { client, spaceIds, subscribe } = useSession();
  const [pending, setPending] = useState<number | null>(null);
  const spaceKey = spaceIds.join(',');

  useEffect(() => {
    if (!client || spaceIds.length === 0) return;

    let cancelled = false;
    const refresh = () => {
      client
        .reviewQueue(spaceIds)
        .then((response) => {
          if (!cancelled) setPending(response.items.length);
        })
        .catch(() => {
          /* the badge is an affordance, not a guarantee */
        });
    };
    refresh();

    const unsubscribe = subscribe((change) => {
      if (change.eventType?.startsWith('claim.')) refresh();
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [client, spaceKey, subscribe]);

  return pending;
}

/**
 * How many notifications are waiting (spec §5.1).
 *
 * The second live number in a client's navigation, and the only other one that means "a person
 * is needed". Refreshed on the change stream rather than polled, for the same reason as
 * [useReviewCount]: delivery is best-effort, so a stale badge costs a navigation rather than
 * correctness.
 */
export function useUnreadCount(): number | null {
  const { client, subscribe } = useSession();
  const [unread, setUnread] = useState<number | null>(null);

  useEffect(() => {
    if (!client) return;

    let cancelled = false;
    const refresh = () => {
      client
        .notifications()
        .then((response) => {
          if (!cancelled) setUnread(response.unread_count);
        })
        .catch(() => {
          /* the badge is an affordance, not a guarantee */
        });
    };
    refresh();

    const unsubscribe = subscribe((change) => {
      if (change.eventType === 'notification.created') refresh();
    });

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [client, subscribe]);

  return unread;
}
