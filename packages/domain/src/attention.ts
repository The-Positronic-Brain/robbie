/**
 * The interruption budget (spec §5.1 — "Attention: triggers, notificaciones y presupuesto de
 * interrupción").
 *
 * A notification always reaches the inbox. This decides the separate question of whether it
 * also reaches the person *now* — a buzz, a banner, a lit screen. The two are kept apart
 * because collapsing them forces a choice between a system that interrupts constantly and one
 * that is switched off entirely, and neither is a memory anybody trusts.
 *
 * Pure, and on purpose: the interesting behaviour is entirely in the boundaries — 22:59 versus
 * 23:01, the fourth interruption versus the fifth, an urgent notification arriving inside a
 * quiet hour — and those want a table of examples rather than a plpgsql body.
 *
 * The decision is made once, on the server, at the moment the notification is created, and
 * recorded on the row. Not recomputed per client: a phone and a laptop applying the same rule
 * to the same row at different moments would disagree, and the person would be interrupted by
 * whichever one happened to be more permissive.
 */

export type NotificationPriority = 'low' | 'normal' | 'high' | 'urgent';

const RANK: Record<NotificationPriority, number> = { low: 0, normal: 1, high: 2, urgent: 3 };

export interface AttentionBudget {
  /** Local wall-clock 'HH:MM' or 'HH:MM:SS'. Null (with quietTo) means no quiet hours. */
  quietFrom: string | null;
  quietTo: string | null;
  /** IANA zone the quiet hours are expressed in. */
  timeZone: string;
  /** 0 silences interruptions without silencing the inbox. */
  maxInterruptionsPerHour: number;
  minPriority: NotificationPriority;
  urgentOverridesQuiet: boolean;
  /** How many interruptions this person has already been given in the last hour. */
  interruptionsLastHour: number;
}

export type InterruptionRefusal = 'below_threshold' | 'quiet_hours' | 'budget_exhausted';

export interface InterruptionDecision {
  interrupt: boolean;
  /** Why not, when it was withheld. Null when it goes through. */
  reason: InterruptionRefusal | null;
}

const ALLOW: InterruptionDecision = { interrupt: true, reason: null };

/**
 * Reads 'HH:MM:SS' in the given zone. Returns null if the zone is not one the runtime knows,
 * which is treated as "no quiet hours" rather than as an error — a bad time zone string
 * stored years ago must not be able to suppress an urgent notification today.
 */
function localTime(now: Date, timeZone: string): string | null {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(now);
  } catch {
    return null;
  }
}

/** 'HH:MM' and 'HH:MM:SS' both become seconds since midnight, so they compare directly. */
function seconds(time: string): number | null {
  const parts = time.split(':').map((p) => Number.parseInt(p, 10));
  if (parts.length < 2 || parts.some((p) => Number.isNaN(p))) return null;
  return parts[0]! * 3600 + parts[1]! * 60 + (parts[2] ?? 0);
}

/**
 * Whether `now` falls inside the quiet window.
 *
 * The window wraps midnight whenever `from` is later than `to`, which is the ordinary case —
 * "quiet from 22:00 to 07:00" is one span, not two — and getting this wrong silences the
 * whole day instead of the night.
 */
export function inQuietHours(
  now: Date,
  budget: Pick<AttentionBudget, 'quietFrom' | 'quietTo' | 'timeZone'>,
): boolean {
  if (!budget.quietFrom || !budget.quietTo) return false;

  const local = localTime(now, budget.timeZone);
  if (local === null) return false;

  const at = seconds(local);
  const from = seconds(budget.quietFrom);
  const to = seconds(budget.quietTo);
  if (at === null || from === null || to === null) return false;

  // An empty window (from === to) is read as "no quiet hours", not "always quiet". The
  // opposite reading turns a slip in a settings screen into a silent brain.
  if (from === to) return false;
  return from < to ? at >= from && at < to : at >= from || at < to;
}

/**
 * Should this notification interrupt?
 *
 * The order of the checks is the policy:
 *
 *   1. Priority below what the person asked to hear about — never interrupts, at any hour.
 *   2. Quiet hours — urgent passes, if they left `urgentOverridesQuiet` on.
 *   3. The hourly cap — urgent passes here too, and is still counted.
 *
 * Urgent bypassing the cap is the one deliberate hole. A rate limit that can swallow the
 * notification that mattered is worse than no rate limit at all; what stops an urgent storm is
 * that almost nothing is allowed to be urgent, which is a decision at the emitter and visible
 * in one place. It is still counted, so it uses up the budget for everything ordinary that
 * follows.
 */
export function decideInterruption(
  priority: NotificationPriority,
  budget: AttentionBudget,
  now: Date = new Date(),
): InterruptionDecision {
  if (RANK[priority] < RANK[budget.minPriority]) {
    return { interrupt: false, reason: 'below_threshold' };
  }

  const urgent = priority === 'urgent';

  if (inQuietHours(now, budget) && !(urgent && budget.urgentOverridesQuiet)) {
    return { interrupt: false, reason: 'quiet_hours' };
  }

  if (!urgent && budget.interruptionsLastHour >= budget.maxInterruptionsPerHour) {
    return { interrupt: false, reason: 'budget_exhausted' };
  }

  return ALLOW;
}
